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

/** The shells this server follows, one stream each, reconnected by what a person does next and
 *  never by a timer. */
export class PodShellStreams {
  private readonly open = new Map<string, () => void>()

  constructor(
    private readonly transport: PodTerminalTransport,
    private readonly on: {
      data: (ptyId: string, data: string) => void
      gone: (ptyId: string) => void
      size: (ptyId: string) => { cols: number; rows: number } | undefined
    }
  ) {}

  has(ptyId: string): boolean {
    return this.open.has(ptyId)
  }

  drop(ptyId: string): void {
    this.open.get(ptyId)?.()
    this.open.delete(ptyId)
  }

  follow(mapping: PodTerminalMapping, environment: string): void {
    const { ptyId } = mapping
    if (this.open.has(ptyId) || !mapping.handle) {
      return
    }
    const drop = (): void => this.drop(ptyId)
    const size = this.on.size(ptyId) ?? { cols: 80, rows: 24 }
    this.open.set(
      ptyId,
      followPodShell(this.transport, environment, mapping, size, {
        data: (data) => this.on.data(ptyId, data),
        ended: () => {
          drop()
          void podShellAlive(this.transport, environment, mapping)
            .then((alive) => {
              if (!alive) {
                this.on.gone(ptyId)
              }
            })
            .catch((error: unknown) => console.warn('[pod-terminal] state unknown', ptyId, error))
        },
        dropped: drop
      })
    )
  }
}

/** One shell's output, read as text. The screen arrives first, then what it prints. */
function followPodShell(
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
