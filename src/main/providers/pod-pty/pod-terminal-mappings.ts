import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { PTY_SESSION_ID_SEPARATOR } from '../../../shared/terminal/pty/lifecycle/pty-session-id-format'
import { writeFileAtomically } from '../../filesystem/atomic-file-publication'

const FILE = 'pod-terminals.json'

const MappingSchema = lazyZodSchema(() =>
  z.object({
    ptyId: z.string().min(1),
    instanceId: z.string().min(1),
    anchorWorktreeId: z.string().min(1),
    /** Sent with the create, so a retry never starts a second shell in the pod. */
    clientMutationId: z.string().min(1),
    /** Absent until the pod answered the create. */
    handle: z.string().min(1).optional(),
    incarnationId: z.string().min(1).optional(),
    /** The first shell's: what the pane's saved layout keeps, whatever shell runs in it now. */
    paneIncarnationId: z.string().min(1).optional(),
    /** The folder it opened in, for the shell that replaces one lost to sleep. */
    cwd: z.string().min(1).optional(),
    /** Its pod sleeps: the next keystroke opens a new shell. */
    slept: z.boolean().optional()
  })
)

export type PodTerminalMapping = z.infer<typeof MappingSchema>

/** A pod shell's local id says so itself, so a lost map never turns it into a shell here. */
export const paneIncarnation = (mapping: PodTerminalMapping): string | undefined =>
  mapping.paneIncarnationId ?? mapping.incarnationId

export function mintPodPtyId(worktreeId: string): string {
  return `${worktreeId}${PTY_SESSION_ID_SEPARATOR}pod-${randomBytes(4).toString('hex')}`
}

export function isPodPtyId(ptyId: string): boolean {
  return /@@pod-[0-9a-f]{8}$/.test(ptyId)
}

/** Which local PTY ids are shells in a pod. Kept on disk: the app reattaches after a restart. */
export class PodTerminalMappings {
  private byPty: Map<string, PodTerminalMapping> | null = null

  /** Asked on first use: the app has no data folder yet when the listeners are wired. */
  constructor(private readonly userDataPath: () => string | null) {}

  get(ptyId: string): PodTerminalMapping | undefined {
    return this.load().get(ptyId)
  }

  list(): PodTerminalMapping[] {
    return [...this.load().values()]
  }

  save(mapping: PodTerminalMapping): void {
    this.load().set(mapping.ptyId, mapping)
    this.write()
  }

  delete(ptyId: string): void {
    if (this.load().delete(ptyId)) {
      this.write()
    }
  }

  private load(): Map<string, PodTerminalMapping> {
    if (this.byPty) {
      return this.byPty
    }
    const folder = this.userDataPath()
    if (!folder) {
      return new Map()
    }
    let rows: PodTerminalMapping[] = []
    try {
      rows = z.array(MappingSchema).parse(JSON.parse(readFileSync(join(folder, FILE), 'utf8')))
    } catch (error) {
      // An unreadable map must not be overwritten: its ids would start shells on this server.
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error
      }
    }
    this.byPty = new Map(rows.map((row) => [row.ptyId, row]))
    return this.byPty
  }

  private write(): void {
    const folder = this.userDataPath()
    if (!folder) {
      throw new Error('No data folder to keep pod terminals in.')
    }
    writeFileAtomically(join(folder, FILE), JSON.stringify([...this.load().values()]), {
      mode: 0o600
    })
  }
}
