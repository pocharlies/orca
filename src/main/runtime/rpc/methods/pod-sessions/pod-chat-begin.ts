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

export type PodChatWorkspace = { worktreeId: string; repoId: string }

/** A workspace has one pod, which its chats share: the one it has, or the one being made. */
function podOfWorkspace(worktreeId: string): string | undefined {
  const routes = currentPodRoutes().filter((route) => route.anchorWorktreeId === worktreeId)
  const held =
    routes.find((route) => !route.shared) ??
    routes.findLast((route) => !route.down) ??
    routes.at(-1)
  return (
    held?.instanceId ??
    listPodChatStarts(getAppEnvironment().getPath('userData')).find(
      (start) => start.worktreeId === worktreeId && !start.cancelled
    )?.instanceId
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
  // Chosen and saved with no await between: two chats at once must not make two pods.
  const held = podOfWorkspace(workspace.worktreeId)
  const joined = held ? POD_SESSION_INSTANCE_ID.exec(held) : null
  // Only a pod that exists has its checkout: a chat joining one still being made asks for it too.
  const made = currentPodRoutes().some((route) => route.instanceId === joined?.[0])
  const role = joined?.[2] ?? (process.env.ORCA_POD_CHAT_ROLE || 'cto')
  const createdAt = Date.now()
  const start: PodChatStart = {
    ...chat,
    ...workspace,
    instanceId: joined?.[0] ?? `CHAT-${createdAt}-${role}`,
    ...(made ? { existingPod: true } : {}),
    role,
    createdAt,
    queued: []
  }
  savePodChatStart(getAppEnvironment().getPath('userData'), chat.sessionId, start)
  await context.runtime.showRemoteChatTab(start.worktreeId, chat.sessionId)
  void podSessions(context.runtime).startChat(chat.sessionId)
  return start
}
