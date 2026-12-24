import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { listEnvironments } from '../../../../../shared/remote-runtime/host-store/runtime-environment-store-operations'
import { nudgeActivator } from '../../../pod-sessions/pod-pending-messages'
import {
  currentPodRoutes,
  field,
  onPodRoutesChanged
} from '../../../pod-sessions/pod-session-routes'
import { watchPodSleepSetting } from '../../../pod-sessions/pod-sleep-setting'
import type { PodSleeper } from '../../../pod-sessions/pod-sleeper'
import { subscribeToPod } from './pod-subscription'

/** Follows the chats of the pods that are up: one that stops working frees an inference slot,
 *  and any change starts the pod's idle time over. */
export function watchPodTurns(sleeper: PodSleeper): () => void {
  const streams = new Map<string, () => void>()
  const seen = new Map<unknown, unknown>()
  const unpaired = new Set<string>()
  const note = (environment: string, session: unknown): void => {
    const id = field(session, 'sessionId')
    const status = field(session, 'status')
    const pod = currentPodRoutes().find((route) => route.environment === environment)
    // A pod speaks only for its own chats.
    if (!pod || typeof id !== 'string' || !pod.sessionIds.has(id)) {
      return
    }
    const before = seen.get(id)
    seen.set(id, status)
    // A chat first seen is not a change, unless it is working.
    if (before === status || (before === undefined && status !== 'working')) {
      return
    }
    if (before === 'working') {
      nudgeActivator()
    }
    sleeper.touch(pod.instanceId)
  }
  const follow = (): void => {
    const paired = new Set(
      listEnvironments(getAppEnvironment().getPath('userData')).map((entry) => entry.name)
    )
    // A pod without its pairing was destroyed outside this Orca: not watched, not put to sleep.
    const up = currentPodRoutes().filter((pod) => {
      if (pod.down || paired.has(pod.environment)) {
        return !pod.down
      }
      if (!unpaired.has(pod.environment)) {
        unpaired.add(pod.environment)
        console.warn(`[pod-sessions] ${pod.environment} has no pairing: left alone`)
      }
      return false
    })
    sleeper.sync(up.map((pod) => pod.instanceId))
    const live = new Set(up.map((pod) => pod.environment))
    for (const [environment, close] of streams) {
      if (!live.has(environment)) {
        streams.delete(environment)
        close()
      }
    }
    for (const environment of live) {
      if (!streams.has(environment)) {
        const close = subscribeToPod(
          environment,
          'agentSession.subscribeStatus',
          null,
          (event) => {
            const rows = field(event, 'sessions')
            for (const session of Array.isArray(rows) ? rows : [field(event, 'session')]) {
              note(environment, session)
            }
          },
          // Dropped here, so the next change to the pods dials it again.
          () => streams.delete(environment)
        )
        streams.set(environment, close)
      }
    }
  }
  onPodRoutesChanged(follow)
  // Turned on or off while running: the deadlines are armed or dropped.
  watchPodSleepSetting(follow)
  follow()
  // For a contact with a pod: dials again a status stream that dropped.
  return follow
}
