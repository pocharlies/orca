import { currentPodRoutes, isChatMethod, routePodCall } from '../../pod-sessions/pod-session-routes'
import type { RpcContext } from '../core'

/** A ticket pod's chat is answered by the Orca in its pod, never by this server.
 *  `emit` marks a streaming method. */
export async function answerTicketPod(
  method: string,
  params: unknown,
  context: RpcContext,
  emit?: (result: unknown) => void
): Promise<{ handled: false } | { handled: true; result: unknown }> {
  // The one stream that covers every chat: the pods' are added to it, not answered instead of it.
  if (emit && method === 'agentSession.subscribeStatus') {
    const forwarding = await import('../methods/pod-sessions/pod-chat-forwarding')
    forwarding.relayPodStatus(context, emit)
    return { handled: false }
  }
  const tabs = method.startsWith('session.tabs.')
  if ((!tabs && !isChatMethod(method)) || currentPodRoutes().length === 0) {
    return { handled: false }
  }
  const forwarding = await import('../methods/pod-sessions/pod-chat-forwarding')
  if (tabs) {
    forwarding.restorePodTabs(context.runtime)
    return { handled: false }
  }
  const route = routePodCall(currentPodRoutes(), method, params)
  if (!route) {
    return { handled: false }
  }
  return {
    handled: true,
    result: emit
      ? await forwarding.streamFromPod(route, method, params, context, emit)
      : await forwarding.answerFromPod(route, method, params, context)
  }
}
