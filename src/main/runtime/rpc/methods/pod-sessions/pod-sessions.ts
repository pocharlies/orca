import { AGENT_CONVERSATION_REFUSAL_CODES } from '../../../../../shared/agent-conversations/agent-conversation-contracts'
import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { PodSessionError } from '../../../../../shared/remote-runtime/pod-sessions'
import {
  addEnvironmentFromPairingCode,
  listEnvironments,
  removeEnvironment
} from '../../../../../shared/remote-runtime/host-store/runtime-environment-store'
import {
  PodSessionListParams,
  PodSessionOpenParams,
  PodSessionReleaseParams,
  PodSessionWakeParams
} from '../../../../../shared/rpc-contract/pod-sessions/pod-session-params'
import { resolveAgentConversation } from '../../../agent-conversations/agent-conversation-address'
import { AgentConversationRefusal } from '../../../agent-conversations/agent-conversation-refusal'
import { createOrchestrationEnvironmentTransport } from '../../../../ipc/runtime-environments/requests/orchestration-environment-transport'
import type { OrcaRuntimeService } from '../../../orca-runtime'
import { withRemoteWorkerRows } from '../../../orchestration/federation/remote-owned/remote-owned-reads'
import {
  listPending,
  nudgeActivator,
  retryCapacity
} from '../../../pod-sessions/pod-pending-messages'
import { resumePodChats } from '../../../pod-sessions/pod-chat-handoff'
import {
  onPodTerminalClosed,
  podPtyProvider,
  setPodTerminalWake
} from '../../../../providers/pod-pty/pod-pty-provider'
import { resolvePodRecipe } from '../../../pod-sessions/pod-session-recipe'
import { podWorkspaceRevision } from '../../../pod-sessions/pod-workspace-revision'
import { isActiveWorker } from '../../../pod-sessions/pod-session-release'
import { PodSessionService } from '../../../pod-sessions/pod-session-service'
import type { PodSessionDeps } from '../../../pod-sessions/pod-session-deps'
import { OWNER_RPC_CALLER_SCOPE } from '../../callers/rpc-caller-scope'
import { defineMethod, type RpcContext } from '../../core'
import { watchPodTurns } from './pod-turn-watch'

const WORKER_ROWS = 500

type RemoteRow = { dispatchId: string; dispatchStatus: string; server: { name: string } }

const services = new WeakMap<OrcaRuntimeService, PodSessionService>()

export function podSessions(runtime: OrcaRuntimeService): PodSessionService {
  let service = services.get(runtime)
  if (!service) {
    const created = new PodSessionService(podSessionDeps(runtime))
    service = created
    services.set(runtime, service)
    // Only a person's terminal reaches a pod: the adapter refuses anyone else first.
    setPodTerminalWake((id) => created.wake(id, true).then(() => undefined))
    onPodTerminalClosed((id) => {
      void created
        .shellClosed(id)
        .catch((error: unknown) => console.warn('[pod-sessions] release failed', id, error))
    })
    const userData = getAppEnvironment().getPath('userData')
    resumePodChats(userData, service)
    const pending = listPending(userData)
    // A person's message never waits for the activator, also after a restart.
    const people = pending.filter((held) => held.person && !held.capacity)
    for (const id of new Set(people.map((held) => held.instanceId))) {
      void created
        .wake(id, true)
        .catch((error: unknown) => console.warn('[pod-sessions] pod not woken', id, error))
    }
    if (pending.length > 0) {
      nudgeActivator()
    }
    watchPodTurns()
  }
  return service
}

/** The one place that decides who may drive ticket pods: local callers, never a paired device. */
function podSessionsFor({ runtime, pairedDeviceId }: RpcContext): PodSessionService {
  if (pairedDeviceId !== undefined) {
    throw new PodSessionError(
      'pod_caller_not_local',
      'Ticket pods are driven by local callers only.'
    )
  }
  return podSessions(runtime)
}

function podSessionDeps(runtime: OrcaRuntimeService): PodSessionDeps {
  const userDataPath = getAppEnvironment().getPath('userData')
  const transport = createOrchestrationEnvironmentTransport()
  return {
    userDataPath,
    shellsEnded: (instanceId) => {
      podPtyProvider().forgetPod(instanceId)
      // Room on the node: what waited for it is tried once more.
      retryCapacity(userDataPath, (id) => {
        void podSessions(runtime)
          .wake(id, true)
          .catch((error: unknown) => console.warn('[pod-sessions] pod not woken', id, error))
      })
    },
    showRepo: (selector) => runtime.showRepo(selector),
    resolveRecipe: (projectPath) => resolvePodRecipe(projectPath),
    environments: {
      has: async (name) =>
        (await listEnvironments(userDataPath)).some((environment) => environment.name === name),
      pair: async (name, pairingCode) => {
        if ((await listEnvironments(userDataPath)).some((entry) => entry.name === name)) {
          await removeEnvironment(userDataPath, name)
        }
        const environment = await addEnvironmentFromPairingCode(userDataPath, {
          name,
          pairingCode,
          source: 'ephemeral-vm'
        })
        return environment.id
      },
      remove: async (name) => {
        if ((await listEnvironments(userDataPath)).some((entry) => entry.name === name)) {
          await removeEnvironment(userDataPath, name)
        }
      }
    },
    call: async (environment, method, params, timeoutMs, meta) => {
      const response = await transport.call(environment, method, params, timeoutMs, meta)
      if (!response.ok) {
        const refused = new PodSessionError('pod_unreachable', response.error.message)
        refused.remoteCode = response.error.code
        throw refused
      }
      return response.result
    },
    workersOn: async (environment) => {
      const empty: { workers: RemoteRow[]; page: { total: number } } = {
        workers: [],
        page: { total: 0 }
      }
      const { workers } = await withRemoteWorkerRows(runtime, {}, empty, WORKER_ROWS)
      return workers
        .filter((row) => row.server.name === environment && isActiveWorker(row.dispatchStatus))
        .map((row) => ({ dispatchId: row.dispatchId, state: row.dispatchStatus }))
    },
    workspaceRevision: async (worktreeId) =>
      podWorkspaceRevision((await runtime.showManagedWorktree(`id:${worktreeId}`)).path),
    anchors: {
      ensure: async (repoId, name, current) => {
        const kept =
          current &&
          (await runtime.showManagedWorktree(`id:${current}`).then(
            () => true,
            () => false
          ))
        if (kept) {
          return current
        }
        // The work is in the pod: a seeded shell or a setup script here would run on this server.
        const created = await runtime.createManagedWorktree({
          repoSelector: `id:${repoId}`,
          name,
          promisedAgentChat: true,
          setupDecision: 'skip'
        })
        return created.worktree.id
      },
      setParent: async (worktreeId, parent) => {
        // Only local callers reach here, so this server's owner is writing.
        await runtime.updateManagedWorktreeMeta(
          `id:${worktreeId}`,
          { lineage: { parentWorktree: parent, matchFolderWorkspaces: true } },
          OWNER_RPC_CALLER_SCOPE
        )
      },
      // A chat store that does not open proves nothing, so the id counts as this server's.
      hosts: (sessionId) =>
        runtime
          .openAgentSessionRecordStore()
          .then(() => resolveAgentConversation(runtime, sessionId))
          .then(
            () => true,
            (error: unknown) =>
              !(
                error instanceof AgentConversationRefusal &&
                error.code === AGENT_CONVERSATION_REFUSAL_CODES.unknown
              )
          ),
      showChat: async (worktreeId, sessionId) => {
        await runtime.showRemoteChatTab(worktreeId, sessionId)
      },
      hideChat: (worktreeId, sessionId) => runtime.hideRemoteChatTab(worktreeId, sessionId)
    },
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  }
}

export const POD_SESSION_METHODS = [
  defineMethod({
    name: 'podSession.open',
    permission: 'workspace',
    share: 'not-shared',
    params: PodSessionOpenParams,
    handler: async (params, context) => podSessionsFor(context).open(params)
  }),
  defineMethod({
    name: 'podSession.release',
    permission: 'workspace',
    share: 'not-shared',
    params: PodSessionReleaseParams,
    handler: async (params, context) => ({
      pods: await podSessionsFor(context).release(params.ticket)
    })
  }),
  defineMethod({
    name: 'podSession.wake',
    permission: 'workspace',
    share: 'not-shared',
    params: PodSessionWakeParams,
    handler: async (params, context) => podSessionsFor(context).wakeFromQueue(params.environment)
  }),
  defineMethod({
    name: 'podSession.list',
    permission: 'workspace',
    share: 'not-shared',
    params: PodSessionListParams,
    handler: async (params, context) => ({
      sessions: await podSessionsFor(context).list(params.ticket)
    })
  })
]
