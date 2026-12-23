import type { AgentSessionStatusSummary } from '../../../../../shared/agent-session/agent-session-wire'
import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import {
  listPodChatStarts,
  onPodChatStartChanged,
  podChatStart,
  type PodChatStart
} from '../../../pod-sessions/pod-chat-starts'
import { currentPodRoutes, field } from '../../../pod-sessions/pod-session-routes'
import type { RpcContext } from '../../core'
import { note, queuedMessages, revision } from './pod-chat-preparing-view'

function statusRow(start: PodChatStart): AgentSessionStatusSummary {
  const opening = field(field(start.firstMessage, 'body'), 'blocks')
  const block: unknown = Array.isArray(opening)
    ? opening[0]
    : queuedMessages(start)[0]?.body.blocks[0]
  const text = field(block, 'text')
  return {
    sessionId: start.sessionId,
    workspaceId: start.worktreeId,
    agent: 'claude',
    status: start.error ? 'idle' : 'working',
    latestPrompt: typeof text === 'string' ? text : '',
    lastAssistantMessage: note(start),
    updatedAt: start.createdAt + revision(start),
    ...(start.error
      ? {}
      : { hostExecutionOwned: true as const, hostExecutionPhase: 'starting' as const })
  }
}

/** Adds the preparing chats to a status stream. Its snapshot replaces every row a client holds,
 *  so theirs follow it. */
export function withPreparingStatus(
  context: RpcContext,
  emit: (result: unknown) => void
): (result: unknown) => void {
  if (context.callerScope?.kind === 'bot-share' || context.signal?.aborted) {
    return emit
  }
  const userData = getAppEnvironment().getPath('userData')
  const publish = (sessionId: string): void => {
    const start = podChatStart(userData, sessionId)
    if (start && !start.cancelled) {
      emit({ type: 'status', session: statusRow(start) })
    } else if (!currentPodRoutes().some((route) => route.sessionIds.has(sessionId))) {
      emit({ type: 'removed', sessionIds: [sessionId] })
    }
  }
  const unlisten = onPodChatStartChanged(publish)
  const id = `agentSession.status.preparing:${context.connectionId ?? 'local'}:${context.requestId}`
  const release = (): void => context.runtime.cleanupSubscription(id)
  context.runtime.registerSubscriptionCleanup(
    id,
    () => {
      context.signal?.removeEventListener('abort', release)
      unlisten()
    },
    context.connectionId
  )
  context.signal?.addEventListener('abort', release, { once: true })
  return (result) => {
    emit(result)
    if (field(result, 'type') === 'snapshot') {
      for (const { sessionId } of listPodChatStarts(userData)) {
        publish(sessionId)
      }
    }
  }
}
