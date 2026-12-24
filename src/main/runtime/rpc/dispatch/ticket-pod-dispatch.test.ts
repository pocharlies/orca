import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { setAppEnvironment } from '../../../../shared/app-lifecycle/app-environment'
import { upsertEphemeralVmRuntime } from '../../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import { withPodTerminalGrant } from '../../../providers/pod-pty/pod-terminal-authority'
import { mintPodPtyId } from '../../../providers/pod-pty/pod-terminal-mappings'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { savePodChatStart } from '../../pod-sessions/pod-chat-starts'
import { forgetPodRoutes } from '../../pod-sessions/pod-session-routes'
import { assertPersonsShellHasAPlace } from '../../pod-sessions/pod-workspace-gate'
import type { RpcContext, RpcRequest } from '../core'
import { answerTicketPod } from './ticket-pod-dispatch'

vi.mock('../methods/pod-sessions/pod-sessions', () => ({ podSessions: () => ({}) }))
vi.mock('../../pod-sessions/pod-session-recipe', async (original) => ({
  ...(await original()),
  resolvePodRecipe: async (path: string) => (path === '/recipe' ? {} : null)
}))

const ANCHOR = 'repo::/anchor'
const root = mkdtempSync(join(tmpdir(), 'pod-dispatch-'))
const podPty = mintPodPtyId(ANCHOR)

const SHARED = 'repo::/shared'
const recipeProject = '/recipe'
const PREPARING = 'repo::/preparing'
let localPtys: string[] = []

const call = (method: string, params: Record<string, unknown>, who: Partial<RpcContext>) =>
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
  answerTicketPod({ id: '1', method } as RpcRequest, params, {
    ...who,
    runtime: {
      resolveLeafForHandle: () => ({ ptyId: podPty }),
      showManagedWorktree: async () => ({ id: ANCHOR }),
      listTerminals: async () => ({ terminals: localPtys.map((ptyId) => ({ ptyId })) }),
      getWorktreePs: async () => ({ worktrees: [] })
    }
  } as unknown as RpcContext)

const person: Partial<RpcContext> = { caller: { kind: 'desktop' } }
const others: Partial<RpcContext>[] = [
  { caller: { kind: 'local-cli' } },
  { caller: { kind: 'paired-device', deviceId: 'd', agent: true } },
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
  { caller: { kind: 'desktop' }, plugin: { id: 'p' } as never },
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
  { caller: { kind: 'desktop' }, callerScope: { kind: 'bot-share' } as never }
]

describe('terminals on a ticket pod workspace', () => {
  beforeEach(() => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
    setAppEnvironment({ getPath: () => root, isPackaged: () => false } as never)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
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
      await expect(call(method, { worktree: `id:${ANCHOR}` }, person)).rejects.toThrow(
        'están en su pod'
      )
    }
  })

  it('never passes this server folder for the pod one in a shared workspace', async () => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
    upsertEphemeralVmRuntime(root, {
      id: 'INFRA-2-qa',
      recipeId: 'k8s-pod',
      status: 'running',
      cleanupStatus: 'not_started',
      createdAt: 1,
      updatedAt: 1,
      podWorkspace: { anchorWorktreeId: SHARED, podWorktreeId: 'pod::/repo' }
    } as never)
    forgetPodRoutes()
    const read = () => call('files.read', { worktree: `id:${SHARED}` }, person)
    localPtys = [mintPodPtyId(SHARED)]
    await expect(read()).rejects.toThrow('están en su pod')
    localPtys = ['pty-of-this-server']
    await expect(read()).resolves.toMatchObject({ handled: false })
    localPtys = []
  })

  const runtimeOf = (worktreeId: string) =>
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
    ({
      showManagedWorktree: async () => ({ id: worktreeId, repoId: 'r' }),
      showRepo: async () => ({ id: 'r', path: recipeProject }),
      listTerminals: async () => ({ terminals: localPtys.map((ptyId) => ({ ptyId })) }),
      getWorktreePs: async () => ({ worktrees: [] })
    }) as unknown as OrcaRuntimeService
  const shell = (worktreeId: string, spawn: object = {}) =>
    withPodTerminalGrant({ caller: 'desktop', deviceId: null }, () =>
      assertPersonsShellHasAPlace(runtimeOf(worktreeId), { worktreeId, ...spawn })
    )

  it('opens no shell of this server while the first pod is being made', async () => {
    savePodChatStart(root, 'chat-1', {
      sessionId: 'chat-1',
      instanceId: 'WS-1-qa',
      role: 'qa',
      repoId: 'repo',
      worktreeId: PREPARING,
      fingerprint: 'f',
      createdAt: 1,
      queued: []
    })
    await expect(shell(PREPARING)).rejects.toThrow('se está preparando')
    savePodChatStart(root, 'chat-1', null)
  })

  it('starts and reads nothing here on a recipe workspace that has no pod yet', async () => {
    const fresh = 'repo::/fresh'
    const read = () =>
      answerTicketPod(
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
        { id: '1', method: 'git.status' } as RpcRequest,
        { worktree: `id:${fresh}` },
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
        { ...person, runtime: runtimeOf(fresh) } as unknown as RpcContext
      )
    localPtys = []
    await expect(shell(fresh)).rejects.toThrow('Escribe primero en un chat')
    await expect(shell(fresh, { launchAgent: 'claude' })).rejects.toThrow(
      'los agentes se abren como chat'
    )
    await expect(read()).rejects.toThrow('están en su pod')
    // An old pane coming back, and a workspace somebody already works in, stay as they were.
    await expect(shell(fresh, { sessionId: 'old-pane' })).resolves.toBeUndefined()
    localPtys = ['local-pty']
    await expect(shell(fresh)).resolves.toBeUndefined()
    await expect(read()).resolves.toMatchObject({ handled: false })
    localPtys = []
  })
})
