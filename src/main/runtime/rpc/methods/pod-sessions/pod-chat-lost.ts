import type { PodCallRoute } from '../../../pod-sessions/pod-session-routes'
import type { RpcContext, RpcRequest } from '../../core'
import { isPersonsNewChat } from './pod-chat-callers'
import { queueForSleepingPod } from './pod-chat-queue'
import { podSessions } from './pod-sessions'

/** A message whose pod is gone is kept as a sleeping pod's, and wakes it by the same rules. */
export async function keptForLostPod(
  route: PodCallRoute,
  request: RpcRequest,
  params: unknown,
  context: RpcContext
): Promise<unknown> {
  const message = request.method === 'agentSession.send' || request.method === 'agent.send'
  if (route.kind !== 'forward' || !message) {
    return undefined
  }
  const pods = podSessions(context.runtime)
  if (!(await pods.lost(route.pod.instanceId))) {
    return undefined
  }
  const person = isPersonsNewChat(context)
  const kept = queueForSleepingPod(route, request, params, person)
  void pods
    .wake(route.pod.instanceId, person)
    .catch((error: unknown) => console.warn('[pod-sessions] lost pod not woken', error))
  return kept
}
