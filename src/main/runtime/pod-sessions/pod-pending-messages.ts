import { readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { listEphemeralVmRuntimes } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import { PodSessionError } from '../../../shared/remote-runtime/pod-sessions'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { writeFileAtomically } from '../../filesystem/atomic-file-publication'
import type { PodSessionDeps } from './pod-session-deps'
import { podRoutes, renameWorkspace } from './pod-session-routes'

const SEND_TIMEOUT_MS = 60_000
const MAX_REFUSED = 50
const MAX_WAITING_PER_CHAT = 20
const MAX_WAITING = 200
const MAX_BYTES = 8 * 1024 * 1024
/** The codes that mean the pod was not reached, so the same message may go later. */
const NOT_REACHED = /^(remote_runtime_|runtime_(?!error$)|relay_)|timeout/

// A message for a sleeping pod's chat. It waits here, across restarts, until the pod is up.
const PendingSchema = lazyZodSchema(() =>
  z.object({
    instanceId: z.string().min(1),
    sessionId: z.string().min(1),
    /** The sender's operation id: the same one again is the same message. */
    id: z.string().min(1),
    method: z.enum(['agentSession.send', 'agent.send']),
    params: z.record(z.string(), z.unknown()),
    orchestrationRequestId: z.string().optional(),
    orchestrationContractVersion: z.number().optional(),
    since: z.number(),
    /** A person wrote it: it wakes the pod itself and never waits for the activator's turn. */
    person: z.boolean(),
    /** The node had no room for the pod. */
    capacity: z.boolean().optional(),
    /** Why the pod would not take it: no longer waiting, kept to show it in the chat. */
    refused: z.string().optional()
  })
)

export type PodPendingMessage = z.infer<typeof PendingSchema>

function path(userDataPath: string): string {
  return join(userDataPath, 'pod-pending-messages.json')
}

export function listPending(userDataPath: string): PodPendingMessage[] {
  try {
    return z.array(PendingSchema).parse(JSON.parse(readFileSync(path(userDataPath), 'utf8')))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return []
    }
    // Kept for whoever has to read it; the daemon starts and queues without it.
    const aside = `${path(userDataPath)}.unreadable-${Date.now()}`
    renameSync(path(userDataPath), aside)
    // Only its name: a parse error quotes the text it failed on, which is someone's message.
    const cause = error instanceof Error ? error.name : typeof error
    console.warn('[pod-sessions] the waiting messages could not be read, kept in', aside, cause)
    return []
  }
}

/** Forgets what waits for a chat or a pod that is gone. */
export function dropPending(
  userDataPath: string,
  gone: (held: PodPendingMessage) => boolean
): void {
  const all = listPending(userDataPath)
  const rest = all.filter((held) => !gone(held))
  if (rest.length < all.length) {
    write(userDataPath, rest)
  }
}

export function dropDestroyedPods(userDataPath: string): void {
  const kept = new Set(
    listEphemeralVmRuntimes(userDataPath)
      .filter((record) => record.status !== 'cleaned')
      .map((record) => record.id)
  )
  dropPending(userDataPath, (held) => !kept.has(held.instanceId))
}

export function listWaiting(userDataPath: string): PodPendingMessage[] {
  return listPending(userDataPath).filter((held) => held.refused === undefined)
}

/** Synchronous, so no other call reads between the read and the write. */
function write(userDataPath: string, entries: readonly PodPendingMessage[]): void {
  writeFileAtomically(path(userDataPath), JSON.stringify(entries), { mode: 0o600 })
}

/** Keeps a message once; returns its place among the chat's waiting ones. */
export function queuePending(userDataPath: string, entry: PodPendingMessage): number {
  const all = listPending(userDataPath)
  if (!all.some((held) => held.id === entry.id)) {
    assertQueueRoom(listWaiting(userDataPath), entry)
    all.push(entry)
    write(userDataPath, all)
    nudgeActivator()
  }
  return (
    all.filter((held) => held.sessionId === entry.sessionId).findIndex((h) => h.id === entry.id) + 1
  )
}

function sizeOf(entries: readonly PodPendingMessage[]): number {
  return Buffer.byteLength(JSON.stringify(entries))
}

function assertQueueRoom(waiting: readonly PodPendingMessage[], entry: PodPendingMessage): void {
  if (waiting.filter((held) => held.sessionId === entry.sessionId).length >= MAX_WAITING_PER_CHAT) {
    throw new PodSessionError(
      'pod_queue_full',
      `This chat already has ${MAX_WAITING_PER_CHAT} messages waiting for its pod. Send it again once they are delivered.`
    )
  }
  if (waiting.length >= MAX_WAITING || sizeOf([...waiting, entry]) > MAX_BYTES) {
    throw new PodSessionError(
      'pod_queue_full',
      'The queue of messages for sleeping pods is full. Send it again once they are delivered.'
    )
  }
}

export function pendingSummary(
  userDataPath: string,
  instanceId: string
): { since: number; count: number; reason: 'slot' | 'capacity' } | undefined {
  const mine = listWaiting(userDataPath).filter((held) => held.instanceId === instanceId)
  return mine.length === 0
    ? undefined
    : {
        since: Math.min(...mine.map((held) => held.since)),
        count: mine.length,
        reason: mine.some((held) => held.capacity) ? 'capacity' : 'slot'
      }
}

export function markCapacity(userDataPath: string, instanceId: string): void {
  const all = listPending(userDataPath)
  write(
    userDataPath,
    all.map((held) => (held.instanceId === instanceId ? { ...held, capacity: true } : held))
  )
}

/** Room opened on the node: a person's pods are tried again now, the rest return to the queue. */
export function retryCapacity(userDataPath: string, wake: (instanceId: string) => void): void {
  const all = listPending(userDataPath)
  if (all.some((held) => held.capacity && held.refused === undefined)) {
    write(
      userDataPath,
      all.map((held) => ({ ...held, capacity: undefined }))
    )
    const people = all.filter((held) => held.capacity && held.person)
    new Set(people.map((held) => held.instanceId)).forEach(wake)
  }
  nudgeActivator()
}

/** Hands an awake pod its waiting messages, in order; what it does not take stays waiting.
 *  True when the pod was handed any. */
export async function deliverPending(
  deps: Pick<PodSessionDeps, 'userDataPath' | 'call'>,
  instanceId: string
): Promise<boolean> {
  let handed = false
  for (const held of listWaiting(deps.userDataPath)) {
    // Read, not cached: the wake that got us here may have just changed it.
    const pod = podRoutes(listEphemeralVmRuntimes(deps.userDataPath)).find(
      (route) => route.instanceId === instanceId
    )
    if (held.instanceId !== instanceId || !pod) {
      continue
    }
    const params = renameWorkspace(held.params, pod.anchorWorktreeId, pod.podWorktreeId)
    const refused = await deps
      .call(
        pod.environment,
        held.method,
        // The fence the sender saw ended with the pod's last run.
        held.method === 'agentSession.send' ? withoutFence(params) : params,
        SEND_TIMEOUT_MS,
        {
          orchestrationRequestId: held.orchestrationRequestId,
          orchestrationContractVersion: held.orchestrationContractVersion
        }
      )
      .then(refusalIn, refusalFrom)
    handed = true
    const rest = listPending(deps.userDataPath).filter((entry) => entry.id !== held.id)
    write(
      deps.userDataPath,
      refused === undefined ? rest : trimRefused([...rest, { ...held, refused }])
    )
  }
  return handed
}

const RefusedAnswer = lazyZodSchema(() =>
  z.looseObject({ ok: z.literal(false) }).or(z.looseObject({ status: z.literal('refused') }))
)

function refusalIn(answer: unknown): string | undefined {
  return RefusedAnswer.safeParse(answer).success ? JSON.stringify(answer).slice(0, 300) : undefined
}

/** The pod answering with an error is a refusal; anything else is thrown, to be tried again. */
function refusalFrom(error: unknown): string {
  if (error instanceof PodSessionError && error.remoteCode && !NOT_REACHED.test(error.remoteCode)) {
    return error.message.slice(0, 300)
  }
  throw error
}

/** The oldest refused go first: a few of them, and never more bytes than the waiting ones. */
function trimRefused(entries: PodPendingMessage[]): PodPendingMessage[] {
  const refused = entries.filter((held) => held.refused !== undefined)
  while (refused.length > MAX_REFUSED || sizeOf(refused) > MAX_BYTES) {
    refused.shift()
  }
  const kept = new Set(refused)
  return entries.filter((held) => held.refused === undefined || kept.has(held))
}

function withoutFence(params: unknown): unknown {
  const parsed = z.looseObject({ envelope: z.looseObject({}) }).safeParse(params)
  return parsed.success
    ? { ...parsed.data, envelope: { ...parsed.data.envelope, expectedRuntimeFence: null } }
    : params
}

/** Tells the activator to look at the queue again; it keeps the order and the limit. */
export function nudgeActivator(): void {
  const base = process.env.ORCA_ACTIVADOR_URL
  if (base) {
    void fetch(new URL('/despertar', base), { method: 'POST' }).catch((error: unknown) =>
      console.warn('[pod-sessions] the activator was not told', error)
    )
  }
}
