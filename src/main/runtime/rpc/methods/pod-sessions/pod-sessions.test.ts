import { describe, expect, it } from 'vitest'
import { POD_SESSION_METHODS } from './pod-sessions'

describe('ticket pod RPCs', () => {
  it.each(POD_SESSION_METHODS.map((method) => [method.name, method] as const))(
    '%s refuses a paired device',
    async (_name, method) => {
      await expect(
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: refused before params are read
        method.handler({ ticket: 'INFRA-1' } as never, {
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: refused before the runtime is used
          runtime: {} as never,
          pairedDeviceId: 'phone'
        })
      ).rejects.toMatchObject({ code: 'pod_caller_not_local' })
    }
  )
})
