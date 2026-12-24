import type { PodSessionDeps } from './pod-session-deps'
import type { z } from 'zod'
import {
  listEphemeralVmRuntimes,
  updateEphemeralVmRuntimeStatus
} from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import type { EphemeralVmRuntimeRecord } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'
import {
  POD_SESSION_INSTANCE_ID,
  PodSessionError,
  type PodSessionOpenResult,
  type PodSessionReleaseRow,
  type PodSessionRow,
  type PodSessionState
} from '../../../shared/remote-runtime/pod-sessions'
import type { PodSessionOpenParams } from '../../../shared/rpc-contract/pod-sessions/pod-session-params'
import { podSleepAfterMs } from './pod-sleep-setting'
import { deliverPending } from './pod-pending-messages'
import { discardPodChat, handOffPodChat, otherChats } from './pod-chat-handoff'
import { podChatStart, savePodChatStart } from './pod-chat-starts'
import { ensurePodChat } from './pod-session-chats'
import { assertPodBranch, keepPodChats, placePod, showPodChats } from './pod-session-anchor'
import { notePodConversations } from './pod-provider-sessions'
import { ensurePod, resumeIfDown } from './pod-session-provision'
import { forgetPodRoutes, podNameFor } from './pod-session-routes'
import { heldChat, isDown, podRecord } from './pod-session-records'
import { podRows } from './pod-session-rows'
import { answers, releasePod } from './pod-session-release'
import type { PodSleepOutcome } from './pod-sleeper'

export type PodSessionOpenInput = z.infer<typeof PodSessionOpenParams> & {
  /** A chat opened from a workspace stays in it, instead of in one made for the pod. */
  anchorWorktreeId?: string
  /** What the pod checks out, when the chat's workspace is not on the recipe's own branch. */
  branch?: string
  commit?: string
  /** Born from a person's chat: its pod carries no role variables. No client can send this. */
  personSession?: boolean
}

export type Pod = { environment: string; projectRoot: string; reused: boolean }

const CALL_TIMEOUT_MS = 30_000

export class PodSessionService {
  /** One at a time per pod, which is one per workspace: two callers never make two of anything. */
  private readonly queues = new Map<string, Promise<unknown>>()
  private readonly preparing = new Set<string>()
  private readonly launches = new Map<string, string>()
  /** The last queued work of each pod that may suspend it. */
  private readonly releases = new Map<string, Promise<unknown>>()
  /** Pods the activator's queue woke. */
  private readonly byQueue = new Set<string>()

  constructor(readonly deps: PodSessionDeps) {}

  /** The one place a use of the pod is noted: its idle time starts over. */
  used(id: string): void {
    this.deps.used?.(id)
  }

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

  /** A chat closed while preparing: it is discarded, and a pod left with no chat is suspended. */
  dropChat(sessionId: string): void {
    const start = podChatStart(this.deps.userDataPath, sessionId)
    if (start) {
      savePodChatStart(this.deps.userDataPath, sessionId, { ...start, cancelled: true })
      void this.queued(start.instanceId, () => discardPodChat(this.deps, sessionId)).catch(
        (error: unknown) => console.warn('[pod-sessions] chat not discarded', error)
      )
    }
  }

  /** Suspends each of the ticket's pods that proves it has nothing active. */
  async release(ticket: string): Promise<PodSessionReleaseRow[]> {
    const ids = listEphemeralVmRuntimes(this.deps.userDataPath)
      .map((record) => record.id)
      // `WS-<n>` is a workspace's pod: the pattern would take it for a ticket.
      .filter((id) => !id.startsWith('WS-') && POD_SESSION_INSTANCE_ID.exec(id)?.[1] === ticket)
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
      // Refused before the pod is woken for nothing.
      assertPodBranch(before, input)
      const pod = await ensurePod(this.deps, id, input)
      // What waited for the pod goes before this open's own prompt.
      this.byQueue.delete(id)
      await deliverPending(this.deps, id)
      const session = input.noChat
        ? null
        : await ensurePodChat(this.deps, pod, input, known, this.launches)
      const chat = session?.id ?? held
      const lineageError = await placePod(this.deps, id, pod, input, chat)
      // The pod names its chats, and whoever asked will write to this one.
      if (session && !this.record(id)?.podChatIds?.includes(session.id)) {
        throw new PodSessionError('pod_unreachable', 'The pod named a chat that is not its own.')
      }
      if (chat) {
        updateEphemeralVmRuntimeStatus(this.deps.userDataPath, id, { agentSessionId: chat })
      }
      this.used(id)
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
    return podRows(this.deps, this.preparing, this.byQueue, ticket)
  }

  private record(id: string): EphemeralVmRuntimeRecord | undefined {
    return podRecord(this.deps.userDataPath, id)
  }

  asleep(id: string): boolean {
    return this.releases.has(id) || isDown(this.record(id))
  }

  /** Whether what waits for this pod's chat must wait for the activator. */
  holds(id: string, person: boolean): boolean {
    return !person && this.asleep(id) && podSleepAfterMs() > 0
  }

  /** A message the pod did not answer. A silent pod is taken as down, so the message waits like a
   *  sleeping pod's; its resume reuses a pod that turns out to be alive. */
  async lost(id: string): Promise<boolean> {
    if (this.asleep(id)) {
      return true
    }
    const status = this.record(id)?.status
    const up = status === 'running' || status === 'suspend_failed'
    if (!up || (await answers(this.deps, podNameFor(id)))) {
      return false
    }
    updateEphemeralVmRuntimeStatus(this.deps.userDataPath, id, { status: 'suspended' })
    forgetPodRoutes()
    return true
  }

  /** The one door to a sleeping pod: `false` when the caller waits for the activator. */
  async wake(id: string, person: boolean): Promise<boolean> {
    if (this.holds(id, person)) {
      return false
    }
    if (this.asleep(id)) {
      await this.flush(id)
    }
    return true
  }

  /** Wakes the pod if it sleeps and hands it whatever waited for it. */
  flush(id: string): Promise<void> {
    this.byQueue.delete(id)
    return this.queued(id, () => this.wakeNow(id))
  }

  /** Nothing happened in the pod for the idle time: it sleeps unless its Orca says it is busy. */
  sleepIdle(id: string): Promise<PodSleepOutcome> {
    return this.releasing(id, async () => {
      let why: PodSleepOutcome = 'kept'
      const record = this.record(id)
      const row = await releasePod(this.deps, record, podNameFor(id), true, (kept) => {
        why = kept
      })
      if (row && !row.suspended) {
        console.log(`[pod-sessions] pod stays awake ${id}: ${row.reason}`)
      }
      return (row?.suspended ?? isDown(this.record(id))) ? 'slept' : why
    })
  }

  /** The activator's order: answers at once with the pod already counted as busy. */
  wakeFromQueue(environment: string): { accepted: boolean; state: PodSessionState } {
    const id = listEphemeralVmRuntimes(this.deps.userDataPath).find(
      (record) => record.podWorkspace && podNameFor(record.id) === environment
    )?.id
    if (!id) {
      return { accepted: false, state: 'unknown' }
    }
    const asleep = this.asleep(id)
    if (asleep) {
      this.byQueue.add(id)
      this.preparing.add(id)
    }
    void this.queued(id, () => this.wakeNow(id))
      .catch((error: unknown) => console.warn('[pod-sessions] pod not woken', id, error))
      .finally(() => this.preparing.delete(id))
    return { accepted: true, state: asleep ? 'preparing' : 'idle' }
  }

  /** Resumes the pod if it is down and hands it whatever waited for it. */
  private async wakeNow(id: string): Promise<void> {
    try {
      await resumeIfDown(this.deps, id, this.preparing)
      await deliverPending(this.deps, id)
        .then((delivered) => delivered && this.used(id))
        .catch((error: unknown) => console.warn('[pod-sessions] message still waiting', id, error))
    } finally {
      this.byQueue.delete(id)
    }
  }

  /** A chat opened again from history: its tab is shown at once and the pod brought up behind
   *  it; calls to the chat queue after this and find it ready. */
  async reopen(id: string, sessionId: string): Promise<void> {
    updateEphemeralVmRuntimeStatus(this.deps.userDataPath, id, { podReleased: false })
    await keepPodChats(this.deps, id, [sessionId])
    void this.queued(id, async () => {
      await this.wakeNow(id)
      this.used(id)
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
}
