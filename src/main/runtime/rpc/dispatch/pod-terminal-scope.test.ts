import { describe, expect, it } from 'vitest'
import { podTerminalGrant } from '../../../providers/pod-pty/pod-terminal-authority'
import type { RpcContext } from '../core'
import { inPodTerminalScope } from './pod-terminal-scope'

type Who = Partial<Pick<RpcContext, 'caller' | 'clientKind' | 'callerScope' | 'plugin'>>

/** The grant a keystroke frame finds when it arrives after its stream call returned. */
function grantForLaterFrame(method: string, who: Who) {
  let frame = (): void => {}
  let seen: ReturnType<typeof podTerminalGrant> = null
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
  const context = {
    ...who,
    registerBinaryStreamHandler: (_id: number, handler: (data: never) => void) => {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
      frame = () => handler(undefined as never)
      return () => {}
    }
  } as unknown as RpcContext
  inPodTerminalScope(method, context, (scoped) =>
    scoped.registerBinaryStreamHandler?.(1, () => {
      seen = podTerminalGrant()
    })
  )
  frame()
  return seen
}

describe('pod terminal grant', () => {
  it('goes to a person on a desktop or a phone', () => {
    expect(grantForLaterFrame('terminal.multiplex', { caller: { kind: 'desktop' } })).toEqual({
      caller: 'desktop',
      deviceId: null
    })
    expect(
      grantForLaterFrame('terminal.subscribe', {
        caller: { kind: 'paired-device', deviceId: 'd1' },
        clientKind: 'mobile'
      })
    ).toEqual({ caller: 'mobile', deviceId: 'd1' })
  })

  // A new workspace seeds its shell inside the create: without a grant it would open on the server.
  it('covers the shell a new workspace is created with', () => {
    expect(grantForLaterFrame('worktree.create', { caller: { kind: 'desktop' } })).not.toBeNull()
  })

  it('goes to nobody else, nor to calls that are not about a terminal', () => {
    const others: Who[] = [
      {},
      { caller: { kind: 'local-cli' } },
      { caller: { kind: 'paired-device', deviceId: 'd1', agent: true } },
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
      { caller: { kind: 'desktop' }, plugin: { id: 'p' } as never },
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
      { caller: { kind: 'desktop' }, callerScope: { kind: 'bot-share' } as never }
    ]
    for (const who of others) {
      expect(grantForLaterFrame('terminal.multiplex', who)).toBeNull()
    }
    expect(grantForLaterFrame('automation.run', { caller: { kind: 'desktop' } })).toBeNull()
  })
})
