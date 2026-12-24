import { z } from 'zod'
import { updateEphemeralVmRuntimeStatus } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import { savePodChatHistory } from './pod-chat-history'
import { podRecord } from './pod-session-records'
import { forgetPodRoutes } from './pod-session-routes'
import type { PodSessionDeps } from './pod-session-deps'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'

const MAX_POD_CONVERSATIONS = 500

const Conversations = lazyZodSchema(() =>
  z.object({ sessions: z.array(z.object({ sessionId: z.string().min(1).max(200) })) })
)

/** Remembers the conversations an awake pod holds, so this server still lists them and sends a
 *  resume back there once it sleeps: nothing of them is on this server. */
export async function notePodConversations(
  deps: Pick<PodSessionDeps, 'userDataPath' | 'call'>,
  id: string,
  environment: string
): Promise<void> {
  try {
    // `force`: a chat closed just now is not in a cached scan.
    const answer = await deps.call(
      environment,
      'aiVault.listSessions',
      { unlimited: true, force: true },
      30_000
    )
    const { sessions } = Conversations.parse(answer)
    const record = podRecord(deps.userDataPath, id)
    if (record?.podWorkspace) {
      savePodChatHistory(
        deps.userDataPath,
        id,
        record.podWorkspace.anchorWorktreeId,
        record.podChatIds ?? [],
        answer
      )
    }
    const known = record?.podProviderSessions ?? []
    const added = sessions.map((row) => row.sessionId).filter((chat) => !known.includes(chat))
    if (added.length > 0) {
      const all = [...new Set([...known, ...added])].slice(-MAX_POD_CONVERSATIONS)
      updateEphemeralVmRuntimeStatus(deps.userDataPath, id, { podProviderSessions: all })
      forgetPodRoutes()
    }
  } catch (error) {
    console.warn('[pod-sessions] could not list the conversations of', environment, error)
  }
}
