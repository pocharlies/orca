import { CreateIntentParams } from '../../../../../shared/rpc-contract/structured-agent-session/structured-agent-session-core-params'
import { structuredAgentSessionCreateIntentFingerprint } from '../structured-sessions/creation/structured-agent-session-create-intent'

/** A create's fingerprint covers the workspace it names, which its pod knows by another id.
 *  One that did not match as sent is left alone, for the pod to refuse. */
export function fingerprintForPod(sent: unknown, translated: unknown): unknown {
  const before = CreateIntentParams.safeParse(sent)
  const after = CreateIntentParams.safeParse(translated)
  if (
    !before.success ||
    !after.success ||
    before.data.envelope.payloadFingerprint !==
      structuredAgentSessionCreateIntentFingerprint(before.data)
  ) {
    return translated
  }
  const payloadFingerprint = structuredAgentSessionCreateIntentFingerprint(after.data)
  return { ...after.data, envelope: { ...after.data.envelope, payloadFingerprint } }
}
