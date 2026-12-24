import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { setAppEnvironment } from '../../../../shared/app-lifecycle/app-environment'
import { upsertEphemeralVmRuntime } from '../../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import { mintPodPtyId } from '../../../providers/pod-pty/pod-terminal-mappings'
import { forgetPodRoutes } from '../../pod-sessions/pod-session-routes'
import type { RpcContext, RpcRequest } from '../core'
import { answerTicketPod } from './ticket-pod-dispatch'

vi.mock('../methods/pod-sessions/pod-sessions', () => ({ podSessions: () => ({}) }))

const ANCHOR = 'repo::/anchor'
const root = mkdtempSync(join(tmpdir(), 'pod-dispatch-'))
const podPty = mintPodPtyId(ANCHOR)

const call = (method: string, params: Record<string, unknown>, who: Partial<RpcContext>) =>
  answerTicketPod({ id: '1', method } as RpcRequest, params, {
    ...who,
    runtime: {
      resolveLeafForHandle: () => ({ ptyId: podPty }),
      showManagedWorktree: async () => ({ id: ANCHOR })
    }
  } as unknown as RpcContext)

const person: Partial<RpcContext> = { caller: { kind: 'desktop' } }
const others: Partial<RpcContext>[] = [
  { caller: { kind: 'local-cli' } },
  { caller: { kind: 'paired-device', deviceId: 'd', agent: true } },
  { caller: { kind: 'desktop' }, plugin: { id: 'p' } as never },
  { caller: { kind: 'desktop' }, callerScope: { kind: 'bot-share' } as never }
]

describe('terminals on a ticket pod workspace', () => {
  beforeEach(() => {
    setAppEnvironment({ getPath: () => root } as never)
    upsertEphemeralVmRuntime(root, {
      id: 'INFRA-1-devops',
      recipeId: 'k8s-pod',
      status: 'running',
      cleanupStatus: 'not_started',
      createdAt: 1,
      updatedAt: 1,
      podWorkspace: { anchorWorktreeId: ANCHOR, podWorktreeId: 'pod::/repo', podOnly: true }
    } as never)
    forgetPodRoutes()
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it.each(['terminal.create', 'terminal.split', 'session.tabs.createTerminal'])(
    'are never started by anyone but a person: %s',
    async (method) => {
      for (const who of others) {
        await expect(call(method, { worktree: `id:${ANCHOR}` }, who)).rejects.toThrow()
      }
    }
  )

  it.each(['terminal.send', 'terminal.read', 'terminal.subscribe', 'terminal.close'])(
    'show and take nothing from anyone but a person: %s',
    async (method) => {
      for (const who of others) {
        await expect(call(method, { terminal: 'term-1' }, who)).rejects.toThrow('Only a person')
      }
      await expect(call(method, { terminal: 'term-1' }, person)).resolves.toMatchObject({
        handled: false
      })
    }
  )

  it('keeps files and git of the workspace refused, even to a person', async () => {
    for (const method of ['files.read', 'git.status']) {
      await expect(call(method, { worktree: `id:${ANCHOR}` }, person)).rejects.toThrow('ticket pod')
    }
  })
})
