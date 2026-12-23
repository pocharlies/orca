import type {
  AgentSessionAttachResult,
  AgentSessionHistoryPage
} from '../../../../../shared/agent-session/agent-session-wire'
import type { PodChatStart } from '../../../pod-sessions/pod-chat-starts'
import { field } from '../../../pod-sessions/pod-session-routes'

// What a chat whose pod is not ready answers with, in the shapes a chat on this server answers.

export const PREPARING = 'Preparando el pod…'

export function note(start: PodChatStart): string {
  return start.error
    ? `El pod no arrancó: ${start.error}\nEnvía otro mensaje para reintentar.`
    : PREPARING
}

/** Grows with every change, so a client that holds an older copy takes the new one. */
export const revision = (start: PodChatStart): number =>
  1 + start.queued.length + (start.error ? 1000 : 0)

export const cursor = (start: PodChatStart): { epoch: string; sequence: number } => ({
  epoch: 'pod-preparing',
  sequence: revision(start)
})

export function queuedMessages(
  start: PodChatStart
): NonNullable<AgentSessionHistoryPage['queuedMessages']> {
  const first = start.firstMessage
  const all = [
    ...(first ? [{ id: field(first, 'clientMessageId'), body: field(first, 'body') }] : []),
    ...start.queued.map((sent) => ({ id: sent.envelope.clientOperationId, body: sent.body }))
  ]
  return all.map((message, index) => ({
    messageId: String(message.id),
    position: index + 1,
    state: 'waiting',
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a send body, validated on arrival
    body: message.body as NonNullable<AgentSessionHistoryPage['queuedMessages']>[number]['body']
  }))
}

export function page(start: PodChatStart): AgentSessionHistoryPage {
  const at = cursor(start)
  return {
    sessionId: start.sessionId,
    epoch: at.epoch,
    fence: 1,
    direction: 'tail',
    items: [
      {
        itemId: 'pod-preparing',
        revision: at.sequence,
        sequence: at.sequence,
        observedAt: start.createdAt,
        body: { kind: 'status', text: note(start) }
      }
    ],
    removedItemIds: [],
    submissions: [],
    window: { oldest: at, newest: at, nextCursor: at },
    liveCursor: at,
    hasOlder: false,
    hasNewer: false,
    queuedMessages: queuedMessages(start)
  }
}

export function attached(start: PodChatStart, replayed: boolean): unknown {
  const value: AgentSessionAttachResult = {
    sessionId: start.sessionId,
    fence: 1,
    page: page(start),
    unconfirmedClientMessageIds: []
  }
  const first = field(start.firstMessage, 'clientMessageId')
  return {
    ok: true,
    replayed,
    fence: 1,
    cursor: cursor(start),
    value:
      typeof first === 'string'
        ? {
            ...value,
            firstMessage: {
              clientMessageId: first,
              fence: 1,
              payloadFingerprint: start.fingerprint,
              dispatchState: 'pending',
              providerItemId: null,
              reason: null,
              submittedAt: start.createdAt,
              resolvedAt: null
            }
          }
        : value
  }
}
