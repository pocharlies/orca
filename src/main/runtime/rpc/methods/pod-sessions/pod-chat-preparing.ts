import { agentSessionRefusalError } from '../../../../../shared/agent-session/failures/agent-session-wire-refusals'
import { structuredAgentSessionTabId } from '../../../../../shared/agent-session/view/structured-agent-session-projection'
import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { PodSessionError } from '../../../../../shared/remote-runtime/pod-sessions'
import {
  listPodChatStarts,
  onPodChatStartChanged,
  podChatStart,
  savePodChatStart,
  type PodChatStart
} from '../../../pod-sessions/pod-chat-starts'
import { resolvePodRecipe } from '../../../pod-sessions/pod-session-recipe'
import { currentPodRoutes, field, routePodCall } from '../../../pod-sessions/pod-session-routes'
import { isPersonRpcCaller } from '../../callers/rpc-caller-identity'
import type { RpcContext, RpcRequest } from '../../core'
import { structuredAgentSessionSubscriptionId } from '../structured-sessions/subscriptions/structured-agent-session-subscription-id'
import { answerFromPod, streamFromPod } from './pod-chat-forwarding'
import { attached, cursor, page, PREPARING, queuedMessages } from './pod-chat-preparing-view'
import { podSessions } from './pod-sessions'

type Answer = { handled: false } | { handled: true; result: unknown }

const UNHANDLED: Answer = { handled: false }
/** What the app asks on opening a chat, answered with nothing while there is no agent. */
const NOTHING_TO_DO = new Set(
  ['hold', 'release', 'liveTextShown', 'acknowledgeAttention'].map((name) => `agentSession.${name}`)
)

const userData = (): string => getAppEnvironment().getPath('userData')

export function hasPodChatStarts(): boolean {
  return listPodChatStarts(userData()).length > 0
}

/** Only a new chat a person opens from their app, in a project with a pod recipe, gets a pod. */
async function answerCreate(method: string, params: unknown, context: RpcContext): Promise<Answer> {
  if (
    !isPersonRpcCaller(context) ||
    context.callerScope?.kind === 'bot-share' ||
    field(params, 'resumeFrom') !== undefined ||
    field(params, 'forkFrom') !== undefined
  ) {
    return UNHANDLED
  }
  const selector = field(params, 'worktree')
  if (typeof selector !== 'string') {
    return UNHANDLED
  }
  // A selector or project this server cannot resolve is left to the method, which fails on it.
  const found = await context.runtime
    .showManagedWorktree(selector, undefined, { matchFolders: true })
    .then(async (worktree) => ({
      worktree,
      repo: await context.runtime.showRepo(`id:${worktree.repoId}`)
    }))
    .catch(() => null)
  if (!found || !(await resolvePodRecipe(found.repo.path))) {
    return UNHANDLED
  }
  const agent = field(params, 'agent')
  if (method === 'agentSession.createSupport') {
    return agent === 'claude' ? { handled: true, result: { supported: true } } : UNHANDLED
  }
  if (agent !== 'claude') {
    // Not `structured_agent_session_unsupported`: on that one the app opens a local terminal.
    throw agentSessionRefusalError(
      'agent_session_operation_invalid',
      { reason: 'launchPreparationFailed' },
      'Only Claude chats run in a ticket pod.'
    )
  }
  const envelope = field(params, 'envelope')
  const sessionId = String(field(envelope, 'sessionId'))
  const fingerprint = String(field(envelope, 'payloadFingerprint'))
  const known = podChatStart(userData(), sessionId)
  if (known) {
    if (known.fingerprint !== fingerprint) {
      throw agentSessionRefusalError('agent_session_operation_conflict', {
        reason: 'fingerprintMismatch'
      })
    }
    return { handled: true, result: attached(known, true) }
  }
  const role = process.env.ORCA_POD_CHAT_ROLE || 'cto'
  const createdAt = Date.now()
  const start: PodChatStart = {
    sessionId,
    instanceId: `CHAT-${createdAt}-${role}`,
    role,
    repoId: found.repo.id,
    worktreeId: found.worktree.id,
    fingerprint,
    createdAt,
    queued: [],
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: validated by the create params
    options: field(params, 'options') as PodChatStart['options'],
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: validated by the create params
    optionsMode: field(params, 'optionsMode') as PodChatStart['optionsMode'],
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: validated by the create params
    firstMessage: field(params, 'firstMessage') as PodChatStart['firstMessage']
  }
  savePodChatStart(userData(), sessionId, start)
  await context.runtime.showRemoteChatTab(start.worktreeId, sessionId)
  void podSessions(context.runtime).startChat(sessionId)
  return { handled: true, result: attached(start, false) }
}

function send(start: PodChatStart, params: unknown, context: RpcContext): unknown {
  const envelope = field(params, 'envelope')
  const id = String(field(envelope, 'clientOperationId'))
  const known = start.queued.some((sent) => sent.envelope.clientOperationId === id)
  if (!known) {
    const blocks = field(field(params, 'body'), 'blocks')
    // An attachment is a path on this server, which the pod cannot read.
    if (!Array.isArray(blocks) || blocks.some((block) => field(block, 'type') !== 'text')) {
      throw agentSessionRefusalError(
        'agent_session_operation_invalid',
        { reason: 'attachmentExpired' },
        'Attachments cannot be sent while the pod is being prepared.'
      )
    }
  }
  const next: PodChatStart = known
    ? start
    : // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: validated by the send params
      { ...start, queued: [...start.queued, params as PodChatStart['queued'][number]] }
  if (!known) {
    savePodChatStart(userData(), start.sessionId, next)
    if (start.error) {
      void podSessions(context.runtime).startChat(start.sessionId)
    }
  }
  const position = queuedMessages(next).findIndex((message) => message.messageId === id) + 1
  return {
    ok: true,
    replayed: known,
    fence: 1,
    cursor: cursor(next),
    value: { clientMessageId: id, queued: { messageId: id, position, state: 'waiting' } }
  }
}

/** The chat's one stream: the preparing snapshots, then its pod's once the pod holds it. */
function stream(sessionId: string, context: RpcContext, emit: (result: unknown) => void): void {
  let handedOff = false
  let unlisten = (): void => {}
  const id = structuredAgentSessionSubscriptionId(context, sessionId)
  const release = (): void => context.runtime.cleanupSubscription(id)
  context.runtime.registerSubscriptionCleanup(
    id,
    () => {
      context.signal?.removeEventListener('abort', release)
      unlisten()
      if (!handedOff) {
        emit({ type: 'end' })
      }
    },
    context.connectionId
  )
  context.signal?.addEventListener('abort', release, { once: true })
  const publish = (): void => {
    const start = podChatStart(userData(), sessionId)
    if (start && !start.cancelled) {
      emit({
        type: 'snapshot',
        sessionId,
        fence: 1,
        page: page(start),
        queuedMessages: queuedMessages(start)
      })
      return
    }
    unlisten()
    const route = routePodCall(currentPodRoutes(), 'agentSession.subscribe', { sessionId })
    if (start || !route) {
      release()
      return
    }
    handedOff = true
    // Registering the same subscription id replaces this one.
    void streamFromPod(route, 'agentSession.subscribe', { sessionId }, context, emit).catch(
      (error: unknown) => {
        console.warn('[pod-sessions] no stream after the handoff', error)
        handedOff = false
        release()
      }
    )
  }
  unlisten = onPodChatStartChanged((changed) => {
    if (changed === sessionId) {
      publish()
    }
  })
  publish()
}

async function cancel(start: PodChatStart, context: RpcContext): Promise<void> {
  await context.runtime.hideRemoteChatTab(start.worktreeId, start.sessionId)
  podSessions(context.runtime).dropChat(start.sessionId)
}

/** The app closes a chat by its tab. Null for any other tab. */
async function closeTab(params: unknown, context: RpcContext): Promise<Answer> {
  const tabId = field(params, 'tabId')
  const start = listPodChatStarts(userData()).find(
    ({ sessionId }) =>
      tabId === `agent-session:${sessionId}` || tabId === structuredAgentSessionTabId(sessionId)
  )
  if (!start) {
    return UNHANDLED
  }
  const reason = field(params, 'reason')
  if (reason !== 'user' && !(reason === undefined && context.clientKind === 'mobile')) {
    return {
      handled: true,
      result: { closed: true, refused: true, refusalReason: 'missing-intent' }
    }
  }
  await cancel(start, context)
  return { handled: true, result: { closed: true, retirementConfirmed: true } }
}

/** A chat whose pod is not ready is answered here: nothing of it ever runs on this server. */
export async function answerPreparingChat(
  request: RpcRequest,
  params: unknown,
  context: RpcContext,
  emit?: (result: unknown) => void
): Promise<Answer> {
  const { method } = request
  if (method === 'session.tabs.close') {
    return await closeTab(params, context)
  }
  if (!method.startsWith('agentSession.') || method === 'agentSession.unsubscribe') {
    return UNHANDLED
  }
  if (method === 'agentSession.createSupport') {
    return await answerCreate(method, params, context)
  }
  const several = field(params, 'sessionIds')
  const sessionId = Array.isArray(several)
    ? several.find((id) => podChatStart(userData(), id))
    : (field(params, 'sessionId') ?? field(field(params, 'envelope'), 'sessionId'))
  const start = typeof sessionId === 'string' ? podChatStart(userData(), sessionId) : undefined
  if (!start) {
    // A create retried after the handoff is the pod's chat, never a second one.
    const route =
      method === 'agentSession.create'
        ? routePodCall(currentPodRoutes(), 'agentSession.history', { sessionId })
        : null
    if (route?.kind === 'forward') {
      const history = await answerFromPod(
        route,
        { ...request, method: 'agentSession.history', orchestrationRequestId: undefined },
        { sessionId },
        context
      )
      const replay = field(history, 'page')
      const fence = field(replay, 'fence') ?? 1
      return {
        handled: true,
        result: {
          ok: true,
          replayed: true,
          fence,
          cursor: field(replay, 'liveCursor'),
          value: { sessionId, fence, page: replay, unconfirmedClientMessageIds: [] }
        }
      }
    }
    return method === 'agentSession.create'
      ? await answerCreate(method, params, context)
      : UNHANDLED
  }
  if (context.callerScope?.kind === 'bot-share' || start.cancelled) {
    throw new PodSessionError('pod_caller_not_local', 'This chat cannot be reached.')
  }
  if (method === 'agentSession.create') {
    return await answerCreate(method, params, context)
  }
  if (method === 'agentSession.ensure') {
    return { handled: true, result: attached(start, true) }
  }
  if (method === 'agentSession.history') {
    return { handled: true, result: { ok: true, page: page(start) } }
  }
  if (method === 'agentSession.send') {
    return { handled: true, result: send(start, params, context) }
  }
  if (method === 'agentSession.subscribe' && emit) {
    stream(start.sessionId, context, emit)
    return { handled: true, result: undefined }
  }
  if (method === 'agentSession.cancel') {
    const value = { cancelled: false }
    return {
      handled: true,
      result: { ok: true, replayed: false, fence: 1, cursor: cursor(start), value }
    }
  }
  if (method === 'agentSession.close' || method === 'agentSession.delete') {
    await cancel(start, context)
    return { handled: true, result: { ok: true } }
  }
  if (NOTHING_TO_DO.has(method)) {
    return { handled: true, result: { ok: true } }
  }
  throw new PodSessionError('pod_unreachable', PREPARING)
}
