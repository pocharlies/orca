import type { z } from 'zod'
import { getEphemeralVmRecipeResultConnection } from '../../../shared/remote-runtime/ephemeral-vm-recipes/ephemeral-vm-recipes'
import {
  listEphemeralVmRuntimes,
  removeEphemeralVmRuntime,
  updateEphemeralVmRuntimeStatus
} from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import type { EphemeralVmRuntimeRecord } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'
import {
  classifyPodRecipeFailure,
  POD_SESSION_INSTANCE_ID,
  PodSessionError,
  type PodSessionOpenResult,
  type PodSessionReleaseRow,
  type PodSessionRow,
  type PodSessionState,
  type PodSessionWorker
} from '../../../shared/remote-runtime/pod-sessions'
import type { PodSessionOpenParams } from '../../../shared/rpc-contract/pod-sessions/pod-session-params'
import type { OrcaVmRecipe } from '../../../shared/workspace-setup/orca-yaml-hook-types'
import {
  cleanupEphemeralVmRuntime,
  provisionEphemeralVmRuntime,
  resumeEphemeralVmRuntime
} from '../../ephemeral-vm/runtime-service'
import { ensurePodChat, runningPodContents } from './pod-session-chats'
import { POD_RECIPE_ID } from './pod-session-recipe'
import { releasePod, unreachable } from './pod-session-release'

export type PodSessionOpenInput = z.infer<typeof PodSessionOpenParams>

export type PodSessionDeps = {
  userDataPath: string
  showRepo(selector: string): Promise<{ id: string; path: string }>
  resolveRecipe(projectPath: string): Promise<OrcaVmRecipe | null>
  /** This Orca's pairings, keyed by the pod name. */
  environments: {
    has(name: string): Promise<boolean>
    pair(name: string, pairingCode: string): Promise<string>
  }
  /** Calls the Orca that runs in a pod; rejects when it does not answer. */
  call(environment: string, method: string, params: unknown, timeoutMs: number): Promise<unknown>
  /** Workers this Orca dispatched to the pod. */
  workersOn(environment: string): Promise<PodSessionWorker[]>
  wait(ms: number): Promise<void>
}

export type Pod = { environment: string; projectRoot: string; reused: boolean }

const CALL_TIMEOUT_MS = 30_000
const REPO_ADD_ATTEMPTS = 6

/** The name the recipe gives the pod (`sanitize` in orca-pods' k8s-lib.sh). */
function podNameFor(instanceId: string): string {
  return `orca-${POD_RECIPE_ID}-${instanceId}`
    .toLowerCase()
    .replaceAll('_', '-')
    .replaceAll(/[^a-z0-9-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 58)
}

export class PodSessionService {
  /** One open at a time per ticket and role, so two callers never make two pods or two chats. */
  private readonly queues = new Map<string, Promise<unknown>>()
  private readonly preparing = new Set<string>()

  constructor(private readonly deps: PodSessionDeps) {}

  open(input: PodSessionOpenInput): Promise<PodSessionOpenResult> {
    const id = `${input.ticket}-${input.role}`
    return this.queued(id, () => this.openNow(id, input))
  }

  /** Suspends each of the ticket's pods that proves it has nothing active. */
  async release(ticket: string): Promise<PodSessionReleaseRow[]> {
    const ids = listEphemeralVmRuntimes(this.deps.userDataPath)
      .map((record) => record.id)
      .filter((id) => POD_SESSION_INSTANCE_ID.exec(id)?.[1] === ticket)
    return (
      await Promise.all(
        ids.map((id) =>
          this.queued(id, () => releasePod(this.deps, this.record(id), podNameFor(id)))
        )
      )
    ).filter((row) => row !== null)
  }

  private queued<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(work)
    this.queues.set(id, next)
    return next.finally(() => {
      if (this.queues.get(id) === next) {
        this.queues.delete(id)
      }
    })
  }

  private async openNow(id: string, input: PodSessionOpenInput): Promise<PodSessionOpenResult> {
    this.preparing.add(id)
    try {
      // Read before the pod is made again, which writes its record anew.
      const known = this.record(id)?.agentSessionId
      const pod = await this.ensurePod(id, input)
      const session = input.noChat ? null : await ensurePodChat(this.deps, pod, input, known)
      const chat = session?.id ?? known
      if (chat) {
        updateEphemeralVmRuntimeStatus(this.deps.userDataPath, id, { agentSessionId: chat })
      }
      return {
        environment: pod.environment,
        projectRoot: pod.projectRoot,
        orcaSessionId: session?.id ?? null,
        state: session ? 'live' : 'idle',
        podReused: pod.reused,
        sessionReused: session?.reused ?? false,
        ...(input.parentWorktree
          ? { lineageError: 'Placing a pod under a parent workspace is not available yet.' }
          : {})
      }
    } finally {
      this.preparing.delete(id)
    }
  }

  private async ensurePod(id: string, input: PodSessionOpenInput): Promise<Pod> {
    const { userDataPath } = this.deps
    const repo = await this.deps.showRepo(input.repo)
    const recipe = await this.deps.resolveRecipe(repo.path)
    if (!recipe) {
      throw new PodSessionError('pod_repo_without_recipe', `${repo.path} has no pod recipe.`)
    }
    const name = podNameFor(id)
    const prior = this.record(id)
    const paired = await this.deps.environments.has(name)
    const env = {
      ORCA_PODS_JIRA_ROLE: input.role,
      ORCA_PODS_JIRA_CUENTA: input.jiraAccount
    }
    // Unpaired means destroyed outside this Orca, so there is nothing to resume.
    if (isDown(prior) && paired) {
      let stderr = ''
      const resumed = await resumeEphemeralVmRuntime({
        userDataPath,
        repoPath: repo.path,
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
      return await this.connect(name, resumed.runtime, true)
    }
    // A refused suspend leaves the pod up, so it is reused like a running one.
    const up = prior?.status === 'running' || prior?.status === 'suspend_failed'
    if (prior && up && paired && (await this.answers(name))) {
      return { environment: name, projectRoot: projectRootOf(prior), reused: true }
    }
    const started = await provisionEphemeralVmRuntime({
      userDataPath,
      repoPath: repo.path,
      repoId: repo.id,
      recipe,
      instanceId: id,
      workspaceName: id,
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
    return await this.connect(name, started.runtime, false)
  }

  private async connect(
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
    const environmentId = await this.deps.environments.pair(name, connection.pairingCode)
    updateEphemeralVmRuntimeStatus(this.deps.userDataPath, runtime.id, {
      runtimeEnvironmentId: environmentId
    })
    // A new server may miss the first call, so only that one is retried.
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.deps.call(name, 'repo.add', { path: connection.projectRoot }, CALL_TIMEOUT_MS)
        return { environment: name, projectRoot: connection.projectRoot, reused }
      } catch (error) {
        if (attempt >= REPO_ADD_ATTEMPTS) {
          throw unreachable(name, error)
        }
        await this.deps.wait(5000)
      }
    }
  }

  private async answers(environment: string): Promise<boolean> {
    return await this.deps
      .call(environment, 'status.get', undefined, CALL_TIMEOUT_MS)
      .then(() => true)
      .catch(() => false)
  }

  /** Never wakes a pod: a suspended one is reported from this Orca's record alone. */
  async list(ticket?: string): Promise<PodSessionRow[]> {
    const records = listEphemeralVmRuntimes(this.deps.userDataPath)
    const ids = new Set([...records.map((record) => record.id), ...this.preparing])
    const rows: Promise<PodSessionRow | null>[] = []
    for (const id of ids) {
      const match = POD_SESSION_INSTANCE_ID.exec(id)
      if (match && (!ticket || match[1] === ticket)) {
        rows.push(this.row(id, match[1], match[2]))
      }
    }
    return (await Promise.all(rows)).filter((row) => row !== null)
  }

  private async row(id: string, ticket: string, role: string): Promise<PodSessionRow | null> {
    const record = this.record(id)
    if (record?.status === 'cleaned' && !this.preparing.has(id)) {
      return null
    }
    const environment = podNameFor(id)
    if (!this.preparing.has(id) && record?.status !== 'provisioning') {
      if (!(await this.deps.environments.has(environment))) {
        return null
      }
    }
    let state: PodSessionState = 'unknown'
    let contents: Pick<PodSessionRow, 'chats' | 'workers'> | null = null
    const recorded = record?.agentSessionId
    if (this.preparing.has(id) || record?.status === 'provisioning') {
      state = 'preparing'
    } else if (isDown(record)) {
      state = 'suspended'
      contents = {
        chats: recorded ? [{ orcaSessionId: recorded, state: 'suspended' }] : [],
        workers: await this.deps.workersOn(environment)
      }
    } else if (record?.status === 'running' || record?.status === 'suspend_failed') {
      const { open, chats, workers } = await runningPodContents(this.deps, environment, recorded)
      contents = { chats, workers }
      if (open !== null) {
        state = open > 0 ? 'live' : 'idle'
      }
    }
    const chats = contents?.chats ?? []
    const main = chats.find((chat) => chat.orcaSessionId === recorded) ?? chats[0]
    return {
      ticket,
      role,
      environment: record?.recipeResult ? environment : null,
      projectRoot: record?.recipeResult ? projectRootOf(record) : null,
      orcaSessionId: main?.orcaSessionId ?? null,
      state,
      chats,
      workers: contents?.workers ?? (await this.deps.workersOn(environment))
    }
  }

  private record(id: string): EphemeralVmRuntimeRecord | undefined {
    return listEphemeralVmRuntimes(this.deps.userDataPath).find((record) => record.id === id)
  }
}

/** A failed resume leaves the pod down: it is resumed again, never created over its saved disk. */
function isDown(record: EphemeralVmRuntimeRecord | undefined): boolean {
  return record?.status === 'suspended' || record?.status === 'resume_failed'
}

function projectRootOf(record: EphemeralVmRuntimeRecord): string {
  return record.recipeResult
    ? getEphemeralVmRecipeResultConnection(record.recipeResult).projectRoot
    : ''
}
