import {
  listEphemeralVmRuntimes,
  removeEphemeralVmRuntime
} from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import {
  POD_SESSION_INSTANCE_ID,
  type PodSessionRow,
  type PodSessionState
} from '../../../shared/remote-runtime/pod-sessions'
import { pendingSummary } from './pod-pending-messages'
import { keepPodChats } from './pod-session-anchor'
import { runningPodContents } from './pod-session-chats'
import { heldChat, isDown, podRecord, projectRootOf } from './pod-session-records'
import { podNameFor } from './pod-session-routes'
import type { PodSessionDeps } from './pod-session-deps'

export async function podRows(
  deps: PodSessionDeps,
  preparing: ReadonlySet<string>,
  byQueue: ReadonlySet<string>,
  ticket?: string
): Promise<PodSessionRow[]> {
  const records = listEphemeralVmRuntimes(deps.userDataPath)
  const ids = new Set([...records.map((record) => record.id), ...preparing])
  const rows: Promise<PodSessionRow | null>[] = []
  for (const id of ids) {
    const match = POD_SESSION_INSTANCE_ID.exec(id)
    if (match && (!ticket || match[1] === ticket)) {
      rows.push(podRow(deps, preparing.has(id), byQueue.has(id), id, match[1], match[2]))
    }
  }
  return (await Promise.all(rows)).filter((row) => row !== null)
}

async function podRow(
  deps: PodSessionDeps,
  preparing: boolean,
  woken: boolean,
  id: string,
  ticket: string,
  role: string
): Promise<PodSessionRow | null> {
  const record = podRecord(deps.userDataPath, id)
  if (record?.status === 'cleaned' && !preparing) {
    removeEphemeralVmRuntime(deps.userDataPath, id)
    return null
  }
  const environment = podNameFor(id)
  if (!preparing && record?.status !== 'provisioning') {
    if (!(await deps.environments.has(environment))) {
      return null
    }
  }
  let state: PodSessionState = 'unknown'
  let contents: Pick<PodSessionRow, 'chats' | 'workers'> | null = null
  const recorded = heldChat(record)
  if (preparing || record?.status === 'provisioning') {
    state = 'preparing'
  } else if (isDown(record)) {
    state = 'suspended'
    contents = {
      chats: (record?.podChatIds ?? []).map((orcaSessionId) => ({
        orcaSessionId,
        state: 'suspended'
      })),
      workers: await deps.workersOn(environment)
    }
  } else if (record?.status === 'running' || record?.status === 'suspend_failed') {
    const { open, chats, workers } = await runningPodContents(deps, environment, recorded)
    await keepPodChats(
      deps,
      id,
      chats.map((chat) => chat.orcaSessionId)
    )
    const own = new Set(podRecord(deps.userDataPath, id)?.podChatIds)
    contents = { chats: chats.filter((chat) => own.has(chat.orcaSessionId)), workers }
    if (open !== null) {
      state = open > 0 ? 'live' : 'idle'
    }
  }
  const chats = contents?.chats ?? []
  const main = chats.find((chat) => chat.orcaSessionId === recorded) ?? chats[0]
  const working = chats.filter(
    (chat) => chat.state === 'working' && chat.workingMode !== 'monitoring'
  ).length
  const pending = pendingSummary(deps.userDataPath, id)
  return {
    ...(record?.repoId ? { repo: record.repoId } : {}),
    busy: state === 'preparing' ? Math.max(1, working) : state === 'unknown' ? 1 : working,
    ...(woken && state !== 'suspended' ? { queued: true as const } : {}),
    ...(pending ? { pending } : {}),
    ticket,
    role,
    environment: record?.recipeResult ? environment : null,
    projectRoot: record?.recipeResult ? projectRootOf(record) : null,
    orcaSessionId: main?.orcaSessionId ?? null,
    state,
    chats,
    workers: contents?.workers ?? (await deps.workersOn(environment))
  }
}
