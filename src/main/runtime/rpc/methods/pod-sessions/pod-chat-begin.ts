import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { POD_SESSION_INSTANCE_ID } from '../../../../../shared/remote-runtime/pod-sessions'
import {
  listPodChatStarts,
  savePodChatStart,
  type PodChatStart
} from '../../../pod-sessions/pod-chat-starts'
import { resolvePodRecipe } from '../../../pod-sessions/pod-session-recipe'
import { currentPodRoutes } from '../../../pod-sessions/pod-session-routes'
import type { RpcContext } from '../../core'
import { podSessions } from './pod-sessions'

export type PodChatWorkspace = { worktreeId: string; repoId: string; podInstanceId?: string }

/** The pod a new chat in this workspace joins: a ticket's, or the one a new workspace already
 *  got. A project's root gets a pod per chat. */
function podOfWorkspace(worktreeId: string, isRoot: boolean): string | undefined {
  const routes = currentPodRoutes().filter((route) => route.anchorWorktreeId === worktreeId)
  const ticket = routes.find((route) => !route.shared)
  if (ticket || isRoot) {
    return ticket?.instanceId
  }
  const preparing = listPodChatStarts(getAppEnvironment().getPath('userData')).find(
    (start) => start.worktreeId === worktreeId && !start.cancelled
  )
  return (
    (routes.findLast((route) => !route.down) ?? routes.at(-1))?.instanceId ?? preparing?.instanceId
  )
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
      isRoot: worktree.isMainWorktree,
      repo: await context.runtime.showRepo(`id:${worktree.repoId}`)
    }))
    .catch(() => null)
  if (!found || !(await resolvePodRecipe(found.repo.path))) {
    return null
  }
  const podInstanceId = podOfWorkspace(found.worktreeId, found.isRoot)
  return {
    worktreeId: found.worktreeId,
    repoId: found.repo.id,
    ...(podInstanceId ? { podInstanceId } : {})
  }
}

/** Records the chat, shows its tab and starts its pod; the caller answers before the pod is up. */
export async function beginPodChat(
  context: RpcContext,
  workspace: PodChatWorkspace,
  chat: Pick<PodChatStart, 'sessionId' | 'fingerprint' | 'options' | 'optionsMode' | 'firstMessage'>
): Promise<PodChatStart> {
  const { podInstanceId, ...place } = workspace
  const joined = podInstanceId ? POD_SESSION_INSTANCE_ID.exec(podInstanceId) : null
  const role = joined?.[2] ?? (process.env.ORCA_POD_CHAT_ROLE || 'cto')
  const createdAt = Date.now()
  const start: PodChatStart = {
    ...chat,
    ...place,
    instanceId: joined?.[0] ?? `CHAT-${createdAt}-${role}`,
    ...(joined ? { existingPod: true } : {}),
    role,
    createdAt,
    queued: []
  }
  savePodChatStart(getAppEnvironment().getPath('userData'), chat.sessionId, start)
  await context.runtime.showRemoteChatTab(start.worktreeId, chat.sessionId)
  void podSessions(context.runtime).startChat(chat.sessionId)
  return start
}
