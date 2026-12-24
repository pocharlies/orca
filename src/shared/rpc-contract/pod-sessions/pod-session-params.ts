import { z } from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'

const Ticket = lazyZodSchema(() => z.string().regex(/^[A-Z][A-Z0-9]*-\d+$/, 'Invalid ticket key'))
const Name = lazyZodSchema(() =>
  z
    .string()
    .max(32)
    .regex(/^[a-z]([a-z0-9-]*[a-z0-9])?$/, 'Invalid role or account')
)

export const PodSessionOpenParams = lazyZodSchema(() =>
  z
    .object({
      ticket: Ticket,
      role: Name,
      jiraAccount: Name,
      repo: z.string().min(1, 'Missing project selector'),
      /** Only the pod: the caller starts its own worker in it. */
      noChat: z.boolean().optional(),
      model: z.string().min(1).optional(),
      title: z.string().min(1).max(200).optional(),
      /** Sent only when this call creates the chat. */
      prompt: z.string().min(1).optional(),
      /** A workspace of this Orca to place the ticket's under. */
      parentWorktree: z
        .string()
        .regex(/^(folder|id):.+$/, 'Use folder:<id> or id:<worktreeId>')
        .optional()
    })
    .strict()
    .refine((value) => value.noChat || value.model, {
      message: 'A chat needs an explicit model',
      path: ['model']
    })
    .refine((value) => value.role !== 'cto' && value.jiraAccount !== 'cto', {
      message: 'A "cto" pod is opened only by a person, from an Orca app',
      path: ['role']
    })
)

export const PodSessionReleaseParams = lazyZodSchema(() => z.object({ ticket: Ticket }).strict())

export const PodSessionListParams = lazyZodSchema(() =>
  z.object({ ticket: Ticket.optional() }).strict()
)

export const PodSessionWakeParams = lazyZodSchema(() =>
  z.object({ environment: z.string().min(1).max(64) }).strict()
)
