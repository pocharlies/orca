import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { structuredAgentSessionCreateParams } from '../../../shared/agent-session/lifecycle/operations/structured-agent-session-create'
import {
  removeEphemeralVmRuntime,
  updateEphemeralVmRuntimeStatus
} from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import { PodSessionError } from '../../../shared/remote-runtime/pod-sessions'
import { cleanupEphemeralVmRuntime } from '../../ephemeral-vm/runtime-service'
import {
  listPodChatStarts,
  podChatStart,
  savePodChatStart,
  type PodChatStart
} from './pod-chat-starts'
import { podRecord } from './pod-session-records'
import { releasePod } from './pod-session-release'
import { forgetPodRoutes, podNameFor } from './pod-session-routes'
import type { Pod, PodSessionDeps, PodSessionOpenInput } from './pod-session-service'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'

/** The pod installs its agent before it answers its first create. */
const CREATE_TIMEOUT_MS = 180_000
const SEND_TIMEOUT_MS = 60_000

const PodAnswer = lazyZodSchema(() =>
  z.union([
    z.object({ ok: z.literal(true), value: z.looseObject({ fence: z.number().optional() }) }),
    z.object({ ok: z.literal(false), refusal: z.looseObject({ message: z.string() }) })
  ])
)

async function ask(
  deps: PodSessionDeps,
  environment: string,
  method: string,
  params: unknown,
  timeoutMs: number
): Promise<{ fence?: number }> {
  const answer = PodAnswer.parse(await deps.call(environment, method, params, timeoutMs))
  if (!answer.ok) {
    throw new PodSessionError('pod_start_failed', answer.refusal.message)
  }
  return answer.value
}

/** Brings the pod of a chat already answered as created up, then hands the chat to it: created
 *  under the same id, its waiting messages sent in order. A failure stays on the entry. */
export async function handOffPodChat(
  deps: PodSessionDeps,
  sessionId: string,
  open: (input: PodSessionOpenInput) => Promise<Pick<Pod, 'environment'>>
): Promise<void> {
  const entry = (): PodChatStart | undefined => podChatStart(deps.userDataPath, sessionId)
  const save = (patch: Partial<PodChatStart>): void => {
    const now = entry()
    if (now) {
      savePodChatStart(deps.userDataPath, sessionId, { ...now, ...patch })
    }
  }
  const start = entry()
  if (!start || start.cancelled) {
    return await discardPodChat(deps, sessionId)
  }
  const { instanceId, repoId, worktreeId, role, existingPod } = start
  save({ error: undefined })
  try {
    // A pod already asked for the chat has its checkout.
    const revision = start.podCreate || existingPod ? {} : await deps.workspaceRevision(worktreeId)
    const held = podRecord(deps.userDataPath, instanceId)?.podWorkspace
    const { environment } = await open({
      ...revision,
      ticket: instanceId.slice(0, -role.length - 1),
      role,
      jiraAccount: role,
      repo: `id:${repoId}`,
      noChat: true,
      // Naming a ticket pod's own workspace would turn it into a shared one, open to this server.
      ...(held && !held.shared ? {} : { anchorWorktreeId: worktreeId })
    })
    const podWorktreeId = podRecord(deps.userDataPath, instanceId)?.podWorkspace?.podWorktreeId
    const now = entry()
    if (!now || now.cancelled || !podWorktreeId) {
      return await discardPodChat(deps, sessionId)
    }
    const create =
      now.podCreate ??
      structuredAgentSessionCreateParams({
        sessionId,
        worktree: `id:${podWorktreeId}`,
        agent: 'claude',
        ...(now.options ? { options: now.options } : {}),
        ...(now.optionsMode ? { optionsMode: now.optionsMode } : {}),
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the client's own create params, validated on arrival
        firstMessage: now.firstMessage as Parameters<
          typeof structuredAgentSessionCreateParams
        >[0]['firstMessage'],
        randomUuid: randomUUID
      })
    save({ podCreate: create })
    const { fence = 1 } = await ask(
      deps,
      environment,
      'agentSession.create',
      create,
      CREATE_TIMEOUT_MS
    )
    const chats = podRecord(deps.userDataPath, instanceId)?.podChatIds ?? []
    updateEphemeralVmRuntimeStatus(deps.userDataPath, instanceId, {
      podChatIds: [...new Set([...chats, sessionId])],
      agentSessionId: sessionId
    })
    forgetPodRoutes()
    // Sends keep landing here while the entry exists, so none overtakes an earlier one.
    for (let next = entry()?.queued[0]; next && !entry()?.cancelled; next = entry()?.queued[0]) {
      await ask(
        deps,
        environment,
        'agentSession.send',
        { ...next, envelope: { ...next.envelope, expectedRuntimeFence: fence } },
        SEND_TIMEOUT_MS
      )
      save({ queued: entry()?.queued.slice(1) ?? [] })
    }
    if (!entry() || entry()?.cancelled) {
      return await discardPodChat(deps, sessionId)
    }
    savePodChatStart(deps.userDataPath, sessionId, null)
  } catch (error) {
    if (!entry() || entry()?.cancelled) {
      return await discardPodChat(deps, sessionId)
    }
    console.warn('[pod-sessions] chat did not start', instanceId, error)
    // A pod that was never asked for the chat holds nothing; one that was may hold it.
    if (!entry()?.podCreate && !existingPod && !otherChats(deps, sessionId, instanceId).any) {
      await destroyPod(deps, instanceId)
    }
    save({ error: error instanceof Error ? error.message : String(error) })
  }
}

/** Carries on with what a restart left half done; a failed one waits for its next message. */
export function resumePodChats(
  userDataPath: string,
  service: { startChat(sessionId: string): Promise<void>; dropChat(sessionId: string): void }
): void {
  let starts: PodChatStart[]
  try {
    starts = listPodChatStarts(userDataPath)
  } catch (error) {
    // This runs while the server starts: an unreadable file must not stop it.
    console.warn('[pod-sessions] chats left preparing were not read', error)
    return
  }
  for (const start of starts) {
    if (start.cancelled) {
      service.dropChat(start.sessionId)
    } else if (!start.error) {
      void service.startChat(start.sessionId)
    }
  }
}

/** A chat closed before its pod took it: nothing of it survives. */
export async function discardPodChat(deps: PodSessionDeps, sessionId: string): Promise<void> {
  const start = podChatStart(deps.userDataPath, sessionId)
  if (start && (start.existingPod || otherChats(deps, sessionId, start.instanceId).any)) {
    return await leavePod(deps, start)
  }
  if (start && (await destroyPod(deps, start.instanceId))) {
    savePodChatStart(deps.userDataPath, sessionId, null)
  }
}

/** The pod is not this chat's to destroy: only the chat goes, and an idle pod is suspended. */
async function leavePod(deps: PodSessionDeps, start: PodChatStart): Promise<void> {
  const { instanceId, sessionId } = start
  const environment = podNameFor(instanceId)
  if (start.podCreate) {
    await deps
      .call(environment, 'agentSession.close', { sessionId }, SEND_TIMEOUT_MS)
      .catch((error: unknown) => console.warn('[pod-sessions] chat not closed', sessionId, error))
  }
  const chats = podRecord(deps.userDataPath, instanceId)?.podChatIds ?? []
  updateEphemeralVmRuntimeStatus(deps.userDataPath, instanceId, {
    podChatIds: chats.filter((chat) => chat !== sessionId)
  })
  forgetPodRoutes()
  savePodChatStart(deps.userDataPath, sessionId, null)
  // Suspending under a chat still on its way in would fail its start.
  if (!otherChats(deps, sessionId, instanceId).preparing) {
    await releasePod(deps, podRecord(deps.userDataPath, instanceId), environment)
  }
}

/** Whether other chats are in the pod, or on their way in. */
function otherChats(
  deps: PodSessionDeps,
  sessionId: string,
  instanceId: string
): { any: boolean; preparing: boolean } {
  const preparing = listPodChatStarts(deps.userDataPath).some(
    (start) => start.instanceId === instanceId && start.sessionId !== sessionId && !start.cancelled
  )
  const held = podRecord(deps.userDataPath, instanceId)?.podChatIds ?? []
  return { preparing, any: preparing || held.some((chat) => chat !== sessionId) }
}

/** False when the pod may still exist, so whoever owns it is kept to try again. */
async function destroyPod(deps: PodSessionDeps, instanceId: string): Promise<boolean> {
  const record = podRecord(deps.userDataPath, instanceId)
  if (!record) {
    return true
  }
  const recipe = record.recipe ?? (await deps.resolveRecipe(record.repoPath ?? ''))
  if (!record.repoPath || !recipe) {
    return false
  }
  const cleaned = await cleanupEphemeralVmRuntime({
    userDataPath: deps.userDataPath,
    repoPath: record.repoPath,
    recipe,
    runtimeId: instanceId
  })
  if (!cleaned.ok) {
    console.warn('[pod-sessions] pod not destroyed', instanceId, cleaned)
    return false
  }
  removeEphemeralVmRuntime(deps.userDataPath, instanceId)
  await deps.environments.remove(podNameFor(instanceId))
  forgetPodRoutes()
  return true
}
