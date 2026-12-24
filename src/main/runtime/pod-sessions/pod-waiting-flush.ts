import { dropDestroyedPods, listWaiting, nudgeActivator } from './pod-pending-messages'
import { podSleepAfterMs } from './pod-sleep-setting'

/** At start, and when the queue is turned off: what the activator will not order out goes now. */
export function flushWaiting(
  userDataPath: string,
  pods: { flush(id: string): Promise<void> }
): void {
  dropDestroyedPods(userDataPath)
  const waiting = listWaiting(userDataPath)
  const queueOn = podSleepAfterMs() > 0
  // A person's message never waits for the activator.
  const now = waiting.filter((held) => !queueOn || (held.person && !held.capacity))
  for (const id of new Set(now.map((held) => held.instanceId))) {
    void pods
      .flush(id)
      .catch((error: unknown) => console.warn('[pod-sessions] message still waiting', id, error))
  }
  if (queueOn && waiting.length > 0) {
    nudgeActivator()
  }
}
