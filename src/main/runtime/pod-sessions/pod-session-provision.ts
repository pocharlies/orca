import { getEphemeralVmRecipeResultConnection } from '../../../shared/remote-runtime/ephemeral-vm-recipes/ephemeral-vm-recipes'
import {
  removeEphemeralVmRuntime,
  updateEphemeralVmRuntimeStatus
} from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import type { EphemeralVmRuntimeRecord } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'
import {
  classifyPodRecipeFailure,
  PodSessionError
} from '../../../shared/remote-runtime/pod-sessions'
import type { OrcaVmRecipe } from '../../../shared/workspace-setup/orca-yaml-hook-types'
import {
  cleanupEphemeralVmRuntime,
  provisionEphemeralVmRuntime,
  resumeEphemeralVmRuntime
} from '../../ephemeral-vm/runtime-service'
import type { PodSessionDeps } from './pod-session-deps'
import { assertPodAccount, isDown, podRecord, projectRootOf } from './pod-session-records'
import { podNameFor } from './pod-session-routes'
import { answers, unreachable } from './pod-session-release'
import type { Pod, PodSessionOpenInput } from './pod-session-service'

const CALL_TIMEOUT_MS = 30_000
const REPO_ADD_ATTEMPTS = 6

export async function resumePod(
  deps: PodSessionDeps,
  id: string,
  repoPath: string,
  recipe: OrcaVmRecipe
): Promise<Pod> {
  let stderr = ''
  const resumed = await resumeEphemeralVmRuntime({
    userDataPath: deps.userDataPath,
    repoPath,
    recipe,
    runtimeId: id,
    onStderr: (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-4000)
    }
  })
  if (!resumed.ok) {
    const detail = `${resumed.error}\n${stderr}`
    throw new PodSessionError(classifyPodRecipeFailure(detail), detail.trim())
  }
  updateEphemeralVmRuntimeStatus(deps.userDataPath, id, { podReleased: false })
  return await connect(deps, podNameFor(id), resumed.runtime, true)
}

/** The pod of this id, up: resumed if asleep, reused if it answers, otherwise provisioned. */
export async function ensurePod(
  deps: PodSessionDeps,
  id: string,
  input: PodSessionOpenInput
): Promise<Pod> {
  const { userDataPath } = deps
  const repo = await deps.showRepo(input.repo)
  const recipe = await deps.resolveRecipe(repo.path)
  if (!recipe) {
    throw new PodSessionError('pod_repo_without_recipe', `${repo.path} has no pod recipe.`)
  }
  const name = podNameFor(id)
  const prior = podRecord(userDataPath, id)
  const paired = await deps.environments.has(name)
  assertPodAccount(prior, input.jiraAccount)
  const env = {
    ORCA_PODS_JIRA_ROLE: input.role,
    ORCA_PODS_JIRA_CUENTA: input.jiraAccount,
    ...(input.commit ? { ORCA_REPO_COMMIT: input.commit } : {})
  }
  // Unpaired means destroyed outside this Orca, so there is nothing to resume.
  if (isDown(prior) && paired) {
    return await resumePod(deps, id, repo.path, recipe)
  }
  // A refused suspend leaves the pod up, so it is reused like a running one.
  const up = prior?.status === 'running' || prior?.status === 'suspend_failed'
  if (prior && up && paired && (await answers(deps, name))) {
    return { environment: name, projectRoot: projectRootOf(prior), reused: true }
  }
  const started = await provisionEphemeralVmRuntime({
    userDataPath,
    repoPath: repo.path,
    repoId: repo.id,
    recipe,
    instanceId: id,
    workspaceName: id,
    ...(input.branch ? { branch: input.branch } : {}),
    extraEnv: env
  })
  if (!started.ok) {
    const detail = `${started.start.error}\n${started.start.stderr.slice(-4000)}`
    // Only a pod this Orca never had is destroyed: an existing one may hold somebody's work.
    if (!prior && !paired) {
      await cleanupEphemeralVmRuntime({
        userDataPath,
        repoPath: repo.path,
        recipe,
        runtimeId: id
      })
        .then((cleaned) => cleaned.ok && removeEphemeralVmRuntime(userDataPath, id))
        .catch(() => undefined)
    }
    throw new PodSessionError(classifyPodRecipeFailure(detail), detail.trim())
  }
  return await connect(deps, name, started.runtime, false)
}

async function connect(
  deps: PodSessionDeps,
  name: string,
  runtime: EphemeralVmRuntimeRecord,
  reused: boolean
): Promise<Pod> {
  const connection = runtime.recipeResult
    ? getEphemeralVmRecipeResultConnection(runtime.recipeResult)
    : null
  if (connection?.type !== 'orca-server') {
    throw new PodSessionError('pod_start_failed', 'The pod recipe gave no Orca server pairing.')
  }
  const environmentId = await deps.environments.pair(name, connection.pairingCode)
  updateEphemeralVmRuntimeStatus(deps.userDataPath, runtime.id, {
    runtimeEnvironmentId: environmentId
  })
  // A new server may miss the first call, so only that one is retried.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await deps.call(name, 'repo.add', { path: connection.projectRoot }, CALL_TIMEOUT_MS)
      return { environment: name, projectRoot: connection.projectRoot, reused }
    } catch (error) {
      if (attempt >= REPO_ADD_ATTEMPTS) {
        throw unreachable(name, error)
      }
      await deps.wait(5000)
    }
  }
}
