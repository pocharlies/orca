import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PodPtyAdapter, type PodTerminalTarget } from './pod-pty-adapter'
import { withPodTerminalGrant } from './pod-terminal-authority'
import { mintPodPtyId, PodTerminalMappings } from './pod-terminal-mappings'

const ANCHOR = 'repo::/srv/work/ticket'
const POD: PodTerminalTarget = {
  instanceId: 'PRUEBA-1-qa',
  environment: 'orca-k8s-pod-prueba-1-qa',
  podWorktreeId: 'pod::/home/orca/repo',
  projectRoot: '/home/orca/repo',
  down: false
}

function harness(
  targets: PodTerminalTarget[] = [POD],
  folder = mkdtempSync(join(tmpdir(), 'pt-'))
) {
  const calls: { method: string; params: unknown }[] = []
  let shells = 0
  const woken: string[] = []
  const used: string[] = []
  const adapter = new PodPtyAdapter({
    mappings: new PodTerminalMappings(() => folder),
    transport: {
      call: async (_environment, method, params) => {
        calls.push({ method, params })
        shells += method === 'terminal.create' ? 1 : 0
        return {
          terminal: { handle: 'term-1', incarnationId: `inc-${shells || 1}`, connected: true }
        }
      },
      subscribe: () => () => {}
    },
    targets: () => targets,
    target: (id) => targets.find((pod) => pod.instanceId === id),
    wake: async (id) => void woken.push(id),
    closed: () => {},
    used: (id) => void used.push(id)
  })
  return { adapter, calls, woken, used, folder }
}

const asPerson = <T>(work: () => T): T =>
  withPodTerminalGrant({ caller: 'desktop', deviceId: null }, work)

const open = (adapter: PodPtyAdapter, sessionId: string, extra: Record<string, unknown> = {}) =>
  adapter.spawn({
    cols: 80,
    rows: 24,
    worktreeId: ANCHOR,
    sessionId,
    isNewSession: true,
    ...extra
  })

describe('pod terminal', () => {
  it('sends the pod only the folder and what the person typed', async () => {
    const { adapter, calls } = harness()
    const id = mintPodPtyId(ANCHOR)
    await asPerson(() =>
      open(adapter, id, {
        cwd: '/srv/work/ticket/sub',
        env: { SECRET: 'x' },
        shellOverride: '/bin/evil'
      })
    )
    asPerson(() => adapter.write(id, 'ls\r'))
    await new Promise((resolve) => setImmediate(resolve))

    expect(calls).toEqual([
      {
        method: 'terminal.create',
        params: {
          worktree: 'id:pod::/home/orca/repo',
          cwd: '/home/orca/repo/sub',
          clientMutationId: expect.any(String),
          presentation: 'background'
        }
      },
      { method: 'terminal.send', params: { terminal: 'term-1', text: 'ls\r' } }
    ])
  })

  it('lets nothing reach the pod without a person behind the call', async () => {
    const { adapter, calls } = harness()
    const id = mintPodPtyId(ANCHOR)
    await expect(open(adapter, id)).rejects.toThrow('Only a person')
    await asPerson(() => open(adapter, id))
    calls.length = 0

    expect(adapter.write(id, 'rm -rf .\r')).toBe(false)
    expect(await adapter.writeWithSettlement(id, 'x')).toMatchObject({ outcome: 'refused' })
    adapter.resize(id, 100, 30)
    await expect(adapter.shutdown(id)).rejects.toThrow('Only a person')
    await expect(adapter.attach(id)).rejects.toThrow('Only a person')
    expect(await adapter.hasChildProcesses(id)).toBe(false)
    expect(calls).toEqual([])
  })

  it('keeps the shell across a restart of this server, and takes it up only for a person', async () => {
    const before = harness()
    const id = mintPodPtyId(ANCHOR)
    await asPerson(() => open(before.adapter, id))
    const after = harness([POD], before.folder)

    await open(after.adapter, id, { isNewSession: false })
    await expect(after.adapter.rejoin(id)).rejects.toThrow('Only a person')
    expect(after.calls).toEqual([])
    await asPerson(() => after.adapter.rejoin(id))

    expect(after.calls.map((call) => call.method)).toEqual(['terminal.show'])
  })

  it('refuses rather than start something elsewhere', async () => {
    const pods = harness([POD, { ...POD, instanceId: 'PRUEBA-2-qa' }])
    const { adapter, calls } = harness()
    const attempts = [
      open(pods.adapter, mintPodPtyId(ANCHOR)),
      open(harness([]).adapter, mintPodPtyId(ANCHOR)),
      open(adapter, mintPodPtyId(ANCHOR), { cwd: '/etc' }),
      open(adapter, mintPodPtyId(ANCHOR), { command: 'claude' }),
      open(adapter, mintPodPtyId(ANCHOR), { isNewSession: undefined }),
      open(adapter, 'repo::/srv/work/ticket@@abcd1234')
    ]
    for (const attempt of asPerson(() => attempts)) {
      await expect(attempt).rejects.toThrow()
    }
    expect([...calls, ...pods.calls]).toEqual([])
  })

  it('answers nothing about the shell from this server', async () => {
    const { adapter, calls } = harness()
    const id = mintPodPtyId(ANCHOR)
    await asPerson(() => open(adapter, id))
    calls.length = 0

    await asPerson(async () => {
      expect(await adapter.getCwd()).toBe('')
      expect(await adapter.getInitialCwd()).toBe('')
      await adapter.sendSignal()
      expect(calls).toEqual([])
      await adapter.getForegroundProcess(id)
      await adapter.hasChildProcesses(id)
    })
    expect(calls.map((call) => call.method)).toEqual([
      'terminal.inspectProcess',
      'terminal.inspectProcess'
    ])
  })

  it('does not wake a sleeping pod to restore a pane', async () => {
    const first = harness()
    const id = mintPodPtyId(ANCHOR)
    await asPerson(() => open(first.adapter, id))
    const later = harness([{ ...POD, down: true }], first.folder)

    await expect(asPerson(() => open(later.adapter, id))).rejects.toThrow('asleep')
    expect(later.woken).toEqual([])
    expect(later.calls).toEqual([])
  })

  it('keeps the pane of a shell lost to sleep and opens a new one in its folder when typed in', async () => {
    const { adapter, calls, woken, used } = harness()
    const id = mintPodPtyId(ANCHOR)
    await asPerson(() =>
      adapter.spawn({
        sessionId: id,
        isNewSession: true,
        worktreeId: ANCHOR,
        cwd: '/srv/work/ticket/src',
        cols: 80,
        rows: 24
      })
    )
    const exits: string[] = []
    adapter.onExit(({ id: ended }) => void exits.push(ended))

    adapter.forgetPod(POD.instanceId, true)
    const opened = calls.length
    await asPerson(() => adapter.attach(id))
    expect([exits, calls.length, woken.length]).toEqual([[], opened, 1])

    await asPerson(async () => {
      // Both typed before the shell is back: neither runs in it.
      adapter.write(id, 'r')
      await adapter.writeWithSettlement(id, 'm')
    })
    await new Promise((resolve) => setImmediate(resolve))
    await asPerson(() => adapter.writeWithSettlement(id, 'ls'))

    expect(calls.slice(opened).map((call) => call.method)).toEqual([
      'terminal.create',
      'terminal.send'
    ])
    expect(calls[opened + 1].params).toMatchObject({ text: 'ls' })
    expect(calls[opened].params).toMatchObject({ cwd: '/home/orca/repo/src' })
    expect(woken).toHaveLength(2)
    expect(used.length).toBeGreaterThan(1)
    // The pane's saved layout names the first shell: a restarted server ties the new one to it by that.
    expect(await adapter.listProcesses()).toEqual([
      expect.objectContaining({ id, incarnationId: 'inc-1' })
    ])
  })

  it('never overwrites a map it cannot read', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'pt-'))
    writeFileSync(join(folder, 'pod-terminals.json'), '{broken')
    const { adapter, calls } = harness([POD], folder)

    await expect(asPerson(() => open(adapter, mintPodPtyId(ANCHOR)))).rejects.toThrow()
    expect(calls).toEqual([])
  })
})
