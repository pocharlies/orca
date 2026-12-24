import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { structuredAgentSessionTabId } from '../../../../../shared/agent-session/view/structured-agent-session-projection'
import type { RuntimeMobileSessionTabCloseResult } from '../../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type { AgentListResult } from '../../../../../shared/agent-conversations/agent-conversation-contracts'
import { PodSessionError } from '../../../../../shared/remote-runtime/pod-sessions'
import { podChatStart } from '../../../pod-sessions/pod-chat-starts'
import { createOrchestrationEnvironmentTransport } from '../../../../ipc/runtime-environments/requests/orchestration-environment-transport'
import {
  currentPodRoutes,
  field,
  onPodRoutesChanged,
  podAgentRows,
  podStatusEvents,
  renameWorkspace,
  type PodCallRoute,
  type PodRoute
} from '../../../pod-sessions/pod-session-routes'
import { PodAgentRowsAnswer } from '../../../pod-sessions/pod-session-answers'
import type { RpcContext, RpcRequest } from '../../core'
import { structuredAgentSessionSubscriptionId } from '../structured-sessions/subscriptions/structured-agent-session-subscription-id'
import { isPersonsNewChat } from './pod-chat-callers'
import { queueForSleepingPod } from './pod-chat-queue'
import { fingerprintForPod } from './pod-chat-create-fingerprint'
import { podSessions } from './pod-sessions'
import { subscribeToPod } from './pod-subscription'
import { withUndelivered } from './pod-chat-undelivered'

const CALL_TIMEOUT_MS = 60_000
/** `agent.wait` answers when the turn ends. */
const WAIT_TIMEOUT_MS = 600_000
const CLOSING = new Set(['agentSession.close', 'agentSession.delete'])
/** What someone does in a chat, as opposed to reading it: its pod's idle time starts over. */
const USES = new Set(
  [
    'continueInterrupted',
    'conversationCommand',
    'create',
    'queuedMessageSend',
    'queuedMessagesResume',
    'queuedMessagesSendAll',
    'respondToApproval',
    'respondToQuestion',
    'resumeUsageLimitContinue',
    'rewind',
    'send',
    'sendRecorded',
    'skipAsyncQuestions'
  ]
    .map((name) => `agentSession.${name}`)
    .concat('agent.send')
)

/** Reading a chat: from anything but a person it leaves a sleeping pod asleep. */
const READS = new Set([
  'agent.read',
  'agent.show',
  'agentSession.history',
  'agentSession.options',
  'agentSession.subscribe'
])

/** Resolves the pod that answers a chat call, awake and only for a caller who may use it. */
async function reach(route: PodCallRoute, method: string, context: RpcContext): Promise<PodRoute> {
  if (route.kind === 'refuse') {
    throw new PodSessionError('pod_unreachable', route.reason)
  }
  // A shared agent's rules are read from this server's records, which hold nothing of a pod's chat.
  if (context.callerScope?.kind === 'bot-share') {
    throw new PodSessionError('pod_caller_not_local', 'A shared agent cannot reach a ticket pod.')
  }
  const person = isPersonsNewChat(context)
  const pods = podSessions(context.runtime)
  const leftAsleep = !person && READS.has(method) && pods.asleep(route.pod.instanceId)
  if (leftAsleep || !(await pods.wake(route.pod.instanceId, person))) {
    throw new PodSessionError('pod_unreachable', 'The pod is asleep.')
  }
  return route.pod
}

const toPod = (pod: PodRoute, params: unknown): unknown =>
  renameWorkspace(params, pod.anchorWorktreeId, pod.podWorktreeId)

const fromPod = (pod: PodRoute, result: unknown): unknown =>
  renameWorkspace(result, pod.podWorktreeId, pod.anchorWorktreeId)

export async function answerFromPod(
  route: PodCallRoute,
  request: RpcRequest,
  params: unknown,
  context: RpcContext
): Promise<unknown> {
  if (
    route.kind === 'forward' &&
    context.callerScope?.kind !== 'bot-share' &&
    podSessions(context.runtime).holds(route.pod.instanceId, isPersonsNewChat(context))
  ) {
    const queued = queueForSleepingPod(route, request, params, false)
    if (queued !== undefined) {
      return queued
    }
  }
  const { method, orchestrationRequestId, orchestrationContractVersion } = request
  const pod = await reach(route, method, context)
  const translated = toPod(pod, params)
  const response = await createOrchestrationEnvironmentTransport().call(
    pod.environment,
    method,
    method === 'agentSession.create' ? fingerprintForPod(request.params, translated) : translated,
    method === 'agent.wait' ? WAIT_TIMEOUT_MS : CALL_TIMEOUT_MS,
    // The pod keeps the receipt of a keyed write, so a retry is not sent twice.
    { orchestrationRequestId, orchestrationContractVersion }
  )
  if (!response.ok) {
    const refused = new PodSessionError('pod_unreachable', response.error.message)
    refused.remoteCode = response.error.code
    throw refused
  }
  if (USES.has(method)) {
    podSessions(context.runtime).used(pod.instanceId)
  }
  if (CLOSING.has(method) && route.kind === 'forward') {
    // The chat is already closed; a pod that cannot be released yet stays up.
    await podSessions(context.runtime)
      .closed(pod.instanceId, route.sessionId)
      .catch((error: unknown) => console.warn('[pod-sessions] release after close failed', error))
  }
  const result = fromPod(pod, response.result)
  return method === 'agentSession.history' && route.kind === 'forward'
    ? withUndelivered(route.sessionId, result)
    : result
}

/** Runs `onRelease` when the client unsubscribes or disconnects. */
function holdSubscription(context: RpcContext, id: string, onRelease: () => void): () => void {
  const { runtime, connectionId, signal } = context
  const release = (): void => runtime.cleanupSubscription(id)
  runtime.registerSubscriptionCleanup(
    id,
    () => {
      signal?.removeEventListener('abort', release)
      onRelease()
    },
    connectionId
  )
  signal?.addEventListener('abort', release, { once: true })
  return release
}

/** The open streams of each chat, by session. */
const openStreams = new Map<string, Set<() => void>>()

/** Ends a chat's streams: the client subscribes again and is told its pod is being woken. */
export function endPodStreams(sessionId: string): void {
  for (const release of openStreams.get(sessionId) ?? []) {
    release()
  }
}

/** Relays one chat's stream from its pod. */
export async function streamFromPod(
  route: PodCallRoute,
  method: string,
  params: unknown,
  context: RpcContext,
  emit: (result: unknown) => void
): Promise<void> {
  const pod = await reach(route, method, context)
  if (route.kind !== 'forward' || context.signal?.aborted) {
    return
  }
  let unsubscribe = (): void => {}
  const open = openStreams.get(route.sessionId) ?? new Set()
  const release = holdSubscription(
    context,
    structuredAgentSessionSubscriptionId(context, route.sessionId),
    () => {
      open.delete(release)
      if (open.size === 0) {
        openStreams.delete(route.sessionId)
      }
      unsubscribe()
      emit({ type: 'end' })
    }
  )
  openStreams.set(route.sessionId, open.add(release))
  unsubscribe = subscribeToPod(
    pod.environment,
    method,
    toPod(pod, params),
    (result) => emit(withUndelivered(route.sessionId, fromPod(pod, result))),
    release
  )
}

/** Adds the running pods' chats to a status stream; the local ones come from its handler. */
export function relayPodStatus(context: RpcContext, emit: (result: unknown) => void): void {
  if (context.callerScope?.kind === 'bot-share' || context.signal?.aborted) {
    return
  }
  // By pod, with the chats it held when dialled: a new one only shows in a new snapshot.
  const streams = new Map<string, { chats: string; close: () => void }>()
  const follow = (): void => {
    const live = currentPodRoutes().filter((pod) => !pod.down)
    // A chat still being handed over does not count yet: counting it then brings a snapshot
    // that replaces its preparing row.
    const userData = getAppEnvironment().getPath('userData')
    const chatsOf = (pod: PodRoute): string =>
      [...pod.sessionIds].filter((id) => !podChatStart(userData, id)).join()
    for (const [environment, stream] of streams) {
      if (!live.some((pod) => pod.environment === environment && chatsOf(pod) === stream.chats)) {
        streams.delete(environment)
        stream.close()
      }
    }
    for (const pod of live) {
      const { environment } = pod
      if (streams.has(environment)) {
        continue
      }
      const close = subscribeToPod(
        environment,
        'agentSession.subscribeStatus',
        null,
        (event) => {
          const pod = currentPodRoutes().find((route) => route.environment === environment)
          for (const frame of pod ? podStatusEvents(pod, event) : []) {
            emit(frame)
          }
        },
        // Dropped here, so the next change to the pods dials it again.
        () => streams.delete(environment)
      )
      streams.set(environment, { chats: chatsOf(pod), close })
    }
  }
  const unfollow = onPodRoutesChanged(follow)
  holdSubscription(
    context,
    `agentSession.status.pods:${context.connectionId ?? 'local'}:${context.requestId}`,
    () => {
      unfollow()
      for (const stream of streams.values()) {
        stream.close()
      }
      streams.clear()
    }
  )
  follow()
}

/** The local `agent.list` plus the chats of the running pods; a pod that does not answer adds
 *  none, and none is woken for it. */
export async function withPodChats(
  local: AgentListResult,
  worktreeId: string | undefined,
  context: RpcContext
): Promise<AgentListResult> {
  const pods = currentPodRoutes().filter(
    (pod) => !pod.down && (!worktreeId || pod.anchorWorktreeId === worktreeId)
  )
  if (pods.length === 0 || context.callerScope?.kind === 'bot-share') {
    return local
  }
  const transport = createOrchestrationEnvironmentTransport()
  const remote = await Promise.all(
    pods.map(async (pod) => {
      const response = await transport
        .call(pod.environment, 'agent.list', {}, CALL_TIMEOUT_MS)
        .catch(() => null)
      const answer = response?.ok ? PodAgentRowsAnswer.safeParse(response.result) : null
      return answer?.success ? podAgentRows(pod, answer.data.agents) : []
    })
  )
  const added = remote.flat()
  const ids = new Set(added.map((row) => row.orcaSessionId))
  return {
    ...local,
    agents: [...local.agents.filter((row) => !ids.has(row.orcaSessionId)), ...added]
  }
}

/** This server's own tab rebuilds drop pod chats: every tab read puts them back. */
export async function restorePodTabs(runtime: RpcContext['runtime']): Promise<void> {
  // This server's restore goes first: run after, it rebuilds the lists without them.
  await runtime.restoreStructuredAgentSessionTabs()
  await podSessions(runtime).showChats()
}

/** The app closes a chat by its tab: a pod chat's is closed in its pod, never only here.
 *  Null for any other tab. */
export async function closePodTab(
  request: RpcRequest,
  params: unknown,
  context: RpcContext
): Promise<RuntimeMobileSessionTabCloseResult | null> {
  const tabId = field(params, 'tabId')
  for (const pod of currentPodRoutes()) {
    for (const sessionId of pod.sessionIds) {
      if (
        tabId !== `agent-session:${sessionId}` &&
        tabId !== structuredAgentSessionTabId(sessionId)
      ) {
        continue
      }
      // Only a person's close ends the chat; a client tidying its lists does not (old phones send none).
      const reason = field(params, 'reason')
      if (reason !== 'user' && !(reason === undefined && context.clientKind === 'mobile')) {
        return { closed: true, refused: true, refusalReason: 'missing-intent' }
      }
      await answerFromPod(
        { kind: 'forward', pod, sessionId },
        { ...request, method: 'agentSession.close', orchestrationRequestId: undefined },
        { sessionId },
        context
      )
      return { closed: true, retirementConfirmed: true }
    }
  }
  return null
}
