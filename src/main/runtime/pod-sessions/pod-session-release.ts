import {
  PodSessionError,
  type PodSessionReleaseRow
} from '../../../shared/remote-runtime/pod-sessions'
import type { EphemeralVmRuntimeRecord } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'
import { suspendEphemeralVmRuntime } from '../../ephemeral-vm/runtime-service'
import { PodListAnswer, PodWorkersAnswer } from './pod-session-answers'
import { notePodConversations } from './pod-provider-sessions'
import type { PodSessionDeps } from './pod-session-service'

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
    runtimeId: record.id
  })
  if (!result.ok) {
    return kept(result.error)
  }
  return result.skipped ? kept('The recipe has no suspend step.') : { environment, suspended: true }
}

/** Why the pod must stay up; null only when its Orca listed everything and all of it was empty. */
async function activity(deps: PodSessionDeps, environment: string): Promise<string | null> {
  const ask = (method: string): Promise<unknown> =>
    deps.call(environment, method, {}, CALL_TIMEOUT_MS)
  for (const [method, field] of [
    ['agent.list', 'agents'],
    ['terminal.list', 'terminals']
  ]) {
    const answer = PodListAnswer.parse(await ask(method))
    const rows = answer[field]
    if (!Array.isArray(rows) || answer.truncated !== false) {
      return `The pod did not list all of its ${field}.`
    }
    if (rows.length > 0) {
      return `${rows.length} ${field} active.`
    }
  }
  const { workers, nextCursor } = PodWorkersAnswer.parse(await ask('orchestration.workerList'))
  if (!workers || nextCursor) {
    return 'The pod did not list all of its workers.'
  }
  const running = workers.filter((worker) => isActiveWorker(worker.dispatchStatus))
  return running.length > 0 ? `${running.length} workers active.` : null
}
