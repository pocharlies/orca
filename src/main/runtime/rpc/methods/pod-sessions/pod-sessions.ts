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
  PodSessionReleaseParams
} from '../../../../../shared/rpc-contract/pod-sessions/pod-session-params'
import { createOrchestrationEnvironmentTransport } from '../../../../ipc/runtime-environments/requests/orchestration-environment-transport'
import type { OrcaRuntimeService } from '../../../orca-runtime'
import { withRemoteWorkerRows } from '../../../orchestration/federation/remote-owned/remote-owned-reads'
import { resolvePodRecipe } from '../../../pod-sessions/pod-session-recipe'
import { PodSessionService, type PodSessionDeps } from '../../../pod-sessions/pod-session-service'
import { defineMethod } from '../../core'

const WORKER_ROWS = 500

const services = new WeakMap<OrcaRuntimeService, PodSessionService>()

function podSessions(runtime: OrcaRuntimeService): PodSessionService {
  let service = services.get(runtime)
  if (!service) {
    service = new PodSessionService(podSessionDeps(runtime))
    services.set(runtime, service)
  }
  return service
}

function podSessionDeps(runtime: OrcaRuntimeService): PodSessionDeps {
  const userDataPath = getAppEnvironment().getPath('userData')
  const transport = createOrchestrationEnvironmentTransport()
  return {
    userDataPath,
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
      }
    },
    call: async (environment, method, params, timeoutMs) => {
      const response = await transport.call(environment, method, params, timeoutMs)
      if (!response.ok) {
        const refused = new PodSessionError('pod_unreachable', response.error.message)
        refused.remoteCode = response.error.code
        throw refused
      }
      return response.result
    },
    workersOn: async (environment) => {
      const page = await withRemoteWorkerRows(
        runtime,
        {},
        { workers: [], page: { total: 0 } },
        WORKER_ROWS
      )
      const rows = page.workers as {
        dispatchId: string
        dispatchStatus: string
        server: { name: string }
      }[]
      return rows
        .filter(
          (row) =>
            row.server.name === environment &&
            (row.dispatchStatus === 'pending' || row.dispatchStatus === 'dispatched')
        )
        .map((row) => ({ dispatchId: row.dispatchId, state: row.dispatchStatus }))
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
    handler: (params, { runtime }) => podSessions(runtime).open(params)
  }),
  defineMethod({
    name: 'podSession.release',
    permission: 'workspace',
    share: 'not-shared',
    params: PodSessionReleaseParams,
    handler: async (params, { runtime }) => ({
      pods: await podSessions(runtime).release(params.ticket)
    })
  }),
  defineMethod({
    name: 'podSession.list',
    permission: 'workspace',
    share: 'not-shared',
    params: PodSessionListParams,
    handler: async (params, { runtime }) => ({
      sessions: await podSessions(runtime).list(params.ticket)
    })
  })
]
