import type { PodSessionDeps } from './pod-session-deps'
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
  type PodSessionRow
} from '../../../shared/remote-runtime/pod-sessions'
import type { PodSessionOpenParams } from '../../../shared/rpc-contract/pod-sessions/pod-session-params'
import type { OrcaVmRecipe } from '../../../shared/workspace-setup/orca-yaml-hook-types'
import {
  cleanupEphemeralVmRuntime,
  provisionEphemeralVmRuntime,
  resumeEphemeralVmRuntime
} from '../../ephemeral-vm/runtime-service'
import { discardPodChat, handOffPodChat, otherChats } from './pod-chat-handoff'
import { podChatStart, savePodChatStart } from './pod-chat-starts'
import { ensurePodChat } from './pod-session-chats'
import { keepPodChats, placePod, showPodChats } from './pod-session-anchor'
import { notePodConversations } from './pod-provider-sessions'
import { forgetPodRoutes, podNameFor } from './pod-session-routes'
import { assertPodAccount, heldChat, isDown, podRecord, projectRootOf } from './pod-session-records'
import { podRows } from './pod-session-rows'
import { answers, releasePod, unreachable } from './pod-session-release'

export type PodSessionOpenInput = z.infer<typeof PodSessionOpenParams> & {
  /** A chat opened from a workspace stays in it, instead of in one made for the pod. */
  anchorWorktreeId?: string
  /** What the pod checks out, when the chat's workspace is not on the recipe's own branch. */
  branch?: string
  commit?: string
}

export type Pod = { environment: string; projectRoot: string; reused: boolean }

const CALL_TIMEOUT_MS = 30_000
const REPO_ADD_ATTEMPTS = 6

export class PodSessionService {
  /** One at a time per pod, which is one per workspace: two callers never make two of anything. */
  private readonly queues = new Map<string, Promise<unknown>>()
  private readonly preparing = new Set<string>()
  private readonly launches = new Map<string, string>()
  /** The last queued work of each pod that may suspend it. */
  private readonly releases = new Map<string, Promise<unknown>>()

  constructor(readonly deps: PodSessionDeps) {}

  open(input: PodSessionOpenInput): Promise<PodSessionOpenResult> {
    const id = `${input.ticket}-${input.role}`
    return this.queued(id, () => this.openNow(id, input))
  }

  hosts(sessionId: string): Promise<boolean> {
    return this.deps.anchors.hosts(sessionId)
  }

  /** A chat already answered as created: brings its pod up and hands the chat to it. */
  startChat(sessionId: string): Promise<void> {
    const start = podChatStart(this.deps.userDataPath, sessionId)
    if (!start) {
      return Promise.resolve()
    }
    const id = start.instanceId
    return this.queued(id, async () => {
      this.preparing.add(id)
      try {
        await handOffPodChat(this.deps, sessionId, (input) => this.openNow(id, input))
      } finally {
        this.preparing.delete(id)
      }
    }).catch((error: unknown) => console.warn('[pod-sessions] chat start failed', id, error))
  }

  /** A chat closed while preparing: whatever its pod got to be is destroyed. */
  dropChat(sessionId: string): void {
    const start = podChatStart(this.deps.userDataPath, sessionId)
    if (start) {
      savePodChatStart(this.deps.userDataPath, sessionId, { ...start, cancelled: true })
      void this.queued(start.instanceId, () => discardPodChat(this.deps, sessionId)).catch(
        (error: unknown) => console.warn('[pod-sessions] pod not destroyed', error)
      )
    }
  }

  /** Suspends each of the ticket's pods that proves it has nothing active. */
  async release(ticket: string): Promise<PodSessionReleaseRow[]> {
    const ids = listEphemeralVmRuntimes(this.deps.userDataPath)
      .map((record) => record.id)
      .filter((id) => POD_SESSION_INSTANCE_ID.exec(id)?.[1] === ticket)
    return (await Promise.all(ids.map((id) => this.releasing(id, () => this.retire(id))))).filter(
      (row) => row !== null
    )
  }

  /** The ticket's work is over: its pod is suspended, asleep or not, and its tabs come down. */
  private async retire(id: string): Promise<PodSessionReleaseRow | null> {
    const row = await releasePod(this.deps, this.record(id), podNameFor(id))
    const record = this.record(id)
    if (record && (row ? row.suspended : isDown(record))) {
      updateEphemeralVmRuntimeStatus(this.deps.userDataPath, id, { podReleased: true })
      const anchor = record.podWorkspace?.anchorWorktreeId
      for (const sessionId of anchor ? (record.podChatIds ?? []) : []) {
        await this.deps.anchors.hideChat(anchor!, sessionId)
      }
    }
    return row
  }

  /** Queues work that may suspend the pod, so whoever arrives meanwhile waits for it. */
  private releasing<T>(id: string, work: () => Promise<T>): Promise<T> {
    const done = this.queued(id, work)
    this.releases.set(id, done)
    const forget = (): void => {
      if (this.releases.get(id) === done) {
        this.releases.delete(id)
      }
    }
    void done.then(forget, forget)
    return done
  }

  private queued<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(work)
    this.queues.set(id, next)
    return next.finally(() => {
      forgetPodRoutes()
      if (this.queues.get(id) === next) {
        this.queues.delete(id)
      }
    })
  }

  private async openNow(id: string, input: PodSessionOpenInput): Promise<PodSessionOpenResult> {
    this.preparing.add(id)
    try {
      // Read before the pod is made again, which writes its record anew.
      const before = this.record(id)
      const known = before?.agentSessionId
      const held = heldChat(before)
      const pod = await this.ensurePod(id, input)
      const session = input.noChat
        ? null
        : await ensurePodChat(this.deps, pod, input, known, this.launches)
      const chat = session?.id ?? held
      if (chat) {
        updateEphemeralVmRuntimeStatus(this.deps.userDataPath, id, { agentSessionId: chat })
      }
      const lineageError = await placePod(this.deps, id, pod, input, chat)
      return {
        environment: pod.environment,
        projectRoot: pod.projectRoot,
        orcaSessionId: session?.id ?? null,
        state: session ? 'live' : 'idle',
        podReused: pod.reused,
        sessionReused: session?.reused ?? false,
        ...(lineageError ? { lineageError } : {})
      }
    } finally {
      this.preparing.delete(id)
    }
  }

  /** Puts every ticket pod's chats back as tabs. */
  showChats(): Promise<void> {
    return showPodChats(this.deps)
  }

  list(ticket?: string): Promise<PodSessionRow[]> {
    return podRows(this.deps, this.preparing, ticket)
  }

  private record(id: string): EphemeralVmRuntimeRecord | undefined {
    return podRecord(this.deps.userDataPath, id)
  }

  /** Resumes a suspended pod before it is used; one being suspended is waited for first. */
  wake(id: string): Promise<void> {
    const record = this.record(id)
    return this.releases.has(id) || (record && isDown(record))
      ? this.queued(id, () => this.wakeNow(id))
      : Promise.resolve()
  }

  private async wakeNow(id: string): Promise<void> {
    const record = this.record(id)
    if (!record || !isDown(record) || !record.repoPath) {
      return
    }
    const recipe = record.recipe ?? (await this.deps.resolveRecipe(record.repoPath))
    if (!recipe) {
      throw new PodSessionError('pod_repo_without_recipe', `${record.repoPath} has no pod recipe.`)
    }
    this.preparing.add(id)
    try {
      await this.resume(id, record.repoPath, recipe)
    } finally {
      this.preparing.delete(id)
    }
  }

  /** A chat opened again from history: its tab is shown at once and the pod brought up behind
   *  it; calls to the chat queue after this and find it ready. */
  async reopen(id: string, sessionId: string): Promise<void> {
    updateEphemeralVmRuntimeStatus(this.deps.userDataPath, id, { podReleased: false })
    await keepPodChats(this.deps, id, [sessionId])
    void this.queued(id, async () => {
      await this.wakeNow(id)
      await this.deps.call(podNameFor(id), 'agentSession.reveal', { sessionId }, CALL_TIMEOUT_MS)
    }).catch((error: unknown) => console.warn('[pod-sessions] chat not reopened', id, error))
  }

  /** A person closed a shell: release the pod if no chat holds it. */
  shellClosed(id: string): Promise<void> {
    return this.releasing(id, async () => {
      if (!otherChats(this.deps, '', id).any) {
        await releasePod(this.deps, this.record(id), podNameFor(id))
      }
    })
  }

  /** A chat closed from a client: forget it, then release the pod if nothing else runs there. */
  closed(id: string, sessionId: string): Promise<void> {
    return this.releasing(id, async () => {
      // Its history row is read while the chat is still counted as the pod's.
      await notePodConversations(this.deps, id, podNameFor(id))
      const chats = this.record(id)?.podChatIds?.filter((chat) => chat !== sessionId) ?? []
      updateEphemeralVmRuntimeStatus(this.deps.userDataPath, id, { podChatIds: chats })
      const anchor = this.record(id)?.podWorkspace?.anchorWorktreeId
      if (anchor) {
        await this.deps.anchors.hideChat(anchor, sessionId)
      }
      // A chat left open keeps its pod, though its agent is idle.
      if (!otherChats(this.deps, sessionId, id).any) {
        await releasePod(this.deps, this.record(id), podNameFor(id))
      }
    })
  }

  private async resume(id: string, repoPath: string, recipe: OrcaVmRecipe): Promise<Pod> {
    let stderr = ''
    const resumed = await resumeEphemeralVmRuntime({
      userDataPath: this.deps.userDataPath,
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
    updateEphemeralVmRuntimeStatus(this.deps.userDataPath, id, { podReleased: false })
    return await this.connect(podNameFor(id), resumed.runtime, true)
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
    assertPodAccount(prior, input.jiraAccount)
    const env = {
      ORCA_PODS_JIRA_ROLE: input.role,
      ORCA_PODS_JIRA_CUENTA: input.jiraAccount,
      ...(input.commit ? { ORCA_REPO_COMMIT: input.commit } : {})
    }
    // Unpaired means destroyed outside this Orca, so there is nothing to resume.
    if (isDown(prior) && paired) {
      return await this.resume(id, repo.path, recipe)
    }
    // A refused suspend leaves the pod up, so it is reused like a running one.
    const up = prior?.status === 'running' || prior?.status === 'suspend_failed'
    if (prior && up && paired && (await answers(this.deps, name))) {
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
}
