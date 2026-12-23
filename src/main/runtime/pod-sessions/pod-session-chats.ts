import { randomBytes } from 'node:crypto'
import { PodSessionError } from '../../../shared/remote-runtime/pod-sessions'
import { unreachable } from './pod-session-release'
import type { Pod, PodSessionDeps, PodSessionOpenInput } from './pod-session-service'

type PodAgents = { agents?: { orcaSessionId?: string | null; kind?: string }[] }

const CALL_TIMEOUT_MS = 30_000
const LAUNCH_TIMEOUT_MS = 180_000

export async function openChats(deps: PodSessionDeps, environment: string): Promise<string[]> {
  const list = (await deps.call(environment, 'agent.list', {}, CALL_TIMEOUT_MS)) as PodAgents
  // The list also carries the terminal agents of workers, which are never the pod's chat.
  return (list.agents ?? []).flatMap((agent) =>
    agent.kind === 'chat' && agent.orcaSessionId ? [agent.orcaSessionId] : []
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

export async function ensurePodChat(
  deps: PodSessionDeps,
  pod: Pod,
  input: PodSessionOpenInput,
  known: string | undefined
): Promise<{ id: string; reused: boolean }> {
  if (known && (await hasChat(deps, pod.environment, known))) {
    return { id: known, reused: true }
  }
  const [existing] = await openChats(deps, pod.environment).catch((error: unknown) => {
    throw unreachable(pod.environment, error)
  })
  if (existing) {
    return { id: existing, reused: true }
  }
  const launched = (await deps.call(
    pod.environment,
    'agent.launch',
    {
      agent: 'claude',
      operationId: `${Date.now()}-${randomBytes(16).toString('hex')}`,
      target: { kind: 'existing', worktree: `path:${pod.projectRoot}` },
      surface: 'chat',
      sessionOptions: { model: input.model },
      ...(input.prompt ? { prompt: { text: input.prompt, delivery: 'submit' } } : {})
    },
    LAUNCH_TIMEOUT_MS
  )) as { outcome?: { kind?: string; sessionId?: string }; receipt?: { detail?: string } }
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
