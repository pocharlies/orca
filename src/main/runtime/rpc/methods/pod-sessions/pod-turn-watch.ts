import { nudgeActivator } from '../../../pod-sessions/pod-pending-messages'
import {
  currentPodRoutes,
  field,
  onPodRoutesChanged
} from '../../../pod-sessions/pod-session-routes'
import { subscribeToPod } from './pod-subscription'

/** Tells the activator when a pod's chat stops working, which frees an inference slot. */
export function watchPodTurns(): void {
  if (!process.env.ORCA_ACTIVADOR_URL) {
    return
  }
  const streams = new Map<string, () => void>()
  const working = new Set<unknown>()
  const note = (session: unknown): void => {
    const id = field(session, 'sessionId')
    if (field(session, 'status') === 'working') {
      working.add(id)
    } else if (working.delete(id)) {
      nudgeActivator()
    }
  }
  const follow = (): void => {
    const live = new Set(
      currentPodRoutes()
        .filter((pod) => !pod.down)
        .map((pod) => pod.environment)
    )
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
              note(session)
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
  follow()
}
