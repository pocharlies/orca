import { describe, expect, it, vi } from 'vitest'
import { sleepWorkspace, type WorkspaceSleepDeps } from './workspace-sleep-execution'

describe('sleepWorkspace VM suspension', () => {
  const answers: [string, () => Promise<unknown>][] = [
    ['fails', () => Promise.reject(new Error('timed out'))],
    ['is incomplete', async () => ({})],
    ['reports a chat left running', async () => ({ stoppedSessionIds: [], failures: [{}] })]
  ]

  it.each(answers)('keeps the VM up when the chat stop %s', async (_case, answer) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const suspendVm = vi.fn(async () => {})
    const deps: WorkspaceSleepDeps = {
      notify: () => {},
      sleepOwnTerminals: async () => ({
        stopped: 0,
        stoppedPtyIds: [],
        livePtyIds: [],
        postStopVerified: true
      }),
      callEnvironment: () => answer as never,
      stopOwnChats: answer as WorkspaceSleepDeps['stopOwnChats'],
      vmWakeSettled: async () => {},
      suspendVm,
      ownRecords: () => [],
      watchReopen: () => () => false
    }

    const result = await sleepWorkspace(
      deps,
      { worktreeId: 'repo::/a', terminalHost: { kind: 'self' }, chatHosts: [{ kind: 'self' }] },
      true,
      { chatsSettled: () => {}, batchChatsSettled: Promise.resolve() },
      () => false
    )

    expect(suspendVm).not.toHaveBeenCalled()
    expect(result.vmSuspendFailure).toBeTruthy()
  })
})
