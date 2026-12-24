import {
  PodSessionError,
  POD_SESSION_INSTANCE_ID
} from '../../../shared/remote-runtime/pod-sessions'
import {
  listEphemeralVmRuntimes,
  updateEphemeralVmRuntimeStatus
} from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import type { EphemeralVmRuntimeRecord } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'
import { listPodChatStarts } from './pod-chat-starts'
import { PodWorktreeAnswer } from './pod-session-answers'
import { podRecord } from './pod-session-records'
import { forgetPodRoutes } from './pod-session-routes'
import type { Pod, PodSessionOpenInput } from './pod-session-service'
import type { PodSessionDeps } from './pod-session-deps'

const CALL_TIMEOUT_MS = 30_000
/** Every pod shares one bounded store, so one that names chats without end cannot fill it. */
const MAX_POD_CHATS = 100

/** A pod's shells show its branch: another workspace joins it only on that same one. */
export function assertPodBranch(
  record: EphemeralVmRuntimeRecord | undefined,
  input: PodSessionOpenInput
): void {
  const prior = record?.podWorkspace
  const another = input.anchorWorktreeId && input.anchorWorktreeId !== prior?.anchorWorktreeId
  if (prior && another && input.branch !== prior.branch) {
    throw new PodSessionError('pod_unreachable', 'The pod of this ticket is on another branch.')
  }
}

/** Gives the pod its local workspace and returns why it could not hang from the parent. */
export async function placePod(
  deps: PodSessionDeps,
  id: string,
  pod: Pod,
  input: PodSessionOpenInput,
  chat: string | undefined
): Promise<string | undefined> {
  const prior = podRecord(deps.userDataPath, id)?.podWorkspace
  const repo = await deps.showRepo(input.repo)
  const branch = prior ? prior.branch : input.branch
  const podWorktreeId =
    prior?.podWorktreeId ??
    PodWorktreeAnswer.parse(
      await deps.call(
        pod.environment,
        'worktree.show',
        { worktree: `path:${pod.projectRoot}` },
        CALL_TIMEOUT_MS
      )
    ).worktree.id
  // Saved as soon as it exists: a chat opened there must find this pod, not make another.
  const anchorWorktreeId =
    input.anchorWorktreeId ?? (await deps.anchors.ensure(repo.id, id, prior?.anchorWorktreeId))
  updateEphemeralVmRuntimeStatus(deps.userDataPath, id, {
    podWorkspace: {
      anchorWorktreeId,
      podWorktreeId,
      ...(branch ? { branch } : {}),
      jiraAccount: prior?.jiraAccount ?? input.jiraAccount,
      ...((prior ? prior.podOnly : !input.anchorWorktreeId) ? { podOnly: true } : {}),
      ...((prior ? prior.personSession : input.personSession) ? { personSession: true } : {})
    }
  })
  await keepPodChats(deps, id, chat ? [chat] : [])
  if (!input.parentWorktree) {
    return undefined
  }
  return await deps.anchors.setParent(anchorWorktreeId, input.parentWorktree).then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error))
  )
}

/** Remembers the pod's chats and shows each as a tab of its local workspace. The pod names
 *  them, so one this server or another pod holds is never taken: its calls would go to the pod. */
export async function keepPodChats(
  deps: PodSessionDeps,
  id: string,
  seen: readonly string[]
): Promise<void> {
  const known = podRecord(deps.userDataPath, id)?.podChatIds ?? []
  const preparing = new Set(listPodChatStarts(deps.userDataPath).map((start) => start.sessionId))
  const own: string[] = []
  for (const sessionId of seen.filter((chat) => !preparing.has(chat)).slice(0, MAX_POD_CHATS)) {
    if (!known.includes(sessionId) && !(await deps.anchors.hosts(sessionId))) {
      own.push(sessionId)
    }
  }
  // Read after the checks, which let other calls change the records: no two pods hold one chat.
  const record = podRecord(deps.userDataPath, id)
  if (!record?.podWorkspace) {
    return
  }
  const others = new Set(
    listEphemeralVmRuntimes(deps.userDataPath).flatMap((entry) =>
      entry.id === id ? [] : (entry.podChatIds ?? [])
    )
  )
  const added = own.filter((sessionId) => !others.has(sessionId))
  const chats = [...new Set([...(record.podChatIds ?? []), ...added])].slice(-MAX_POD_CHATS)
  updateEphemeralVmRuntimeStatus(deps.userDataPath, id, { podChatIds: chats })
  forgetPodRoutes()
  for (const sessionId of chats) {
    await deps.anchors.showChat(record.podWorkspace.anchorWorktreeId, sessionId)
  }
}

/** A released or destroyed pod's chats leave their saved tabs behind: those are taken down. */
export async function showPodChats(deps: PodSessionDeps): Promise<void> {
  for (const start of listPodChatStarts(deps.userDataPath)) {
    if (!start.cancelled) {
      await deps.anchors.showChat(start.worktreeId, start.sessionId)
    }
  }
  for (const record of listEphemeralVmRuntimes(deps.userDataPath)) {
    const anchor = record.podWorkspace?.anchorWorktreeId
    if (anchor && POD_SESSION_INSTANCE_ID.test(record.id)) {
      for (const sessionId of record.podChatIds ?? []) {
        await (record.status === 'cleaned' || record.podReleased
          ? deps.anchors.hideChat(anchor, sessionId)
          : deps.anchors.showChat(anchor, sessionId))
      }
    }
  }
}
