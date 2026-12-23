import { describe, expect, it } from 'vitest'
import { structuredAgentSessionCreateParams } from '../../../../../shared/agent-session/lifecycle/operations/structured-agent-session-create'
import { CreateIntentParams } from '../../../../../shared/rpc-contract/structured-agent-session/structured-agent-session-core-params'
import { structuredAgentSessionCreateIntentFingerprint } from '../structured-sessions/creation/structured-agent-session-create-intent'
import { fingerprintForPod } from './pod-chat-create-fingerprint'

const sent = structuredAgentSessionCreateParams({
  sessionId: 'b1c0c0de-0000-4000-8000-000000000001',
  worktree: 'id:repo::/daemon/workspace',
  agent: 'claude',
  forkFrom: { sessionId: 'b1c0c0de-0000-4000-8000-000000000002', throughItemId: 'item-1' },
  randomUuid: () => 'b1c0c0de-0000-4000-8000-000000000003'
})
const translated = { ...sent, worktree: 'id:repo::/pod/workspace' }

describe('a create forwarded to a pod', () => {
  it('passes the pod fingerprint check under its workspace id', () => {
    const forwarded = CreateIntentParams.parse(fingerprintForPod(sent, translated))
    expect(forwarded.envelope.payloadFingerprint).toBe(
      structuredAgentSessionCreateIntentFingerprint(forwarded)
    )
    expect(forwarded.worktree).toBe('id:repo::/pod/workspace')
  })

  it('leaves a create whose fingerprint was already wrong for the pod to refuse', () => {
    const tampered = { ...sent, worktree: 'id:repo::/another' }
    expect(fingerprintForPod(tampered, translated)).toBe(translated)
  })
})
