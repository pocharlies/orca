import { PodSessionError } from '../../../../shared/remote-runtime/pod-sessions'
import {
  currentPodRoutes,
  field,
  isChatMethod,
  routePodCall,
  startSelector
} from '../../pod-sessions/pod-session-routes'
import type { RpcContext, RpcRequest } from '../core'

// What reads or changes a workspace's folder: a pod's local one holds none of the ticket's work.
const FOLDER_METHODS =
  /^(?:files|git|github|gitlab|hostedReview|terminal)\.|^session\.tabs\.openFile$/

/** A ticket pod's chat is answered by the Orca in its pod, never by this server.
 *  `emit` marks a streaming method. */
export async function answerTicketPod(
  request: RpcRequest,
  params: unknown,
  context: RpcContext,
  emit?: (result: unknown) => void
): Promise<
  { handled: false; emit?: (result: unknown) => void } | { handled: true; result: unknown }
> {
  const { method } = request
  // The one stream that covers every chat: the pods' are added to it, not answered instead of it.
  if (emit && method === 'agentSession.subscribeStatus') {
    const forwarding = await import('../methods/pod-sessions/pod-chat-forwarding')
    forwarding.relayPodStatus(context, emit)
    const preparing = await import('../methods/pod-sessions/pod-chat-preparing-status')
    return { handled: false, emit: preparing.withPreparingStatus(context, emit) }
  }
  if (['agent.launch', 'agent.launchReplay', 'worktree.create'].includes(method)) {
    const launch = await import('../methods/pod-sessions/pod-chat-launch')
    const answer = await launch.answerPodLaunch(request, params, context)
    if (answer.handled) {
      return answer
    }
  }
  if (method.startsWith('agentSession.') || method === 'session.tabs.close') {
    const preparing = await import('../methods/pod-sessions/pod-chat-preparing')
    const answer = await preparing.answerPreparingChat(request, params, context, emit)
    if (answer.handled) {
      return answer
    }
  }
  if (
    ['orchestration.partyLocation', 'orchestration.partyOpen', 'agentSession.reveal'].includes(
      method
    )
  ) {
    const reopen = await import('../methods/pod-sessions/pod-chat-reopen')
    const answer = await reopen.answerChatReopen(method, params, context)
    if (answer.handled) {
      return answer
    }
  }
  const tabs = method.startsWith('session.tabs.')
  const folder =
    startSelector(method, params) ??
    (FOLDER_METHODS.test(method) ? field(params, 'worktree') : null)
  // Without a selector a window opens it wherever it is, which may be a pod's local workspace.
  const unnamed = method === 'terminal.create' && typeof folder !== 'string'
  if (!tabs && !folder && !unnamed && !isChatMethod(method)) {
    return { handled: false }
  }
  const starting = tabs && (await import('../methods/pod-sessions/pod-chat-preparing'))
  if (currentPodRoutes().length === 0 && !(starting && starting.hasPodChatStarts())) {
    return { handled: false }
  }
  if (unnamed) {
    throw new PodSessionError(
      'pod_unreachable',
      'Name the workspace of the new terminal: one that stands for a ticket pod cannot have one.'
    )
  }
  if (typeof folder === 'string') {
    await refuseOnPodWorkspace(context, folder)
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
  const id = selector.startsWith('id:')
    ? selector.slice('id:'.length)
    : await context.runtime.showManagedWorktree(selector, undefined, { matchFolders: true }).then(
        (worktree) => worktree.id,
        () => null
      )
  if (currentPodRoutes().some((route) => !route.shared && route.anchorWorktreeId === id)) {
    throw new PodSessionError(
      'pod_unreachable',
      "This workspace stands for a ticket pod: its files, git and terminals are in the pod, not here, and can't be used from this app yet."
    )
  }
}
