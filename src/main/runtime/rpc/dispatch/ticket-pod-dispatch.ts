import { PodSessionError } from '../../../../shared/remote-runtime/pod-sessions'
import {
  currentPodRoutes,
  isChatMethod,
  routePodCall,
  startSelector
} from '../../pod-sessions/pod-session-routes'
import type { RpcContext, RpcRequest } from '../core'

/** A ticket pod's chat is answered by the Orca in its pod, never by this server.
 *  `emit` marks a streaming method. */
export async function answerTicketPod(
  request: RpcRequest,
  params: unknown,
  context: RpcContext,
  emit?: (result: unknown) => void
): Promise<{ handled: false } | { handled: true; result: unknown }> {
  const { method } = request
  // The one stream that covers every chat: the pods' are added to it, not answered instead of it.
  if (emit && method === 'agentSession.subscribeStatus') {
    const forwarding = await import('../methods/pod-sessions/pod-chat-forwarding')
    forwarding.relayPodStatus(context, emit)
    return { handled: false }
  }
  const tabs = method.startsWith('session.tabs.')
  const starts = startSelector(method, params)
  if ((!tabs && !starts && !isChatMethod(method)) || currentPodRoutes().length === 0) {
    return { handled: false }
  }
  if (starts) {
    await refuseOnPodWorkspace(context, starts)
  }
  const forwarding = await import('../methods/pod-sessions/pod-chat-forwarding')
  if (tabs) {
    await forwarding.restorePodTabs(context.runtime)
    const closed =
      method === 'session.tabs.close'
        ? await forwarding.closePodTab(request, params, context)
        : null
    return closed ? { handled: true, result: closed } : { handled: false }
  }
  const route = routePodCall(currentPodRoutes(), method, params)
  if (!route) {
    return { handled: false }
  }
  return {
    handled: true,
    result: emit
      ? await forwarding.streamFromPod(route, method, params, context, emit)
      : await forwarding.answerFromPod(route, request, params, context)
  }
}

async function refuseOnPodWorkspace(context: RpcContext, selector: string): Promise<void> {
  // A selector this server cannot resolve is left to the method, which fails on it too.
  const id = await context.runtime
    .showManagedWorktree(selector, undefined, { matchFolders: true })
    .then(
      (worktree) => worktree.id,
      () => null
    )
  if (currentPodRoutes().some((route) => route.anchorWorktreeId === id)) {
    throw new PodSessionError(
      'pod_unreachable',
      "Nothing can be started on a ticket pod's local workspace yet."
    )
  }
}
