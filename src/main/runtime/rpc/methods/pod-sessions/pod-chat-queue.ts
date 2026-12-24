import { randomUUID } from 'node:crypto'
import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { queuePending, type PodPendingMessage } from '../../../pod-sessions/pod-pending-messages'
import { field, type PodCallRoute } from '../../../pod-sessions/pod-session-routes'
import type { RpcRequest } from '../../core'

/** Keeps a message for a sleeping pod's chat and answers as the pod would for a queued one. */
export function queueForSleepingPod(
  route: Extract<PodCallRoute, { kind: 'forward' }>,
  request: RpcRequest,
  params: unknown,
  person: boolean
): unknown {
  const { method, orchestrationRequestId, orchestrationContractVersion } = request
  if (method !== 'agentSession.send' && method !== 'agent.send') {
    return undefined
  }
  const operation = field(field(params, 'envelope'), 'clientOperationId')
  const requestId = orchestrationRequestId ?? randomUUID()
  const id = typeof operation === 'string' ? operation : requestId
  const position = queuePending(getAppEnvironment().getPath('userData'), {
    instanceId: route.pod.instanceId,
    sessionId: route.sessionId,
    id,
    method,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: validated by the method's params
    params: params as PodPendingMessage['params'],
    // `agent.send` is replayed by this id, so the pod never takes it twice.
    ...(method === 'agent.send' ? { orchestrationRequestId: requestId } : {}),
    ...(orchestrationContractVersion === undefined ? {} : { orchestrationContractVersion }),
    since: Date.now(),
    person
  })
  if (method === 'agentSession.send') {
    return {
      ok: true,
      replayed: false,
      fence: 1,
      cursor: { epoch: `pending-${route.sessionId}`, sequence: 0 },
      value: { clientMessageId: id, queued: { messageId: id, position, state: 'waiting' } }
    }
  }
  return {
    status: 'accepted',
    receipt: {
      v: 1,
      kind: 'chat',
      orcaSessionId: route.sessionId,
      chat: {
        sessionId: route.sessionId,
        operationId: id,
        fingerprint: 'pending',
        epoch: 'pending',
        fence: 0
      },
      requestId,
      delivery: 'admitted_queued'
    }
  }
}
