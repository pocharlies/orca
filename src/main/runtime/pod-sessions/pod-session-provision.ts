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

/** What a person reads when a recipe fails; the recipe's own output goes to the log. */
const RECIPE_FAILED: Partial<Record<PodSessionError['code'], string>> = {
  pod_size_over_max:
    'El proyecto pide para su pod más de lo que admite esta instalación: avisa a quien administra Orca.',
  pod_no_capacity:
    'No hay sitio para otro pod ahora mismo: cierra otro espacio o espera a que se duerma.',
  pod_prerequisite_missing:
    'A esta instalación le falta algo que el pod necesita: avisa a quien administra Orca.',
  pod_role_without_jira_account:
    'Este rol no tiene cuenta de Jira para su pod: avisa a quien administra Orca.'
}

function recipeError(pod: string, error: string, stderr: string): PodSessionError {
  const output = withoutPairingOffer(stderr)
  const code = classifyPodRecipeFailure(`${error}\n${output.slice(-4000)}`)
  console.warn(`[pod-sessions] recipe failed pod=${pod}`, withoutPairingOffer(error), output)
  // The recipe would not wake from a copy that may be stale; nothing was touched.
  const stale = /puede haber trabajo que solo est\u00e1 en su volumen/.test(output)
  return new PodSessionError(
    code,
    (stale
      ? 'El disco de este espacio está en un equipo que no responde y su copia no está al día: no se ha tocado nada. Avisa a quien administra Orca.'
      : RECIPE_FAILED[code]) ??
      'Algo falló al preparar el pod. Si se repite, avisa a quien administra Orca: el detalle está en el log del servidor.'
  )
}

async function resumePod(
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
    throw recipeError(podNameFor(id), resumed.error, stderr)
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
  // A record with no result and no workspace is a create this Orca was cut out of: it is taken up
  // again, and the recipe removes what that create made if it fails this time.
  const cut = prior !== undefined && !prior.recipeResult && !prior.podWorkspace
  // A pod already known keeps how it was born; only a new one takes it from who is asking.
  const person = prior?.podWorkspace ? prior.podWorkspace.personSession : input.personSession
  const env = {
    ...(cut ? { ORCA_PODS_RETOMA: '1' } : {}),
    ORCA_PODS_JIRA_ROLE: input.role,
    ORCA_PODS_JIRA_CUENTA: input.jiraAccount,
    // Always set, so nothing inherited from this server's environment decides it.
    ORCA_PODS_SESION_PERSONA: person ? '1' : '',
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
    // The recipe removes what it made; destroying here could take a pod this Orca never knew of.
    if ((!prior || cut) && podRecord(userDataPath, id)) {
      removeEphemeralVmRuntime(userDataPath, id)
    }
    throw recipeError(name, started.start.error, started.start.stderr)
  }
  return await connect(deps, name, started.runtime, false)
}

/** A failed start may drop the record: the pod's chats and workspace stay ours. */
function keepPodState(
  userDataPath: string,
  id: string,
  prior: EphemeralVmRuntimeRecord | undefined
): void {
  if (prior && !podRecord(userDataPath, id)) {
    upsertEphemeralVmRuntime(userDataPath, prior)
  }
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
