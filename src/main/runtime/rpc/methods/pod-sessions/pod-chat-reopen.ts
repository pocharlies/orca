import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import type { AiVaultListResult } from '../../../../../shared/ai-vault/contracts/ai-vault-types'
import type { OrchestrationPartyLocationResult } from '../../../../../shared/orchestration/orchestration-caller-status'
import { listPodChatHistory, podHistoryRow } from '../../../pod-sessions/pod-chat-history'
import { currentPodRoutes, field } from '../../../pod-sessions/pod-session-routes'
import type { RpcContext } from '../../core'
import { isPersonsNewChat } from './pod-chat-callers'
import { podSessions } from './pod-sessions'

type Answer = { handled: false } | { handled: true; result: unknown }

const UNHANDLED: Answer = { handled: false }

/** This server's history with its pods' chats, which none of its own scans can see. */
export function withPodHistory(
  result: AiVaultListResult,
  scope: { scopeOnly?: boolean; scopePaths?: readonly string[] },
  opensChat: (agent: string) => boolean
): AiVaultListResult {
  const listed = new Set(result.sessions.map((row) => row.structuredSession?.sessionId))
  const inScope = (cwd: string | null): boolean =>
    !scope.scopeOnly ||
    !scope.scopePaths ||
    scope.scopePaths.some((path) => cwd === path || cwd?.startsWith(`${path}/`))
  const rows = listPodChatHistory(getAppEnvironment().getPath('userData'))
    .filter((entry) => opensChat(entry.row.agent) && !listed.has(entry.sessionId))
    .map(podHistoryRow)
    .filter((row) => inScope(row.cwd))
  return rows.length > 0 ? { ...result, sessions: [...result.sessions, ...rows] } : result
}

/** A pod's chat this server has listed, open or not. */
function podChatOf(sessionId: string) {
  const entry = listPodChatHistory(getAppEnvironment().getPath('userData')).find(
    (row) => row.sessionId === sessionId
  )
  const open = currentPodRoutes().find((route) => route.sessionIds.has(sessionId))
  if (open) {
    return {
      instanceId: open.instanceId,
      worktreeId: open.anchorWorktreeId,
      agent: entry?.row.agent ?? 'claude'
    }
  }
  return entry
    ? { instanceId: entry.instanceId, worktreeId: entry.anchorWorktreeId, agent: entry.row.agent }
    : null
}

/** The two calls an app makes to open a chat from history: where it is, and publish its tab. */
export async function answerChatReopen(
  method: string,
  params: unknown,
  context: RpcContext
): Promise<Answer> {
  const reveal = method === 'agentSession.reveal'
  const named = String(field(params, reveal ? 'sessionId' : 'address'))
  const sessionId = named.replace(/^orca_session_id:/, '')
  const chat = isPersonsNewChat(context) ? podChatOf(sessionId) : null
  if (!chat) {
    return UNHANDLED
  }
  if (!reveal) {
    const location: OrchestrationPartyLocationResult = {
      location: { kind: 'chat', sessionId, worktreeId: chat.worktreeId }
    }
    return { handled: true, result: location }
  }
  await podSessions(context.runtime).reopen(chat.instanceId, sessionId)
  return {
    handled: true,
    result: {
      ok: true,
      sessionId,
      workspaceId: chat.worktreeId,
      agent: chat.agent,
      readable: true
    }
  }
}
