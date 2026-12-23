import { agentSessionRefusalError } from '../../../../../shared/agent-session/failures/agent-session-wire-refusals'
import type { PodChatStart } from '../../../pod-sessions/pod-chat-starts'
import { currentPodRoutes, routePodCall } from '../../../pod-sessions/pod-session-routes'
import type { RpcContext, RpcRequest } from '../../core'
import { structuredAgentSessionSubscriptionId } from '../structured-sessions/subscriptions/structured-agent-session-subscription-id'
import { isPersonsNewChat } from './pod-chat-callers'
import { streamFromPod } from './pod-chat-forwarding'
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
  if (route?.kind !== 'forward' || !route.pod.down) {
    return { handled: false }
  }
  const { sessionId, pod } = route
  // The preparing view's shapes, for a chat that has a pod already.
  const view: PodChatStart = {
    sessionId,
    instanceId: pod.instanceId,
    role: '',
    repoId: '',
    worktreeId: pod.anchorWorktreeId,
    fingerprint: '',
    createdAt: Date.now(),
    queued: []
  }
  const wake = (): Promise<void> => podSessions(context.runtime).wake(pod.instanceId)
  const wakeBehind = (): void => {
    void wake().catch((error: unknown) => console.warn('[pod-sessions] pod not woken', error))
  }
  if (method === 'agentSession.send') {
    wakeBehind()
    throw agentSessionRefusalError(
      'agent_session_operation_invalid',
      { reason: 'providerStarting' },
      'The pod is waking up. Send the message again once the chat has loaded.'
    )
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
