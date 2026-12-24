import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { listPending } from '../../../pod-sessions/pod-pending-messages'
import type { PodChatStart } from '../../../pod-sessions/pod-chat-starts'
import { currentPodRoutes, routePodCall } from '../../../pod-sessions/pod-session-routes'
import type { RpcContext, RpcRequest } from '../../core'
import { structuredAgentSessionSubscriptionId } from '../structured-sessions/subscriptions/structured-agent-session-subscription-id'
import { isPersonsNewChat } from './pod-chat-callers'
import { endPodStreams, streamFromPod } from './pod-chat-forwarding'
import { queueForSleepingPod } from './pod-chat-queue'
import { attached, page } from './pod-chat-preparing-view'
import { podSessions } from './pod-sessions'

type Answer = { handled: false } | { handled: true; result: unknown }

const WAKING = 'Despertando el pod…'
const ANSWERED = new Set(
  ['subscribe', 'history', 'ensure', 'send', 'hold'].map((name) => `agentSession.${name}`)
)

/** An app asking about a chat whose pod sleeps is answered at once: a wake outlasts its patience. */
export function answerWakingChat(
  request: RpcRequest,
  params: unknown,
  context: RpcContext,
  emit?: (result: unknown) => void
): Answer {
  const { method } = request
  const route =
    ANSWERED.has(method) && isPersonsNewChat(context)
      ? routePodCall(currentPodRoutes(), method, params)
      : null
  if (route?.kind !== 'forward') {
    return { handled: false }
  }
  const { sessionId, pod } = route
  // A pod being suspended still reads as up, and whoever writes to it waits just the same.
  if (!pod.down && !podSessions(context.runtime).asleep(pod.instanceId)) {
    return { handled: false }
  }
  // The preparing view's shapes, for a chat that has a pod already.
  const view: PodChatStart = {
    sessionId,
    instanceId: pod.instanceId,
    role: '',
    repoId: '',
    worktreeId: pod.anchorWorktreeId,
    fingerprint: '',
    createdAt: Date.now(),
    queued: listPending(getAppEnvironment().getPath('userData'))
      .filter((held) => held.sessionId === sessionId && held.method === 'agentSession.send')
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: validated by the send params
      .map((held) => held.params as PodChatStart['queued'][number])
  }
  const wake = (): Promise<boolean> => podSessions(context.runtime).wake(pod.instanceId, true)
  const wakeBehind = (): void => {
    void wake().catch((error: unknown) => console.warn('[pod-sessions] pod not woken', error))
  }
  if (method === 'agentSession.send') {
    // Kept before the wake, which delivers it.
    const result = queueForSleepingPod(route, request, params, true)
    wakeBehind()
    endPodStreams(sessionId)
    return { handled: true, result }
  }
  if (method === 'agentSession.subscribe') {
    if (!emit) {
      return { handled: false }
    }
    void stream()
    return { handled: true, result: undefined }
  }
  wakeBehind()
  if (method === 'agentSession.history') {
    return { handled: true, result: { ok: true, page: page(view, WAKING) } }
  }
  if (method === 'agentSession.ensure') {
    return { handled: true, result: attached(view, true, WAKING) }
  }
  return { handled: true, result: { ok: true } }

  async function stream(): Promise<void> {
    let handedOff = false
    let closed = false
    const id = structuredAgentSessionSubscriptionId(context, sessionId)
    const release = (): void => context.runtime.cleanupSubscription(id)
    context.runtime.registerSubscriptionCleanup(
      id,
      () => {
        closed = true
        context.signal?.removeEventListener('abort', release)
        if (!handedOff) {
          emit?.({ type: 'end' })
        }
      },
      context.connectionId
    )
    context.signal?.addEventListener('abort', release, { once: true })
    const show = (text: string): void => {
      emit?.({ type: 'snapshot', sessionId, fence: 1, page: page(view, text), queuedMessages: [] })
    }
    show(WAKING)
    try {
      await wake()
      const awake = routePodCall(currentPodRoutes(), method, { sessionId })
      if (closed || !awake || !emit) {
        return release()
      }
      handedOff = true
      // Registering the same subscription id replaces this one.
      await streamFromPod(awake, method, { sessionId }, context, emit)
    } catch (error) {
      console.warn('[pod-sessions] pod not woken', error)
      handedOff = false
      show(`El pod no despertó: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
