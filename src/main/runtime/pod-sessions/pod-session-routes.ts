import { getAppEnvironment, hasAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import { listEphemeralVmRuntimes } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import type { EphemeralVmRuntimeRecord } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'
import { POD_SESSION_INSTANCE_ID } from '../../../shared/remote-runtime/pod-sessions'
import { POD_RECIPE_ID } from './pod-session-recipe'
import { projectRootOf } from './pod-session-records'

/** The name the recipe gives the pod (`sanitize` in orca-pods' k8s-lib.sh). */
export function podNameFor(instanceId: string): string {
  return `orca-${POD_RECIPE_ID}-${instanceId}`
    .toLowerCase()
    .replaceAll('_', '-')
    .replaceAll(/[^a-z0-9-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 58)
}

/** A ticket pod as this server's clients see it: a local anchor workspace and the pod's chats. */
export type PodRoute = {
  instanceId: string
  environment: string
  anchorWorktreeId: string
  podWorktreeId: string
  /** Where the workspace lives inside the pod. */
  projectRoot: string
  sessionIds: ReadonlySet<string>
  down: boolean
  podOnly: boolean
  providerSessionIds: ReadonlySet<string>
}

export function podRoutes(records: readonly EphemeralVmRuntimeRecord[]): PodRoute[] {
  return records.flatMap((record) =>
    record.podWorkspace && record.status !== 'cleaned' && POD_SESSION_INSTANCE_ID.test(record.id)
      ? [
          {
            instanceId: record.id,
            environment: podNameFor(record.id),
            anchorWorktreeId: record.podWorkspace.anchorWorktreeId,
            podWorktreeId: record.podWorkspace.podWorktreeId,
            projectRoot: projectRootOf(record),
            sessionIds: new Set(record.podChatIds),
            down: record.status === 'suspended' || record.status === 'resume_failed',
            podOnly: record.podWorkspace.podOnly === true,
            providerSessionIds: new Set(record.podProviderSessions)
          }
        ]
      : []
  )
}

export type PodCallRoute =
  | { kind: 'forward'; pod: PodRoute; sessionId: string }
  | { kind: 'refuse'; reason: string }

/** What one chat answers for itself; any other call naming it is refused rather than run here. */
const FORWARDED = new Set(
  [
    'acknowledgeAttention',
    'accountUsage',
    'cancel',
    'cancelUsageLimitContinue',
    'close',
    'commands',
    'continuationContext',
    'continueInterrupted',
    'conversationCommand',
    'conversationOutline',
    'currentRequests',
    'delete',
    'earlierOperations',
    'ensure',
    'handoffStatus',
    'history',
    'hold',
    'item',
    'liveTextShown',
    'modelCatalog',
    'options',
    'queuedMessageDelete',
    'queuedMessageEditHold',
    'queuedMessageMove',
    'queuedMessageSend',
    'queuedMessageUpdate',
    'queuedMessagesResume',
    'queuedMessagesSendAll',
    'regenerateName',
    'release',
    'rename',
    'respondToApproval',
    'respondToQuestion',
    'resumeUsageLimitContinue',
    'rewind',
    'rewindCheckpoint',
    'send',
    'sendRecorded',
    'setOption',
    'skipAsyncQuestions',
    'subscribe',
    'threadGoal'
  ]
    .map((name) => `agentSession.${name}`)
    .concat('agent.show', 'agent.read', 'agent.send', 'agent.wait')
)

export function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && key in value
    ? Reflect.get(value, key)
    : undefined
}

function sessionOf(method: string, params: unknown): string | null {
  const id =
    field(params, 'sessionId') ??
    field(field(params, 'envelope'), 'sessionId') ??
    (method.startsWith('agent.') ? field(params, 'id') : undefined)
  return typeof id === 'string' ? id.replace(/^orca_session_id:/, '') : null
}

/** Calls that start a process in the workspace they name. */
const STARTS = new Set([
  'agentSession.create',
  'agentSession.ensure',
  'agent.launch',
  'agent.launchReplay',
  'terminal.create',
  'terminal.split',
  'session.tabs.createTerminal',
  'orchestration.workerStart'
])

/** The workspace a call would start something in, as the client spelled it. On a pod's local
 *  workspace that would run on this server, so it is refused once the selector is resolved. */
export function startSelector(method: string, params: unknown): string | null {
  if (!STARTS.has(method)) {
    return null
  }
  const worktree = field(params, 'worktree') ?? field(field(params, 'target'), 'worktree')
  if (typeof worktree === 'string') {
    return worktree
  }
  const id =
    field(field(params, 'location'), 'workspaceId') ?? field(field(params, 'pane'), 'worktreeId')
  return typeof id === 'string' ? `id:${id}` : null
}

/** Who answers a chat call: null is this server itself. A pod's chat is never answered here. */
export function routePodCall(
  routes: readonly PodRoute[],
  method: string,
  params: unknown
): PodCallRoute | null {
  if (!isChatMethod(method)) {
    return null
  }
  // Releasing a stream is local: this server registered it.
  if (method === 'agentSession.unsubscribe') {
    return null
  }
  // A call for several chats is never answered here for a pod's: it is refused whole.
  const several = field(params, 'sessionIds')
  const sessionId = Array.isArray(several)
    ? several.find((id) => routes.some((route) => route.sessionIds.has(id)))
    : sessionOf(method, params)
  const pod = sessionId ? routes.find((route) => route.sessionIds.has(sessionId)) : undefined
  if (!sessionId || !pod) {
    return null
  }
  return FORWARDED.has(method)
    ? { kind: 'forward', pod, sessionId }
    : { kind: 'refuse', reason: `${method} is not available on a ticket pod's chat.` }
}

/** Replaces one workspace id wherever it appears as a whole value, so a pod's own never leaves. */
export function renameWorkspace(value: unknown, from: string, to: string): unknown {
  if (typeof value === 'string') {
    return value === from ? to : value === `id:${from}` ? `id:${to}` : value
  }
  if (Array.isArray(value)) {
    return value.map((item) => renameWorkspace(item, from, to))
  }
  if (typeof value !== 'object' || value === null) {
    return value
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, renameWorkspace(item, from, to)])
  )
}

export function isChatMethod(method: string): boolean {
  return method.startsWith('agentSession.') || method.startsWith('agent.')
}

// Read on every chat call, so kept until the service changes a record.
let cached: PodRoute[] | null = null

const listeners = new Set<() => void>()

export function onPodRoutesChanged(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function forgetPodRoutes(): void {
  cached = null
  for (const listener of listeners) {
    listener()
  }
}

export function currentPodRoutes(): readonly PodRoute[] {
  if (!hasAppEnvironment()) {
    return []
  }
  cached ??= podRoutes(listEphemeralVmRuntimes(getAppEnvironment().getPath('userData')))
  return cached
}

/** A pod's status frame as this server's readers get it: only its chats, one at a time, since a
 *  snapshot would replace every chat they hold. */
export function podStatusEvents(pod: PodRoute, event: unknown): unknown[] {
  const type = field(event, 'type')
  const rows =
    type === 'snapshot'
      ? field(event, 'sessions')
      : type === 'status'
        ? [field(event, 'session')]
        : []
  return (Array.isArray(rows) ? rows : [])
    .filter((session) => {
      const id = field(session, 'sessionId')
      return typeof id === 'string' && pod.sessionIds.has(id)
    })
    .map((session) => ({
      type: 'status',
      session: {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: it had a `sessionId`, so it is an object
        ...(renameWorkspace(session, pod.podWorktreeId, pod.anchorWorktreeId) as object),
        workspaceId: pod.anchorWorktreeId
      }
    }))
}

/** A pod's rows of `agent.list` as this server's: its chats only, under its local workspace. */
export function podAgentRows<T extends { orcaSessionId: string | null; worktreeId: string }>(
  pod: PodRoute,
  rows: readonly T[]
): T[] {
  return rows
    .filter((row) => row.orcaSessionId !== null && pod.sessionIds.has(row.orcaSessionId))
    .map(({ repo: _repo, ...row }: T & { repo?: string }) => ({
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a row minus its optional `repo` is still a row
      ...(row as unknown as T),
      worktreeId: pod.anchorWorktreeId,
      workspace: pod.instanceId,
      hostId: 'local'
    }))
}
