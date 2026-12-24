import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { writeFileAtomically } from '../../filesystem/atomic-file-publication'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'

// A chat answered as created before its pod exists. It leaves this file once the pod holds it.
const PodChatStartSchema = lazyZodSchema(() =>
  z.object({
    sessionId: z.string().min(1),
    instanceId: z.string().min(1),
    role: z.string().min(1),
    repoId: z.string().min(1),
    worktreeId: z.string().min(1),
    /** The client's create fingerprint: the same envelope again is the same chat. */
    fingerprint: z.string(),
    options: z.record(z.string(), z.string()).optional(),
    optionsMode: z.literal('replace-model-selection').optional(),
    firstMessage: z.record(z.string(), z.unknown()).optional(),
    createdAt: z.number(),
    /** It joined a pod that already held the workspace: never destroyed for this chat. */
    existingPod: z.boolean().optional(),
    /** What was asked of the pod, replayed as is: the same envelope never makes a second chat. */
    podCreate: z.record(z.string(), z.unknown()).optional(),
    error: z.string().optional(),
    /** Closed while preparing: the chat is discarded and then the entry. */
    cancelled: z.boolean().optional(),
    /** Each send as the client spelled it, delivered once and in order. */
    queued: z.array(
      // Loose: the pod checks the send's fingerprint against every field the client sent.
      z.looseObject({
        envelope: z.looseObject({ clientOperationId: z.string() }),
        body: z.looseObject({ blocks: z.array(z.looseObject({ type: z.string() })) })
      })
    )
  })
)

export type PodChatStart = z.infer<typeof PodChatStartSchema>

const listeners = new Set<(sessionId: string) => void>()

export function onPodChatStartChanged(listener: (sessionId: string) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// Read on every chat call; this module is the file's only writer.
let cached: { path: string; starts: PodChatStart[] } | null = null

export function listPodChatStarts(userDataPath: string): PodChatStart[] {
  const path = join(userDataPath, 'pod-chat-starts.json')
  if (cached?.path !== path) {
    let text = '[]'
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error
      }
    }
    cached = { path, starts: z.array(PodChatStartSchema).parse(JSON.parse(text)) }
  }
  return cached.starts
}

export function podChatStart(userDataPath: string, sessionId: string): PodChatStart | undefined {
  return listPodChatStarts(userDataPath).find((start) => start.sessionId === sessionId)
}

/** `null` drops the entry. Synchronous, so no other call reads between the read and the write. */
export function savePodChatStart(
  userDataPath: string,
  sessionId: string,
  next: PodChatStart | null
): void {
  const rest = listPodChatStarts(userDataPath).filter((start) => start.sessionId !== sessionId)
  const starts = next ? [...rest, next] : rest
  const path = join(userDataPath, 'pod-chat-starts.json')
  writeFileAtomically(path, JSON.stringify(starts), { mode: 0o600 })
  cached = { path, starts }
  for (const listener of listeners) {
    listener(sessionId)
  }
}
