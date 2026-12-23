import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { PodSessionError } from '../../../../../shared/remote-runtime/pod-sessions'
import { createOrchestrationEnvironmentTransport } from '../../../../ipc/runtime-environments/requests/orchestration-environment-transport'
import {
  renameWorkspace,
  type PodCallRoute,
  type PodRoute
} from '../../../pod-sessions/pod-session-routes'
import type { RpcContext } from '../../core'
import { structuredAgentSessionSubscriptionId } from '../structured-sessions/subscriptions/structured-agent-session-subscription-id'
import { podSessions } from './pod-sessions'

const CALL_TIMEOUT_MS = 60_000
/** `agent.wait` answers when the turn ends. */
const WAIT_TIMEOUT_MS = 600_000
const CLOSING = new Set(['agentSession.close', 'agentSession.delete'])

/** Resolves the pod that answers a chat call, awake and only for a caller who may use it. */
async function reach(route: PodCallRoute, context: RpcContext): Promise<PodRoute> {
  if (route.kind === 'refuse') {
    throw new PodSessionError('pod_unreachable', route.reason)
  }
  // A shared agent's rules are read from this server's records, which hold nothing of a pod's chat.
  if (context.callerScope?.kind === 'bot-share') {
    throw new PodSessionError('pod_caller_not_local', 'A shared agent cannot reach a ticket pod.')
  }
  if (route.pod.down) {
    await podSessions(context.runtime).wake(route.pod.instanceId)
  }
  return route.pod
}

const toPod = (pod: PodRoute, params: unknown): unknown =>
  renameWorkspace(params, pod.anchorWorktreeId, pod.podWorktreeId)

const fromPod = (pod: PodRoute, result: unknown): unknown =>
  renameWorkspace(result, pod.podWorktreeId, pod.anchorWorktreeId)

export async function answerFromPod(
  route: PodCallRoute,
  method: string,
  params: unknown,
  context: RpcContext
): Promise<unknown> {
  const pod = await reach(route, context)
  const response = await createOrchestrationEnvironmentTransport().call(
    pod.environment,
    method,
    toPod(pod, params),
    method === 'agent.wait' ? WAIT_TIMEOUT_MS : CALL_TIMEOUT_MS
  )
  if (!response.ok) {
    const refused = new PodSessionError('pod_unreachable', response.error.message)
    refused.remoteCode = response.error.code
    throw refused
  }
  if (CLOSING.has(method) && route.kind === 'forward') {
    // The chat is already closed; a pod that cannot be released yet stays up.
    await podSessions(context.runtime)
      .closed(pod.instanceId, route.sessionId)
      .catch((error: unknown) => console.warn('[pod-sessions] release after close failed', error))
  }
  return fromPod(pod, response.result)
}

/** Relays one chat's stream from its pod until the client unsubscribes or disconnects. */
export async function streamFromPod(
  route: PodCallRoute,
  method: string,
  params: unknown,
  context: RpcContext,
  emit: (result: unknown) => void
): Promise<void> {
  const pod = await reach(route, context)
  if (route.kind !== 'forward' || context.signal?.aborted) {
    return
  }
  const { runtime, connectionId, signal } = context
  const { subscribeRuntimeEnvironment } =
    await import('../../../../ipc/runtime-environments/requests/runtime-environment-transport-routing')
  const subscriptionId = structuredAgentSessionSubscriptionId(context, route.sessionId)
  let closed = false
  let unsubscribe = (): void => {}
  const release = (): void => runtime.cleanupSubscription(subscriptionId)
  runtime.registerSubscriptionCleanup(
    subscriptionId,
    () => {
      if (closed) {
        return
      }
      closed = true
      signal?.removeEventListener('abort', release)
      unsubscribe()
      emit({ type: 'end' })
    },
    connectionId
  )
  signal?.addEventListener('abort', release, { once: true })
  const subscription = await subscribeRuntimeEnvironment(
    getAppEnvironment().getPath('userData'),
    pod.environment,
    method,
    toPod(pod, params),
    CALL_TIMEOUT_MS,
    {
      onEvent: (event) => {
        if (closed) {
          return
        }
        if (event.type === 'response' && event.response.ok) {
          emit(fromPod(pod, event.response.result))
        } else if (event.type !== 'binary') {
          release()
        }
      },
      onClose: release
    }
  ).catch((error: unknown) => {
    release()
    throw new PodSessionError(
      'pod_unreachable',
      error instanceof Error ? error.message : String(error)
    )
  })
  if (closed) {
    subscription.close()
  } else {
    unsubscribe = () => subscription.close()
  }
}

const restored = new WeakSet<RpcContext['runtime']>()

/** A restart drops the tabs of pod chats; the first tab read after it puts them back. */
export function restorePodTabs(runtime: RpcContext['runtime']): void {
  if (!restored.has(runtime)) {
    restored.add(runtime)
    podSessions(runtime).showChats()
  }
}
