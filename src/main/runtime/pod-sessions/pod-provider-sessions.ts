import { z } from 'zod'
import { updateEphemeralVmRuntimeStatus } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import { podRecord } from './pod-session-records'
import { forgetPodRoutes } from './pod-session-routes'
import type { PodSessionDeps } from './pod-session-service'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'

const Conversations = lazyZodSchema(() =>
  z.object({ sessions: z.array(z.object({ sessionId: z.string().min(1) })) })
)

/** Remembers the provider conversations an awake pod holds, so a resume of one goes back to it
 *  even once it sleeps: nothing of them is on this server. */
export async function notePodConversations(
  deps: Pick<PodSessionDeps, 'userDataPath' | 'call'>,
  id: string,
  environment: string
): Promise<void> {
  try {
    const { sessions } = Conversations.parse(
      await deps.call(environment, 'aiVault.listSessions', { unlimited: true }, 30_000)
    )
    const known = podRecord(deps.userDataPath, id)?.podProviderSessions ?? []
    const all = [...new Set([...known, ...sessions.map((row) => row.sessionId)])]
    if (all.length > known.length) {
      updateEphemeralVmRuntimeStatus(deps.userDataPath, id, { podProviderSessions: all })
      forgetPodRoutes()
    }
  } catch (error) {
    console.warn('[pod-sessions] could not list the conversations of', environment, error)
  }
}
