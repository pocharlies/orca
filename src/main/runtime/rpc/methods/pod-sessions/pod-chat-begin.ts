import { createHash } from 'node:crypto'
import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { POD_SESSION_INSTANCE_ID } from '../../../../../shared/remote-runtime/pod-sessions'
import { savePodChatStart, type PodChatStart } from '../../../pod-sessions/pod-chat-starts'
import { resolvePodRecipe } from '../../../pod-sessions/pod-session-recipe'
import { currentPodRoutes } from '../../../pod-sessions/pod-session-routes'
import type { RpcContext } from '../../core'
import { podSessions } from './pod-sessions'

export type PodChatWorkspace = { worktreeId: string; repoId: string }

/** A workspace has one pod, which its chats share. Until it exists its name comes from the
 *  workspace alone, so two chats at once ask for the same one. */
function podOfWorkspace(worktreeId: string): { instanceId: string; role: string; made: boolean } {
  const held = currentPodRoutes().find((route) => route.anchorWorktreeId === worktreeId)
  const role = held
    ? POD_SESSION_INSTANCE_ID.exec(held.instanceId)![2]
    : // The variable is for tests only: an installation leaves it unset.
      process.env.ORCA_POD_CHAT_ROLE || 'cto'
  const key = createHash('sha256').update(worktreeId).digest('hex').slice(0, 12)
  return {
    instanceId: held?.instanceId ?? `WS-${Number.parseInt(key, 16)}-${role}`,
    role,
    made: held !== undefined
  }
}

/** The workspace a selector names, when a new chat there runs in a pod. */
export async function podChatWorkspace(
  context: RpcContext,
  selector: unknown
): Promise<PodChatWorkspace | null> {
  if (typeof selector !== 'string') {
    return null
  }
  // A selector or project this server cannot resolve is left to the method, which fails on it.
  const found = await context.runtime
    .showManagedWorktree(selector, undefined, { matchFolders: true })
    .then(async (worktree) => ({
      worktreeId: worktree.id,
      repo: await context.runtime.showRepo(`id:${worktree.repoId}`)
    }))
    .catch(() => null)
  if (!found || !(await resolvePodRecipe(found.repo.path))) {
    return null
  }
  return { worktreeId: found.worktreeId, repoId: found.repo.id }
}

/** Records the chat, shows its tab and starts its pod; the caller answers before the pod is up. */
export async function beginPodChat(
  context: RpcContext,
  workspace: PodChatWorkspace,
  chat: Pick<PodChatStart, 'sessionId' | 'fingerprint' | 'options' | 'optionsMode' | 'firstMessage'>
): Promise<PodChatStart> {
  // Only a pod that exists has its checkout: a chat joining one still being made asks for it too.
  const { instanceId, role, made } = podOfWorkspace(workspace.worktreeId)
  const start: PodChatStart = {
    ...chat,
    ...workspace,
    instanceId,
    ...(made ? { existingPod: true } : {}),
    role,
    createdAt: Date.now(),
    queued: []
  }
  savePodChatStart(getAppEnvironment().getPath('userData'), chat.sessionId, start)
  await context.runtime.showRemoteChatTab(start.worktreeId, chat.sessionId)
  void podSessions(context.runtime).startChat(chat.sessionId)
  return start
}
