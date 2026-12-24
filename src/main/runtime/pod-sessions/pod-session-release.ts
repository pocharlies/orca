import {
  PodSessionError,
  withoutPairingOffer,
  type PodSessionReleaseRow
} from '../../../shared/remote-runtime/pod-sessions'
import type { EphemeralVmRuntimeRecord } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'
import { suspendEphemeralVmRuntime } from '../../ephemeral-vm/runtime-service'
import {
  PodAgentsAnswer,
  PodInspectionAnswer,
  PodListAnswer,
  PodTerminalsAnswer,
  PodWorkersAnswer
} from './pod-session-answers'
import { notePodConversations } from './pod-provider-sessions'
import type { PodSessionDeps } from './pod-session-deps'

const CALL_TIMEOUT_MS = 30_000

export function unreachable(environment: string, error: unknown): PodSessionError {
  return new PodSessionError(
    'pod_unreachable',
    `The Orca in ${environment} did not answer: ${error instanceof Error ? error.message : String(error)}`
  )
}

export async function answers(deps: PodSessionDeps, environment: string): Promise<boolean> {
  return await deps
    .call(environment, 'status.get', undefined, CALL_TIMEOUT_MS)
    .then(() => true)
    .catch(() => false)
}

export function isActiveWorker(dispatchStatus: string | undefined): boolean {
  return dispatchStatus === 'pending' || dispatchStatus === 'dispatched'
}

/** Suspends one pod if its Orca proves it idle; null when the pod is not up. */
export async function releasePod(
  deps: PodSessionDeps,
  record: EphemeralVmRuntimeRecord | undefined,
  environment: string,
  /** Asleep for lack of use: idle chats do not hold it, and its disk stays. */
  idle = false
): Promise<PodSessionReleaseRow | null> {
  if (record?.status !== 'running' && record?.status !== 'suspend_failed') {
    return null
  }
  // Without its pairing the pod was destroyed outside this Orca (`orca-pod.sh cerrar`).
  if (!(await deps.environments.has(environment))) {
    return null
  }
  const kept = (reason: string): PodSessionReleaseRow => ({
    environment,
    suspended: false,
    reason
  })
  const active = await activity(deps, environment, idle).catch(
    (error: unknown) => unreachable(environment, error).message
  )
  if (active) {
    return kept(active)
  }
  await notePodConversations(deps, record.id, environment)
  const { repoPath } = record
  const recipe = record.recipe ?? (repoPath ? await deps.resolveRecipe(repoPath) : null)
  if (!repoPath || !recipe) {
    return kept('The pod has no recipe to suspend it with.')
  }
  const result = await suspendEphemeralVmRuntime({
    userDataPath: deps.userDataPath,
    repoPath,
    recipe,
    runtimeId: record.id,
    ...(idle ? { idle } : {})
  })
  if (!result.ok) {
    return kept(withoutPairingOffer(result.error))
  }
  if (result.skipped) {
    return kept('The recipe has no suspend step.')
  }
  deps.shellsEnded?.(record.id)
  return { environment, suspended: true }
}

/** Why the pod must stay up; null only when its Orca listed everything and none of it was busy. */
async function activity(
  deps: PodSessionDeps,
  environment: string,
  idle: boolean
): Promise<string | null> {
  const ask = (method: string, params: unknown = {}): Promise<unknown> =>
    deps.call(environment, method, params, CALL_TIMEOUT_MS)
  const listed = PodListAnswer.parse(await ask('agent.list'))
  if (!Array.isArray(listed.agents) || listed.truncated !== false) {
    return 'The pod did not list all of its agents.'
  }
  // Without the idle time, any open chat holds the pod.
  const holding = idle
    ? (PodAgentsAnswer.parse(listed).agents ?? []).filter((agent) => agent.state !== 'done')
    : listed.agents
  if (holding.length > 0) {
    return `${holding.length} agents active.`
  }
  const busy = idle ? await openShells(ask) : await busyShells(ask)
  if (busy > 0) {
    return `${busy} terminals active.`
  }
  const { workers, nextCursor } = PodWorkersAnswer.parse(await ask('orchestration.workerList'))
  if (!workers || nextCursor) {
    return 'The pod did not list all of its workers.'
  }
  const running = workers.filter((worker) => isActiveWorker(worker.dispatchStatus))
  return running.length > 0 ? `${running.length} workers active.` : null
}

/** An open terminal is use, whatever runs in it. */
async function openShells(ask: (method: string) => Promise<unknown>): Promise<number> {
  return PodTerminalsAnswer.parse(await ask('terminal.list')).terminals.length
}

/** A shell at its prompt holds nothing: every other one, or one the pod cannot prove idle, does. */
async function busyShells(
  ask: (method: string, params?: unknown) => Promise<unknown>
): Promise<number> {
  const runningWorkSinceMs = Date.now()
  const { terminals } = PodTerminalsAnswer.parse(await ask('terminal.list'))
  let busy = 0
  for (const { handle, incarnationId } of terminals) {
    const idle =
      incarnationId &&
      PodInspectionAnswer.parse(
        await ask('terminal.inspectProcess', {
          terminal: handle,
          expectedIncarnationId: incarnationId,
          runningWorkSinceMs
        })
      ).process.runningWork === 'idle'
    busy += idle ? 0 : 1
  }
  return busy
}
