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
import { podTerminalCaller } from './pod-terminal-scope'
import type { RpcContext, RpcRequest } from '../core'

// What reads or changes a workspace's folder: a pod's local one holds none of the ticket's work.
const FOLDER_METHODS = /^(?:files|git|github|gitlab|hostedReview)\.|^session\.tabs\.openFile$/
// A person's shell on a pod's workspace starts in the pod; see the pod PTY provider.
const SHELL_STARTS = new Set(['terminal.create', 'terminal.split', 'session.tabs.createTerminal'])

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
  const tabs = method.startsWith('session.tabs.')
  // Anyone else's terminal on a pod's workspace is refused: the CLI, a plugin, an agent.
  const personsShell = SHELL_STARTS.has(method) && podTerminalCaller(context) !== null
  if (personsShell) {
    await refuseWhilePreparing(context, method, startSelector(method, params))
  }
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

/** The chats a workspace waits on while its first pod is made; no route leads to it yet. */
async function preparingChats(worktreeId: string): Promise<string[]> {
  const preparing = await import('../methods/pod-sessions/pod-chat-preparing')
  return currentPodRoutes().some((route) => route.anchorWorktreeId === worktreeId)
    ? []
    : preparing.podChatsPreparingIn(worktreeId)
}

/** A person's shell goes to the workspace's pod: until there is one, none is opened here. */
async function refuseWhilePreparing(
  context: RpcContext,
  method: string,
  selector: string | null
): Promise<void> {
  const id = selector === null ? null : await workspaceIdOf(context, selector)
  if (id !== null && (await preparingChats(id)).length > 0) {
    const reason = `${method} while the pod is being prepared`
    auditPodTerminal('refused', { reason })
    throw new PodSessionError(
      'pod_unreachable',
      'El pod de este espacio se está preparando: abre la terminal cuando esté listo.'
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
  const preparing = pod ? [] : await preparingChats(id)
  const folder = FOLDER_METHODS.test(method)
  if (!pod?.podOnly) {
    // A shared workspace starts things here as always; its folder is refused only while nothing
    // local works in it, since its files would pass for the pod's.
    const chats = pod?.sessionIds ?? new Set(preparing)
    if (
      !folder ||
      (!pod && preparing.length === 0) ||
      (await hasLocalSession(context, id, chats))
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
      ? 'Los archivos de este espacio están en su pod y aún no se ven aquí'
      : 'This workspace stands for a ticket pod: nothing starts in it on this server.'
  )
}

async function hasLocalSession(
  context: RpcContext,
  worktreeId: string,
  podChats: ReadonlySet<string>
): Promise<boolean> {
  const { terminals } = await context.runtime.listTerminals(`id:${worktreeId}`)
  if (terminals.some(({ ptyId }) => ptyId && !isPodPtyId(ptyId))) {
    return true
  }
  const { worktrees } = await context.runtime.getWorktreePs(10_000, true, false, worktreeId, {
    includeSidebarHidden: true
  })
  return worktrees.some(
    (worktree) =>
      worktree.worktreeId === worktreeId &&
      worktree.agents.some(({ orcaSessionId }) => orcaSessionId && !podChats.has(orcaSessionId))
  )
}
