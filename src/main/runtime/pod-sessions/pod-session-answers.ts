import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'

/** What a pod's Orca answers: it runs on another machine, so nothing is taken on trust. */
export const PodAgentsAnswer = lazyZodSchema(() =>
  z.object({
    agents: z
      .array(
        z.object({
          orcaSessionId: z.string().nullish(),
          kind: z.string().optional(),
          state: z.string().optional()
        })
      )
      .optional()
  })
)

export const PodWorkersAnswer = lazyZodSchema(() =>
  z.object({
    workers: z
      .array(z.object({ dispatchId: z.string().optional(), dispatchStatus: z.string().optional() }))
      .optional(),
    nextCursor: z.unknown().optional()
  })
)

export const PodLaunchAnswer = lazyZodSchema(() =>
  z.object({
    outcome: z.object({ kind: z.string().optional(), sessionId: z.string().optional() }).optional(),
    receipt: z.object({ detail: z.string().optional() }).optional()
  })
)

export const PodWorktreeAnswer = lazyZodSchema(() =>
  z.object({ worktree: z.object({ id: z.string().min(1) }) })
)

export const PodListAnswer = lazyZodSchema(() => z.record(z.string(), z.unknown()))
