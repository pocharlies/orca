import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { relativePathInsideRoot } from '../../../shared/file-access/cross-platform-path'
import { splitWorktreeIdForFilesystem } from '../../../shared/worktree/id'
import {
  WRITE_ACCEPTED,
  writeRefused,
  writeUnverifiable,
  type WriteSettlement
} from '../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import type { IPtyProvider, PtySpawnOptions } from '../pty/provider-contract'
import type { PtySpawnResult } from '../pty/spawn-result'
import { PodPtySurface } from './pod-pty-surface'
import { auditPodTerminal, podTerminalGrant } from './pod-terminal-authority'
import {
  isPodPtyId,
  type PodTerminalMapping,
  type PodTerminalMappings
} from './pod-terminal-mappings'
import {
  followPodShell,
  podShellAlive,
  viewerId,
  type PodTerminalTransport
} from './pod-terminal-stream'

export type PodTerminalTarget = {
  instanceId: string
  environment: string
  podWorktreeId: string
  projectRoot: string
  down: boolean
}

export type PodPtyDeps = {
  mappings: PodTerminalMappings
  transport: PodTerminalTransport
  /** The pods a local workspace stands for. */
  targets: (anchorWorktreeId: string) => PodTerminalTarget[]
  target: (instanceId: string) => PodTerminalTarget | undefined
  wake: (instanceId: string) => Promise<void>
  /** A person closed a shell: the pod may have nothing left to do. */
  closed: (instanceId: string) => void
}

const Created = lazyZodSchema(() =>
  z.object({
    terminal: z.object({ handle: z.string().min(1), incarnationId: z.string().nullish() })
  })
)

const Inspected = lazyZodSchema(() =>
  z.object({
    foregroundProcess: z.string().nullish(),
    hasChildProcesses: z.boolean().optional()
  })
)

/** Shells that run in a ticket pod and look local to every client. Never starts a process here. */
export class PodPtyAdapter extends PodPtySurface implements IPtyProvider {
  private readonly streams = new Map<string, () => void>()
  private readonly writes = new Map<string, Promise<void>>()
  private readonly sizes = new Map<string, { cols: number; rows: number }>()

  constructor(private readonly deps: PodPtyDeps) {
    super(deps.mappings)
  }

  async spawn(opts: PtySpawnOptions): Promise<PtySpawnResult> {
    const ptyId = opts.sessionId ?? ''
    this.authorize({ ptyId })
    if (
      opts.command ||
      opts.launchAgent ||
      opts.agentSessionEnsure ||
      opts.agentSessionCreateOperationId
    ) {
      throw this.refuse('Agents on a ticket pod run from its chat, not from a terminal.', { ptyId })
    }
    if (!isPodPtyId(ptyId)) {
      throw this.refuse('This terminal is not one of the ticket pod.', { ptyId })
    }
    const size = { cols: opts.cols, rows: opts.rows }
    const known = this.deps.mappings.get(ptyId)
    if (known) {
      const result = await this.attach(ptyId)
      this.resize(ptyId, size.cols, size.rows)
      return result
    }
    // A restored pane whose map is gone must not quietly become another shell.
    if (opts.attachOnly || opts.isNewSession !== true) {
      throw this.refuse('That terminal no longer exists in the pod. Open a new one.', { ptyId })
    }
    const anchor = opts.worktreeId ?? ''
    const [target, other] = this.deps.targets(anchor)
    if (!target || other) {
      const reason = target
        ? 'This workspace has several pods: open the terminal from a ticket workspace.'
        : 'This workspace has no ticket pod.'
      throw this.refuse(reason, { ptyId })
    }
    const cwd = this.podCwd(anchor, opts.cwd, target.projectRoot, ptyId)
    // Returns at once on a pod that is up; waits out one being suspended.
    await this.deps.wake(target.instanceId)
    const mapping: PodTerminalMapping = {
      ptyId,
      instanceId: target.instanceId,
      anchorWorktreeId: anchor,
      clientMutationId: randomUUID()
    }
    this.deps.mappings.save(mapping)
    try {
      const { terminal } = Created.parse(
        await this.deps.transport.call(target.environment, 'terminal.create', {
          worktree: `id:${target.podWorktreeId}`,
          cwd,
          clientMutationId: mapping.clientMutationId,
          presentation: 'background'
        })
      )
      mapping.handle = terminal.handle
      mapping.incarnationId = terminal.incarnationId ?? undefined
      this.deps.mappings.save(mapping)
    } catch (error) {
      this.deps.mappings.delete(ptyId)
      throw error
    }
    auditPodTerminal('open', { pod: target.instanceId, ptyId })
    this.sizes.set(ptyId, size)
    // After this returns, so the runtime knows the id before its first bytes.
    setImmediate(() => this.follow(mapping, target.environment))
    return { id: ptyId, incarnationId: mapping.incarnationId }
  }

  async attach(ptyId: string): Promise<PtySpawnResult> {
    const { mapping, target } = this.reach(ptyId)
    if (!(await podShellAlive(this.deps.transport, target.environment, mapping))) {
      this.gone(ptyId, {})
      throw this.refuse('That terminal ended. Open a new one.', { ptyId })
    }
    auditPodTerminal('attach', { pod: target.instanceId, ptyId })
    this.follow(mapping, target.environment)
    return { id: ptyId, isReattach: true, incarnationId: mapping.incarnationId }
  }

  write(ptyId: string, data: string): boolean {
    try {
      void this.send(ptyId, data).catch((error: unknown) =>
        console.warn('[pod-terminal] input not delivered', ptyId, error)
      )
      return true
    } catch {
      return false
    }
  }

  writeWithSettlement(ptyId: string, data: string): WriteSettlement | Promise<WriteSettlement> {
    let sent: Promise<void>
    try {
      sent = this.send(ptyId, data)
    } catch {
      return writeRefused('provider_refused_write')
    }
    return sent.then(
      () => WRITE_ACCEPTED,
      () => writeUnverifiable('transport_settlement_lost', true)
    )
  }

  resize(ptyId: string, cols: number, rows: number): void {
    try {
      const { mapping, target } = this.reach(ptyId)
      this.sizes.set(ptyId, { cols, rows })
      this.follow(mapping, target.environment)
      void this.deps.transport
        .call(target.environment, 'terminal.updateViewport', {
          terminal: mapping.handle,
          client: { id: viewerId(ptyId), type: 'desktop' },
          viewport: { cols, rows }
        })
        .catch((error: unknown) => console.warn('[pod-terminal] resize failed', ptyId, error))
    } catch {
      // Refused and already audited; a resize has nobody to tell.
    }
  }

  async shutdown(ptyId: string): Promise<void> {
    this.authorize({ ptyId })
    const mapping = this.deps.mappings.get(ptyId)
    const target = mapping && this.deps.target(mapping.instanceId)
    // A sleeping pod has no shell left to close.
    if (mapping?.handle && target && !target.down) {
      await this.deps.transport
        .call(target.environment, 'terminal.close', { terminal: mapping.handle })
        .catch((error: unknown) => {
          if (!(error instanceof Error && error.name === 'PodTerminalRefused')) {
            throw error
          }
        })
    }
    auditPodTerminal('close', { pod: mapping?.instanceId, ptyId })
    this.gone(ptyId, {})
    if (mapping) {
      this.deps.closed(mapping.instanceId)
    }
  }

  /** The pod was suspended or destroyed: its shells ended with it, their panes stay. */
  forgetPod(instanceId: string): void {
    for (const mapping of this.deps.mappings.list()) {
      if (mapping.instanceId === instanceId) {
        this.gone(mapping.ptyId, { hostLost: true })
      }
    }
  }

  async hasChildProcesses(ptyId: string): Promise<boolean> {
    return (await this.inspect(ptyId))?.hasChildProcesses ?? false
  }

  async getForegroundProcess(ptyId: string): Promise<string | null> {
    return (await this.inspect(ptyId))?.foregroundProcess ?? null
  }

  private authorize(facts: { ptyId: string }): void {
    if (!podTerminalGrant()) {
      throw this.refuse('Only a person, from an Orca app, can use a ticket pod terminal.', facts)
    }
  }

  private refuse(reason: string, facts: { ptyId: string }): Error {
    auditPodTerminal('refused', { ...facts, reason })
    return new Error(reason)
  }

  private reach(ptyId: string): { mapping: PodTerminalMapping; target: PodTerminalTarget } {
    this.authorize({ ptyId })
    const mapping = this.deps.mappings.get(ptyId)
    const target = mapping && this.deps.target(mapping.instanceId)
    if (!mapping?.handle || !target) {
      throw this.refuse('That terminal no longer exists in the pod. Open a new one.', { ptyId })
    }
    // Restoring a pane must not wake a pod: opening a new terminal does.
    if (target.down) {
      throw this.refuse('The pod is asleep. Open a new terminal to wake it.', { ptyId })
    }
    return { mapping, target }
  }

  private send(ptyId: string, data: string): Promise<void> {
    const { mapping, target } = this.reach(ptyId)
    this.follow(mapping, target.environment)
    const send = async (): Promise<void> => {
      await this.deps.transport.call(target.environment, 'terminal.send', {
        terminal: mapping.handle,
        text: data
      })
    }
    // One at a time: keys must reach the shell in the order they were typed.
    const next = (this.writes.get(ptyId) ?? Promise.resolve()).then(send, send)
    this.writes.set(ptyId, next)
    return next
  }

  private async inspect(ptyId: string): Promise<z.infer<typeof Inspected> | null> {
    try {
      const { mapping, target } = this.reach(ptyId)
      const answer = await this.deps.transport.call(target.environment, 'terminal.inspectProcess', {
        terminal: mapping.handle
      })
      return Inspected.parse(answer)
    } catch {
      return null
    }
  }

  /** Reconnects on the next thing a person does, never on a timer. */
  private follow(mapping: PodTerminalMapping, environment: string): void {
    const { ptyId } = mapping
    if (this.streams.has(ptyId) || !mapping.handle) {
      return
    }
    const drop = (): void => {
      this.streams.get(ptyId)?.()
      this.streams.delete(ptyId)
    }
    const size = this.sizes.get(ptyId) ?? { cols: 80, rows: 24 }
    this.streams.set(
      ptyId,
      followPodShell(this.deps.transport, environment, mapping, size, {
        data: (data) => {
          this.emitData({ id: ptyId, data })
        },
        ended: () => {
          drop()
          void podShellAlive(this.deps.transport, environment, mapping)
            .then((alive) => {
              if (!alive) {
                this.gone(ptyId, {})
              }
            })
            .catch((error: unknown) => console.warn('[pod-terminal] state unknown', ptyId, error))
        },
        dropped: drop
      })
    )
  }

  private gone(ptyId: string, how: { hostLost?: true }): void {
    this.streams.get(ptyId)?.()
    this.streams.delete(ptyId)
    this.writes.delete(ptyId)
    this.sizes.delete(ptyId)
    this.deps.mappings.delete(ptyId)
    this.emitExit({ id: ptyId, code: 0, ...how })
  }

  /** The same folder inside the pod; anything outside the workspace is refused. */
  private podCwd(anchor: string, cwd: string | undefined, root: string, ptyId: string): string {
    const local = splitWorktreeIdForFilesystem(anchor)?.worktreePath
    const relative = !cwd ? '' : local ? relativePathInsideRoot(local, cwd) : null
    if (relative === null) {
      throw this.refuse('A pod terminal can only start inside its workspace.', { ptyId })
    }
    return relative ? posix.join(root, relative) : root
  }
}
