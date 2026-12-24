import { PodSessionError } from '../../../../shared/remote-runtime/pod-sessions'
import {
  currentPodRoutes,
  field,
  isChatMethod,
  routePodCall,
  startSelector
} from '../../pod-sessions/pod-session-routes'
import {
  auditPodTerminal,
  withPodTerminalGrant
} from '../../../providers/pod-pty/pod-terminal-authority'
import { podPtyProvider, rejoinPodShell } from '../../../providers/pod-pty/pod-pty-provider'
import { isPodPtyId } from '../../../providers/pod-pty/pod-terminal-mappings'
import {
  awaitsItsPod,
  hasLocalSession,
  preparingPodChats
} from '../../pod-sessions/pod-workspace-gate'
import { podTerminalCaller } from './pod-terminal-scope'
import type { RpcContext, RpcRequest } from '../core'

export { podScoped } from './pod-terminal-scope'

// What reads or changes a workspace's folder: a pod's local one holds none of the ticket's work.
const FOLDER_METHODS = /^(?:files|git|github|gitlab|hostedReview)\.|^session\.tabs\.openFile$/
// A person's shell on a pod's workspace starts in the pod; see the pod PTY provider.
const SHELL_STARTS = new Set(['terminal.create', 'terminal.split', 'session.tabs.createTerminal'])

// Calls a pod can have a say in. Any other goes on in the same tick: streams count on it.
const POD_CALLS =
  /^(?:agent|agentSession|terminal|session\.tabs|files|git|github|gitlab|hostedReview|worktree|orchestration)\./

type TicketPodAnswer =
  | { handled: false; emit?: (result: unknown) => void }
  | { handled: true; result: unknown }

/** A ticket pod's chat is answered by the Orca in its pod, never by this server.
 *  `emit` marks a streaming method. */
export function answerTicketPod(
  request: RpcRequest,
  params: unknown,
  context: RpcContext,
  emit?: (result: unknown) => void
): TicketPodAnswer | Promise<TicketPodAnswer> {
  return POD_CALLS.test(request.method)
    ? answerPodCall(request, params, context, emit)
    : { handled: false }
}

async function answerPodCall(
  request: RpcRequest,
  params: unknown,
  context: RpcContext,
  emit?: (result: unknown) => void
): Promise<TicketPodAnswer> {
  const { method } = request
  logPodChatCall(method, params, context)
  onPodShell(method, params, context)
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
  await refuseOnUnstartedWorkspace(method, params, context)
  const tabs = method.startsWith('session.tabs.')
  // Anyone else's terminal on a pod's workspace is refused: the CLI, a plugin, an agent.
  const personsShell = SHELL_STARTS.has(method) && podTerminalCaller(context) !== null
  // Built here so a shell can wake and release its pod even right after a restart.
  if (personsShell && currentPodRoutes().length > 0) {
    const { podSessions } = await import('../methods/pod-sessions/pod-sessions')
    podSessions(context.runtime)
  }
  const folder = personsShell
    ? null
    : (startSelector(method, params) ??
      (FOLDER_METHODS.test(method) || method.startsWith('terminal.')
        ? field(params, 'worktree')
        : null))
  // Without a selector a window opens it wherever it is, which may be a pod's local workspace.
  const unnamed = method === 'terminal.create' && typeof field(params, 'worktree') !== 'string'
  if (!tabs && !folder && !unnamed && !isChatMethod(method)) {
    return { handled: false }
  }
  const starting =
    (tabs || typeof folder === 'string') &&
    (await import('../methods/pod-sessions/pod-chat-preparing'))
  if (currentPodRoutes().length === 0 && !(starting && starting.hasPodChatStarts())) {
    return { handled: false }
  }
  if (unnamed) {
    throw new PodSessionError(
      'pod_unreachable',
      'Name the workspace of the new terminal: one that stands for a ticket pod cannot have one.'
    )
  }
  // Listing and stopping a workspace's shells is the person's too.
  if (
    typeof folder === 'string' &&
    !(method.startsWith('terminal.') && podTerminalCaller(context))
  ) {
    await refuseOnPodWorkspace(context, method, folder)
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

/** Which calls each app makes on a pod's chat, to tell opening one from restoring its tab.
 *  The method and no parameters: those hold what was written. */
function logPodChatCall(method: string, params: unknown, context: RpcContext): void {
  const named = [
    field(params, 'sessionId'),
    field(field(params, 'envelope'), 'sessionId'),
    field(params, 'id'),
    field(params, 'tabId')
  ].filter((id) => typeof id === 'string')
  const pod =
    named.length > 0 &&
    currentPodRoutes().find((route) =>
      [...route.sessionIds].some((session) => named.some((id) => id.includes(session)))
    )
  if (pod) {
    console.log(
      `[pod-chat] ${new Date().toISOString()} ${method} pod=${pod.instanceId} down=${pod.down} caller=${context.clientKind ?? 'local'}`
    )
  }
}

/** A pod shell's handle answers only a person: what it shows can hold secrets. */
function onPodShell(method: string, params: unknown, context: RpcContext): void {
  const handle = method.startsWith('terminal.') ? field(params, 'terminal') : null
  if (typeof handle !== 'string') {
    return
  }
  const ptyId = context.runtime.resolveLeafForHandle?.(handle)?.ptyId
  if (!ptyId || !isPodPtyId(ptyId)) {
    return
  }
  const person = podTerminalCaller(context)
  if (!person) {
    const reason = 'Only a person, from an Orca app, can use a ticket pod terminal.'
    auditPodTerminal('refused', { pod: podPtyProvider().podOf(ptyId), ptyId, reason })
    throw new PodSessionError('pod_caller_not_local', reason)
  }
  if (method === 'terminal.subscribe') {
    withPodTerminalGrant(person, () => rejoinPodShell(ptyId))
  }
}

async function workspaceIdOf(context: RpcContext, selector: string): Promise<string | null> {
  // A selector this server cannot resolve is left to the method, which fails on it too.
  return selector.startsWith('id:')
    ? selector.slice('id:'.length)
    : await context.runtime.showManagedWorktree(selector, undefined, { matchFolders: true }).then(
        (worktree) => worktree.id,
        () => null
      )
}

const FOLDER_REFUSED = 'Los archivos de este espacio están en su pod y aún no se ven aquí'

/** A person's files, git and agent in a terminal of a workspace that still waits for its pod.
 *  Their shell is refused where it is born. */
async function refuseOnUnstartedWorkspace(
  method: string,
  params: unknown,
  context: RpcContext
): Promise<void> {
  // Only an Orca app shows them; anyone else's calls cost no workspace lookup.
  if (!podTerminalCaller(context)) {
    return
  }
  const terminalLaunch =
    method.startsWith('agent.launch') && field(params, 'surface') === 'terminal'
  const selector = terminalLaunch
    ? startSelector(method, params)
    : FOLDER_METHODS.test(method)
      ? field(params, 'worktree')
      : null
  if (typeof selector !== 'string') {
    return
  }
  const id = await workspaceIdOf(context, selector)
  // While the first pod is made, `refuseOnPodWorkspace` answers for the folder.
  if (id === null || preparingPodChats(id).length > 0) {
    return
  }
  if (await awaitsItsPod(context.runtime, id)) {
    throw new PodSessionError(
      'pod_unreachable',
      terminalLaunch ? 'En este proyecto los agentes se abren como chat' : FOLDER_REFUSED
    )
  }
}

async function refuseOnPodWorkspace(
  context: RpcContext,
  method: string,
  selector: string
): Promise<void> {
  const id = await workspaceIdOf(context, selector)
  if (id === null) {
    return
  }
  const pod = currentPodRoutes().find((route) => route.anchorWorktreeId === id)
  const preparing = preparingPodChats(id)
  const folder = FOLDER_METHODS.test(method)
  if (!pod?.podOnly) {
    // A shared workspace starts things here as always; its folder is refused only while nothing
    // local works in it, since its files would pass for the pod's.
    const chats = pod?.sessionIds ?? new Set(preparing)
    if (
      !folder ||
      (!pod && preparing.length === 0) ||
      (await hasLocalSession(context.runtime, id, chats))
    ) {
      return
    }
  }
  if (pod && SHELL_STARTS.has(method)) {
    auditPodTerminal('refused', { pod: pod.instanceId, reason: `${method} without a person` })
  }
  throw new PodSessionError(
    'pod_unreachable',
    folder
      ? FOLDER_REFUSED
      : 'This workspace stands for a ticket pod: nothing starts in it on this server.'
  )
}
