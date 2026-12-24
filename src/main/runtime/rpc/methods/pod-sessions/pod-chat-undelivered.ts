import { z } from 'zod'
import { lazyZodSchema } from '../../../../../shared/schema/lazy-zod-schema'
import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { listPending } from '../../../pod-sessions/pod-pending-messages'
import { field } from '../../../pod-sessions/pod-session-routes'

const Page = lazyZodSchema(() =>
  z.looseObject({
    items: z.array(z.looseObject({ sequence: z.number() })),
    hasNewer: z.literal(false)
  })
)

/** The pod never took these, so only this server can say so in the chat: they are added to the
 *  newest page of its history, whether asked for or pushed. */
export function withUndelivered(sessionId: string, answer: unknown): unknown {
  const page = Page.safeParse(field(answer, 'page'))
  if (!page.success) {
    return answer
  }
  const refused = listPending(getAppEnvironment().getPath('userData')).filter(
    (held) => held.sessionId === sessionId && held.refused !== undefined
  )
  if (refused.length === 0) {
    return answer
  }
  const sequence = page.data.items.at(-1)?.sequence ?? 0
  const items = refused.map((held) => ({
    itemId: `pod-undelivered-${held.id}`,
    revision: 1,
    sequence,
    observedAt: held.since,
    body: { kind: 'status', text: `Un mensaje no se entregó al pod: ${held.refused}` }
  }))
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: it had a `page`, so it is an object
  return { ...(answer as object), page: { ...page.data, items: [...page.data.items, ...items] } }
}
