import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'

/** What a pod's Orca answers: it runs on another machine, so nothing is taken on trust. */
export const PodAgentsAnswer = lazyZodSchema(() =>
  z.object({
    agents: z
      .array(
        z.object({
          orcaSessionId: z.string().max(64).nullish(),
          kind: z.string().optional(),
          state: z.string().optional(),
          workingMode: z.string().max(32).optional()
        })
      )
      .optional()
  })
)

/** The whole rows, for `agent.list` on this server. */
export const PodAgentRowsAnswer = lazyZodSchema(() =>
  z.object({
    agents: z.array(
      z.looseObject({
        orcaSessionId: z.string().nullable(),
        kind: z.enum(['chat', 'terminal']),
        agent: z.string().nullable(),
        state: z.enum(['working', 'blocked', 'waiting', 'done']),
        worktreeId: z.string(),
        workspace: z.string(),
        repo: z.string().optional(),
        hostId: z.string().optional(),
        paneKey: z.string(),
        title: z.string().nullable(),
        lastAssistantMessage: z.string().nullable(),
        updatedAt: z.number()
      })
    )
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
  z.object({ worktree: z.object({ id: z.string().min(1).max(500) }) })
)

export const PodListAnswer = lazyZodSchema(() => z.record(z.string(), z.unknown()))

export const PodTerminalsAnswer = lazyZodSchema(() =>
  z.object({
    terminals: z.array(z.object({ handle: z.string(), incarnationId: z.string().nullish() })),
    truncated: z.literal(false)
  })
)

export const PodInspectionAnswer = lazyZodSchema(() =>
  z.object({ process: z.object({ runningWork: z.string().optional() }) })
)
