import { getAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import { PodSessionError } from '../../../shared/remote-runtime/pod-sessions'
import { podTerminalGrant } from '../../providers/pod-pty/pod-terminal-authority'
import { isPodPtyId } from '../../providers/pod-pty/pod-terminal-mappings'
import type { OrcaRuntimeService } from '../orca-runtime'
import { listPodChatStarts } from './pod-chat-starts'
import { resolvePodRecipe } from './pod-session-recipe'
import { currentPodRoutes } from './pod-session-routes'

/** The chats a workspace waits on while its first pod is made; no route leads to it yet. */
export function preparingPodChats(worktreeId: string): string[] {
  if (currentPodRoutes().some((route) => route.anchorWorktreeId === worktreeId)) {
    return []
  }
  return listPodChatStarts(getAppEnvironment().getPath('userData'))
    .filter((start) => start.worktreeId === worktreeId && !start.cancelled)
    .map((start) => start.sessionId)
}

/** Whether a shell of this server or a chat that is not its pods' works in the workspace. */
export async function hasLocalSession(
  runtime: OrcaRuntimeService,
  worktreeId: string,
  podChats: ReadonlySet<string>
): Promise<boolean> {
  const { terminals } = await runtime.listTerminals(`id:${worktreeId}`)
  if (terminals.some(({ ptyId }) => ptyId && !isPodPtyId(ptyId))) {
    return true
  }
  const { worktrees } = await runtime.getWorktreePs(10_000, true, false, worktreeId, {
    includeSidebarHidden: true
  })
  return worktrees.some(
    (worktree) =>
      worktree.worktreeId === worktreeId &&
      worktree.agents.some(({ orcaSessionId }) => orcaSessionId && !podChats.has(orcaSessionId))
  )
}

/** A recipe project's workspace with no pod and nothing local yet belongs to its future pod:
 *  whatever started or was read here would be a copy its chats never see. */
export async function awaitsItsPod(
  runtime: OrcaRuntimeService,
  worktreeId: string
): Promise<boolean> {
  if (currentPodRoutes().some((route) => route.anchorWorktreeId === worktreeId)) {
    return false
  }
  // A workspace or project this server cannot resolve is left to the caller, which fails on it.
  const repo = await runtime
    .showManagedWorktree(`id:${worktreeId}`, undefined, { matchFolders: true })
    .then((worktree) => runtime.showRepo(`id:${worktree.repoId}`))
    .catch(() => null)
  return (
    repo !== null &&
    (await resolvePodRecipe(repo.path)) !== null &&
    !(await hasLocalSession(runtime, worktreeId, new Set(preparingPodChats(worktreeId))))
  )
}

/** Asked where a shell is born, so a split or a reopened tab is covered too: a person's new
 *  shell is not opened on this server while the workspace's pod is missing. */
export async function assertPersonsShellHasAPlace(
  runtime: OrcaRuntimeService | undefined,
  spawn: {
    worktreeId?: string
    sessionId?: string
    isNewSession?: boolean
    launchAgent?: unknown
  }
): Promise<void> {
  const { worktreeId, sessionId, isNewSession } = spawn
  // An old pane coming back already had its place here.
  if (!runtime || !worktreeId || !podTerminalGrant() || (sessionId && !isNewSession)) {
    return
  }
  if (preparingPodChats(worktreeId).length > 0) {
    throw new PodSessionError(
      'pod_unreachable',
      'El pod de este espacio se está preparando: abre la terminal cuando esté listo.'
    )
  }
  if (await awaitsItsPod(runtime, worktreeId)) {
    throw new PodSessionError(
      'pod_unreachable',
      spawn.launchAgent
        ? 'En este proyecto los agentes se abren como chat'
        : 'Escribe primero en un chat: la terminal se abre en su pod'
    )
  }
}
