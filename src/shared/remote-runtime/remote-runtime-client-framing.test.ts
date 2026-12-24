import { describe, expect, it } from 'vitest'
import { remoteRuntimeE2EEV2HostLatchStore } from './e2ee/node/remote-runtime-e2ee-v2-host-latch'
import { createRemoteRuntimeClientHandshake } from './remote-runtime-client-framing'

describe('a dial that starts before its host latches v2', () => {
  it('is refused without throwing from the socket open, and never sends the credential', async () => {
    const hostKey = Buffer.alloc(32, 9).toString('base64')
    const handshake = createRemoteRuntimeClientHandshake(hostKey)
    expect(handshake.framing).toBe('legacy')

    remoteRuntimeE2EEV2HostLatchStore().latch(hostKey)

    expect(() => handshake.helloText()).not.toThrow()
    expect(handshake.acceptReadyText('{"type":"e2ee_ready"}')).toBe('downgrade_refused')
    await expect(handshake.sealAuth({ kind: 'token', deviceToken: 'token' })).rejects.toThrow(
      'latched'
    )
  })
})
