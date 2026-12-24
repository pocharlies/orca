import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { PodTerminalMapping } from './pod-terminal-mappings'

/** The pod's Orca as a pod terminal uses it. */
export type PodTerminalTransport = {
  call: (environment: string, method: string, params: unknown) => Promise<unknown>
  /** `onDrop` means the connection went, not the shell. */
  subscribe: (
    environment: string,
    method: string,
    params: unknown,
    onResult: (result: unknown) => void,
    onDrop: () => void
  ) => () => void
}

const StreamEvent = lazyZodSchema(() =>
  z.object({
    type: z.string(),
    serialized: z.string().optional(),
    chunk: z.string().optional()
  })
)

const Shown = lazyZodSchema(() =>
  z.object({
    terminal: z.object({
      connected: z.boolean(),
      incarnationId: z.string().nullish()
    })
  })
)

/** True only while the pod answers that this very shell is still running. */
export async function podShellAlive(
  transport: PodTerminalTransport,
  environment: string,
  mapping: PodTerminalMapping
): Promise<boolean> {
  try {
    const { terminal } = Shown.parse(
      await transport.call(environment, 'terminal.show', { terminal: mapping.handle })
    )
    const same =
      !mapping.incarnationId ||
      !terminal.incarnationId ||
      terminal.incarnationId === mapping.incarnationId
    return terminal.connected && same
  } catch (error) {
    // Only the pod's own refusal proves the shell gone.
    if (error instanceof Error && error.name === 'PodTerminalRefused') {
      return false
    }
    throw error
  }
}

/** One shell's output, read as text. The screen arrives first, then what it prints. */
export function followPodShell(
  transport: PodTerminalTransport,
  environment: string,
  mapping: PodTerminalMapping,
  size: { cols: number; rows: number },
  on: { data: (data: string) => void; ended: () => void; dropped: () => void }
): () => void {
  return transport.subscribe(
    environment,
    'terminal.subscribe',
    {
      terminal: mapping.handle,
      client: { id: viewerId(mapping.ptyId), type: 'desktop' },
      viewport: size
    },
    (result) => {
      const event = StreamEvent.safeParse(result)
      if (!event.success) {
        return
      }
      const { type, serialized, chunk } = event.data
      if (type === 'scrollback' && serialized) {
        // Repaint from scratch: a reconnect replays what the pane may already show.
        on.data(`\x1bc${serialized}`)
      } else if (type === 'data' && chunk) {
        on.data(chunk)
      } else if (type === 'end') {
        on.ended()
      }
    },
    on.dropped
  )
}

export const viewerId = (ptyId: string): string => `orcad-${ptyId.slice(-12)}`
