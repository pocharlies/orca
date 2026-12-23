import { describe, expect, it } from 'vitest'
import { isPersonsAppLaunch, isPersonsNewChat } from './pod-chat-callers'

type Caller = Parameters<typeof isPersonsNewChat>[0]

const phone = { kind: 'paired-device' as const, deviceId: 'phone' }
const mobile = { clientKind: 'mobile' as const, callerScope: { kind: 'mobile' } }

describe('who gets a pod for a new chat', () => {
  it.each([
    ['the desktop window', { caller: { kind: 'desktop' } }, true, true],
    ['a paired phone', { caller: phone, ...mobile }, true, true],
    [
      'a paired desktop',
      { caller: phone, clientKind: 'runtime', callerScope: { kind: 'runtime-paired' } },
      true,
      false
    ],
    ['the local CLI and automations', { caller: { kind: 'local-cli' } }, false, false],
    ['the CLI over a pairing', { caller: { ...phone, agent: true }, ...mobile }, false, false],
    ['a plugin', { caller: { kind: 'desktop' }, plugin: {} }, false, false],
    ['a shared bot', { caller: phone, callerScope: { kind: 'bot-share' } }, false, false],
    ['an unnamed caller', {}, false, false]
  ])('%s', (_who, context, create, launch) => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only these fields are read
    const caller = context as Caller

    expect([isPersonsNewChat(caller), isPersonsAppLaunch(caller)]).toEqual([create, launch])
  })
})
