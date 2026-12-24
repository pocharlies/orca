import { getEphemeralVmRecipeResultConnection } from '../../../shared/remote-runtime/ephemeral-vm-recipes/ephemeral-vm-recipes'
import {
  removeEphemeralVmRuntime,
  updateEphemeralVmRuntimeStatus,
  upsertEphemeralVmRuntime
} from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import type { EphemeralVmRuntimeRecord } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'
import {
  classifyPodRecipeFailure,
  PodSessionError,
  withoutPairingOffer
} from '../../../shared/remote-runtime/pod-sessions'
import type { OrcaVmRecipe } from '../../../shared/workspace-setup/orca-yaml-hook-types'
import {
  provisionEphemeralVmRuntime,
  resumeEphemeralVmRuntime
} from '../../ephemeral-vm/runtime-service'
import { markCapacity } from './pod-pending-messages'
import type { PodSessionDeps } from './pod-session-deps'
import {
  assertPodAccount,
  assertPodRegistryRoom,
  isDown,
  podRecord,
  projectRootOf
} from './pod-session-records'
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
      // Kept longer than shown: an offer cut in two would not be recognised.
      stderr = `${stderr}${chunk}`.slice(-16_000)
    }
  })
  if (!resumed.ok) {
    const detail = `${resumed.error}\n${withoutPairingOffer(stderr).slice(-4000)}`
    throw new PodSessionError(classifyPodRecipeFailure(detail), detail.trim())
  }
  updateEphemeralVmRuntimeStatus(deps.userDataPath, id, { podReleased: false })
  return await connect(deps, podNameFor(id), resumed.runtime, true)
}

/** Resumes the pod if it is down; `preparing` shows it as busy meanwhile. */
export async function resumeIfDown(
  deps: PodSessionDeps,
  id: string,
  preparing: Set<string>
): Promise<void> {
  const record = podRecord(deps.userDataPath, id)
  if (!record || !isDown(record) || !record.repoPath) {
    return
  }
  const recipe = record.recipe ?? (await deps.resolveRecipe(record.repoPath))
  if (!recipe) {
    throw new PodSessionError('pod_repo_without_recipe', `${record.repoPath} has no pod recipe.`)
  }
  preparing.add(id)
  try {
    await resumePod(deps, id, record.repoPath, recipe)
  } catch (error) {
    if (error instanceof PodSessionError && error.code === 'pod_no_capacity') {
      markCapacity(deps.userDataPath, id)
    }
    throw error
  } finally {
    preparing.delete(id)
  }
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
  assertPodRegistryRoom(userDataPath)
  const started = await provisionEphemeralVmRuntime({
    userDataPath,
    repoPath: repo.path,
    repoId: repo.id,
    recipe,
    instanceId: id,
    workspaceName: id,
    ...(input.branch ? { branch: input.branch } : {}),
    extraEnv: env
  }).finally(() => keepPodState(userDataPath, id, prior))
  if (!started.ok) {
    const detail = `${started.start.error}\n${withoutPairingOffer(started.start.stderr).slice(-4000)}`
    // The recipe removes what it made; destroying here could take a pod this Orca never knew of.
    if (!prior && podRecord(userDataPath, id)) {
      removeEphemeralVmRuntime(userDataPath, id)
    }
    throw new PodSessionError(classifyPodRecipeFailure(detail), detail.trim())
  }
  return await connect(deps, name, started.runtime, false)
}

/** Provisioning writes the record anew, or drops it: the pod's chats and workspace stay ours. */
function keepPodState(
  userDataPath: string,
  id: string,
  prior: EphemeralVmRuntimeRecord | undefined
): void {
  if (!prior) {
    return
  }
  if (!podRecord(userDataPath, id)) {
    upsertEphemeralVmRuntime(userDataPath, prior)
    return
  }
  const { podWorkspace, podChatIds, podProviderSessions, agentSessionId } = prior
  updateEphemeralVmRuntimeStatus(userDataPath, id, {
    ...(podWorkspace ? { podWorkspace } : {}),
    ...(podChatIds ? { podChatIds } : {}),
    ...(podProviderSessions ? { podProviderSessions } : {}),
    ...(agentSessionId ? { agentSessionId } : {})
  })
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
