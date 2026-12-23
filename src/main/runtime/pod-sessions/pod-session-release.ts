import {
  PodSessionError,
  type PodSessionReleaseRow
} from '../../../shared/remote-runtime/pod-sessions'
import type { EphemeralVmRuntimeRecord } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'
import { suspendEphemeralVmRuntime } from '../../ephemeral-vm/runtime-service'
import type { PodSessionDeps } from './pod-session-service'

const CALL_TIMEOUT_MS = 30_000

export function unreachable(environment: string, error: unknown): PodSessionError {
  return new PodSessionError(
    'pod_unreachable',
    `The Orca in ${environment} did not answer: ${error instanceof Error ? error.message : String(error)}`
  )
}

/** Suspends one pod if its Orca proves it idle; null when the pod is not up. */
export async function releasePod(
  deps: PodSessionDeps,
  record: EphemeralVmRuntimeRecord | undefined,
  environment: string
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
  const active = await activity(deps, environment).catch(
    (error: unknown) => unreachable(environment, error).message
  )
  if (active) {
    return kept(active)
  }
  const { repoPath } = record
  const recipe = record.recipe ?? (repoPath ? await deps.resolveRecipe(repoPath) : null)
  if (!repoPath || !recipe) {
    return kept('The pod has no recipe to suspend it with.')
  }
  const result = await suspendEphemeralVmRuntime({
    userDataPath: deps.userDataPath,
    repoPath,
    recipe,
    runtimeId: record.id
  })
  if (!result.ok) {
    return kept(result.error)
  }
  return result.skipped ? kept('The recipe has no suspend step.') : { environment, suspended: true }
}

/** Why the pod must stay up; null only when its Orca listed everything and all of it was empty. */
async function activity(deps: PodSessionDeps, environment: string): Promise<string | null> {
  const ask = async (method: string): Promise<Record<string, unknown>> =>
    (await deps.call(environment, method, {}, CALL_TIMEOUT_MS)) as Record<string, unknown>
  for (const [method, field] of [
    ['agent.list', 'agents'],
    ['terminal.list', 'terminals']
  ]) {
    const answer = await ask(method)
    const rows = answer[field]
    if (!Array.isArray(rows) || answer.truncated !== false) {
      return `The pod did not list all of its ${field}.`
    }
    if (rows.length > 0) {
      return `${rows.length} ${field} active.`
    }
  }
  const { workers, nextCursor } = await ask('orchestration.workerList')
  if (!Array.isArray(workers) || nextCursor) {
    return 'The pod did not list all of its workers.'
  }
  const running = (workers as { dispatchStatus?: string }[]).filter(
    (worker) => worker.dispatchStatus === 'pending' || worker.dispatchStatus === 'dispatched'
  )
  return running.length > 0 ? `${running.length} workers active.` : null
}
