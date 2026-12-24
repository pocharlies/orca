import type {
  AgentSessionAttachResult,
  AgentSessionHistoryPage
} from '../../../../../shared/agent-session/agent-session-wire'
import type { PodChatStart } from '../../../pod-sessions/pod-chat-starts'
import { field } from '../../../pod-sessions/pod-session-routes'

// What a chat whose pod is not ready answers with, in the shapes a chat on this server answers.

export const PREPARING = 'Preparando el pod…'

export function note(start: PodChatStart): string {
  if (start.error) {
    return `El pod no arrancó: ${start.error}\nEnvía otro mensaje para reintentar.`
  }
  return start.existingPod
    ? `Se abre en el pod de este espacio, con la cuenta de Jira del pod (rol ${start.role}).`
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
  return start.queued.map((sent, index) => ({
    messageId: sent.envelope.clientOperationId,
    position: index + 1,
    state: 'waiting',
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a send body, validated on arrival
    body: sent.body as NonNullable<AgentSessionHistoryPage['queuedMessages']>[number]['body']
  }))
}

/** The opening message is already a turn of the transcript; only later sends wait in the queue. */
function openingItem(start: PodChatStart): AgentSessionHistoryPage['items'] {
  const id = field(start.firstMessage, 'clientMessageId')
  return typeof id === 'string'
    ? [
        {
          itemId: id,
          revision: 1,
          sequence: 0,
          observedAt: start.createdAt,
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a send body, validated on arrival
          body: field(
            start.firstMessage,
            'body'
          ) as AgentSessionHistoryPage['items'][number]['body']
        }
      ]
    : []
}

export function page(start: PodChatStart, text = note(start)): AgentSessionHistoryPage {
  const at = cursor(start)
  return {
    sessionId: start.sessionId,
    epoch: at.epoch,
    fence: 1,
    direction: 'tail',
    items: [
      ...openingItem(start),
      {
        itemId: 'pod-preparing',
        revision: at.sequence,
        sequence: at.sequence,
        observedAt: start.createdAt,
        body: { kind: 'status', text }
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

export function attached(start: PodChatStart, replayed: boolean, text?: string): unknown {
  const value: AgentSessionAttachResult = {
    sessionId: start.sessionId,
    fence: 1,
    page: page(start, text),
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
