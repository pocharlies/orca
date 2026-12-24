import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { z } from 'zod'
import { relativePathInsideRoot } from '../../../shared/file-access/cross-platform-path'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { splitWorktreeIdForFilesystem } from '../../../shared/worktree/id'
import { auditPodTerminal } from './pod-terminal-authority'
import {
  paneIncarnation,
  type PodTerminalMapping,
  type PodTerminalMappings
} from './pod-terminal-mappings'
import type { PodTerminalTransport } from './pod-terminal-stream'

const Created = lazyZodSchema(() =>
  z.object({
    terminal: z.object({ handle: z.string().min(1), incarnationId: z.string().nullish() })
  })
)

export type PodShellPlace = Pick<
  PodTerminalMapping,
  'ptyId' | 'instanceId' | 'anchorWorktreeId' | 'cwd'
>

/** Creates a shell in the pod for a local pane and records which is which. */
export async function openPodShell(
  deps: { mappings: PodTerminalMappings; transport: PodTerminalTransport },
  place: PodShellPlace,
  target: { environment: string; podWorktreeId: string }
): Promise<PodTerminalMapping> {
  const { ptyId, instanceId, anchorWorktreeId, cwd } = place
  const mapping: PodTerminalMapping = {
    ptyId,
    instanceId,
    anchorWorktreeId,
    cwd,
    clientMutationId: randomUUID()
  }
  const before = deps.mappings.get(ptyId)
  deps.mappings.save(mapping)
  try {
    const { terminal } = Created.parse(
      await deps.transport.call(target.environment, 'terminal.create', {
        worktree: `id:${target.podWorktreeId}`,
        cwd,
        clientMutationId: mapping.clientMutationId,
        presentation: 'background'
      })
    )
    mapping.handle = terminal.handle
    mapping.incarnationId = terminal.incarnationId ?? undefined
    mapping.paneIncarnationId = (before && paneIncarnation(before)) ?? mapping.incarnationId
    deps.mappings.save(mapping)
  } catch (error) {
    // A shell that slept stays asleep, for the next keystroke to try again.
    if (before) {
      deps.mappings.save(before)
    } else {
      deps.mappings.delete(ptyId)
    }
    throw error
  }
  auditPodTerminal('open', { pod: instanceId, ptyId })
  return mapping
}

/** The same folder inside the pod; null for anything outside the workspace. */
export function podCwd(anchor: string, cwd: string | undefined, root: string): string | null {
  const local = splitWorktreeIdForFilesystem(anchor)?.worktreePath
  const relative = !cwd ? '' : local ? relativePathInsideRoot(local, cwd) : null
  if (relative === null) {
    return null
  }
  return relative ? posix.join(root, relative) : root
}

/** Closes in their pods the shells of one workspace; a sleeping pod has none left to close. */
export async function closePodShellsOf(
  deps: {
    mappings: PodTerminalMappings
    transport: PodTerminalTransport
    target(instanceId: string): { environment: string; down: boolean } | undefined
  },
  anchorWorktreeId: string
): Promise<PodTerminalMapping[]> {
  const mine = deps.mappings
    .list()
    .filter((mapping) => mapping.anchorWorktreeId === anchorWorktreeId)
  for (const { ptyId, instanceId, handle } of mine) {
    const target = deps.target(instanceId)
    if (handle && target && !target.down) {
      await deps.transport
        .call(target.environment, 'terminal.close', { terminal: handle })
        .catch((error: unknown) => console.warn('[pod-terminal] shell not closed', ptyId, error))
    }
  }
  return mine
}
