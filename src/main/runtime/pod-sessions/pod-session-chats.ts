import { randomBytes } from 'node:crypto'
import {
  PodSessionError,
  type PodSessionChat,
  type PodSessionWorker
} from '../../../shared/remote-runtime/pod-sessions'
import { PodAgentsAnswer, PodLaunchAnswer, PodWorkersAnswer } from './pod-session-answers'
import { isActiveWorker, unreachable } from './pod-session-release'
import type { Pod, PodSessionOpenInput } from './pod-session-service'
import type { PodSessionDeps } from './pod-session-deps'

const CALL_TIMEOUT_MS = 30_000
const LAUNCH_TIMEOUT_MS = 180_000

async function openChats(deps: PodSessionDeps, environment: string): Promise<PodSessionChat[]> {
  const list = PodAgentsAnswer.parse(
    await deps.call(environment, 'agent.list', {}, CALL_TIMEOUT_MS)
  )
  // The list also carries the terminal agents of workers, which are never the pod's chat.
  return (list.agents ?? []).flatMap((agent) =>
    agent.kind === 'chat' && agent.orcaSessionId
      ? [
          {
            orcaSessionId: agent.orcaSessionId,
            state: agent.state ?? 'unknown',
            ...(agent.workingMode ? { workingMode: agent.workingMode } : {})
          }
        ]
      : []
  )
}

async function hasChat(
  deps: PodSessionDeps,
  environment: string,
  sessionId: string
): Promise<boolean> {
  try {
    await deps.call(environment, 'agent.show', { id: sessionId }, CALL_TIMEOUT_MS)
    return true
  } catch (error) {
    if (error instanceof PodSessionError && error.remoteCode === 'agent_unknown') {
      return false
    }
    throw unreachable(environment, error)
  }
}

/** Active workers: the ones this Orca dispatched to the pod and the ones launched inside it. */
async function podWorkers(deps: PodSessionDeps, environment: string): Promise<PodSessionWorker[]> {
  const answer = await deps
    .call(environment, 'orchestration.workerList', {}, CALL_TIMEOUT_MS)
    .catch(() => null)
  const inside = PodWorkersAnswer.safeParse(answer).data?.workers ?? []
  const rows = inside.flatMap(({ dispatchId, dispatchStatus }) =>
    dispatchId && dispatchStatus && isActiveWorker(dispatchStatus)
      ? [{ dispatchId, state: dispatchStatus }]
      : []
  )
  const all = [...rows, ...(await deps.workersOn(environment))]
  return [...new Map(all.map((worker) => [worker.dispatchId, worker])).values()]
}

/** What a running pod holds; `open` is null when its Orca did not list its chats. */
export async function runningPodContents(
  deps: PodSessionDeps,
  environment: string,
  recorded: string | undefined
): Promise<{ open: number | null; chats: PodSessionChat[]; workers: PodSessionWorker[] }> {
  const listed = await openChats(deps, environment).catch(() => null)
  if (!listed) {
    return { open: null, chats: [], workers: await deps.workersOn(environment) }
  }
  const chats = [...listed]
  // A chat with no prompt has no tab, so only asking by id finds it.
  if (
    recorded &&
    !listed.some((chat) => chat.orcaSessionId === recorded) &&
    (await hasChat(deps, environment, recorded).catch(() => false))
  ) {
    chats.push({ orcaSessionId: recorded, state: 'idle' })
  }
  return { open: listed.length, chats, workers: await podWorkers(deps, environment) }
}

export async function ensurePodChat(
  deps: PodSessionDeps,
  pod: Pod,
  input: PodSessionOpenInput,
  known: string | undefined,
  /** The operation of a launch still unanswered, by pod. */
  launches: Map<string, string>
): Promise<{ id: string; reused: boolean }> {
  if (known && (await hasChat(deps, pod.environment, known))) {
    return { id: known, reused: true }
  }
  const operationId =
    launches.get(pod.environment) ?? `${Date.now()}-${randomBytes(16).toString('hex')}`
  launches.set(pod.environment, operationId)
  const answer = await deps
    .call(
      pod.environment,
      'agent.launch',
      {
        agent: 'claude',
        operationId,
        target: { kind: 'existing', worktree: `path:${pod.projectRoot}` },
        surface: 'chat',
        sessionOptions: { model: input.model },
        ...(input.prompt ? { prompt: { text: input.prompt, delivery: 'submit' } } : {})
      },
      LAUNCH_TIMEOUT_MS
    )
    .catch((error: unknown) => {
      // A pod that refused would replay its refusal; only an unanswered launch is asked again.
      if (error instanceof PodSessionError && error.remoteCode) {
        launches.delete(pod.environment)
      }
      throw error
    })
  launches.delete(pod.environment)
  const launched = PodLaunchAnswer.parse(answer)
  const sessionId = launched.outcome?.kind === 'structured' && launched.outcome.sessionId
  if (!sessionId) {
    throw new PodSessionError(
      'pod_start_failed',
      `The pod opened no chat: ${launched.receipt?.detail ?? 'no structured outcome'}`
    )
  }
  if (input.title) {
    // The name is cosmetic: the chat is already open.
    await deps
      .call(
        pod.environment,
        'agentSession.rename',
        { sessionId, name: input.title },
        CALL_TIMEOUT_MS
      )
      .catch(() => undefined)
  }
  return { id: sessionId, reused: false }
}
