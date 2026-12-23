import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import { listEphemeralVmRuntimes } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { AiVaultSession } from '../../../shared/ai-vault/contracts/ai-vault-types'
import { splitWorktreeIdForFilesystem } from '../../../shared/worktree/id'
import { writeFileAtomically } from '../../filesystem/atomic-file-publication'

// The history rows of pod chats, kept here: a sleeping or closed one is listed by nobody else.
const EntrySchema = lazyZodSchema(() =>
  z.object({
    instanceId: z.string().min(1),
    sessionId: z.string().min(1),
    anchorWorktreeId: z.string().min(1),
    row: z.looseObject({
      id: z.string(),
      agent: z.string(),
      sessionId: z.string(),
      title: z.string(),
      updatedAt: z.string().nullable()
    })
  })
)

export type PodChatHistoryEntry = z.infer<typeof EntrySchema>

const PodRows = lazyZodSchema(() =>
  z.object({
    sessions: z.array(
      z.looseObject({
        structuredSession: z.object({ sessionId: z.string() }).optional()
      })
    )
  })
)

function path(userDataPath: string): string {
  return join(userDataPath, 'pod-chat-history.json')
}

function readEntries(userDataPath: string): PodChatHistoryEntry[] {
  try {
    return z.array(EntrySchema).parse(JSON.parse(readFileSync(path(userDataPath), 'utf8')))
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      console.warn('[pod-sessions] unreadable pod chat history', error)
    }
    return []
  }
}

/** Keeps the rows of one pod's own chats from its history answer. A row of any other chat is
 *  dropped, so a pod never lists itself over one of this server's. */
export function savePodChatHistory(
  userDataPath: string,
  instanceId: string,
  anchorWorktreeId: string,
  chats: readonly string[],
  answer: unknown
): void {
  const own = new Set(chats)
  const seen = PodRows.parse(answer).sessions.flatMap((row) => {
    const sessionId = row.structuredSession?.sessionId
    return sessionId && own.has(sessionId)
      ? [EntrySchema.parse({ instanceId, sessionId, anchorWorktreeId, row })]
      : []
  })
  if (seen.length === 0) {
    return
  }
  const fresh = new Set(seen.map((entry) => entry.sessionId))
  const kept = readEntries(userDataPath).filter((entry) => !fresh.has(entry.sessionId))
  writeFileAtomically(path(userDataPath), JSON.stringify([...kept, ...seen]), { mode: 0o600 })
}

/** The entries whose pod still exists: a destroyed one took its conversations with it. */
export function listPodChatHistory(userDataPath: string): PodChatHistoryEntry[] {
  const entries = readEntries(userDataPath)
  if (entries.length === 0) {
    return []
  }
  const alive = new Set(
    listEphemeralVmRuntimes(userDataPath).flatMap((record) =>
      record.status === 'cleaned' ? [] : [record.id]
    )
  )
  return entries.filter((entry) => alive.has(entry.instanceId))
}

/** An entry as a row of this server's history, under its local workspace. */
export function podHistoryRow(entry: PodChatHistoryEntry): AiVaultSession {
  const workspace = splitWorktreeIdForFilesystem(entry.anchorWorktreeId)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a row the pod's Orca built, its fields this server reads checked above
  const row = entry.row as unknown as AiVaultSession
  return {
    ...row,
    id: `pod:${entry.instanceId}:${entry.sessionId}`,
    executionHostId: LOCAL_EXECUTION_HOST_ID,
    cwd: workspace?.worktreePath ?? null,
    cwdAliases: [],
    // The pod's path and command mean nothing here: the row only opens its chat.
    filePath: `orca-pod://${entry.instanceId}/${entry.sessionId}`,
    codexHome: null,
    resumeCommand: '',
    structuredSession: { sessionId: entry.sessionId, workspaceId: entry.anchorWorktreeId }
  }
}
