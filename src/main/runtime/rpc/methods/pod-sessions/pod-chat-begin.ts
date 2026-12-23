import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { savePodChatStart, type PodChatStart } from '../../../pod-sessions/pod-chat-starts'
import { resolvePodRecipe } from '../../../pod-sessions/pod-session-recipe'
import { currentPodRoutes } from '../../../pod-sessions/pod-session-routes'
import type { RpcContext } from '../../core'
import { podSessions } from './pod-sessions'

export type PodChatWorkspace = { worktreeId: string; repoId: string }

/** The workspace a selector names, when a new chat there gets a pod. A ticket pod's local
 *  workspace is not one: starting anything there stays refused. */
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
  if (
    !found ||
    currentPodRoutes().some(
      (route) => !route.shared && route.anchorWorktreeId === found.worktreeId
    ) ||
    !(await resolvePodRecipe(found.repo.path))
  ) {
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
  const role = process.env.ORCA_POD_CHAT_ROLE || 'cto'
  const createdAt = Date.now()
  const start: PodChatStart = {
    ...chat,
    ...workspace,
    instanceId: `CHAT-${createdAt}-${role}`,
    role,
    createdAt,
    queued: []
  }
  savePodChatStart(getAppEnvironment().getPath('userData'), chat.sessionId, start)
  await context.runtime.showRemoteChatTab(start.worktreeId, chat.sessionId)
  void podSessions(context.runtime).startChat(chat.sessionId)
  return start
}
