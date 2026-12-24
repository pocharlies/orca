import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { IPtyProvider, PtySpawnOptions } from '../pty/provider-contract'
import type { PtySpawnResult } from '../pty/spawn-result'
import { PodPtySurface } from './pod-pty-surface'
import { closePodShellsOf, openPodShell, podCwd, type PodShellPlace } from './pod-terminal-shell'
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
  /** A person opened a shell or typed in one. */
  used: (instanceId: string) => void
}

const Inspected = lazyZodSchema(() =>
  z.object({
    foregroundProcess: z.string().nullish(),
    hasChildProcesses: z.boolean().optional()
  })
)

const ASLEEP = '\r\n[El pod duerme: escribe para abrir un shell nuevo]\r\n'
const WAKING = '\r\n[El pod está encendiendo: lo que escribas ahora se descarta]\r\n'

/** Shells that run in a ticket pod and look local to every client. Never starts a process here. */
export class PodPtyAdapter extends PodPtySurface implements IPtyProvider {
  private readonly streams = new Map<string, () => void>()
  private readonly writes = new Map<string, Promise<void>>()
  private readonly waking = new Set<string>()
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
    if (known?.slept) {
      this.sizes.set(ptyId, size)
      return this.asleep(ptyId)
    }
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
    const cwd = podCwd(anchor, opts.cwd, target.projectRoot)
    if (cwd === null) {
      throw this.refuse('A pod terminal can only start inside its workspace.', { ptyId })
    }
    // Returns at once on a pod that is up; waits out one being suspended.
    await this.deps.wake(target.instanceId)
    this.sizes.set(ptyId, size)
    const mapping = await this.createShell(
      { ptyId, instanceId: target.instanceId, anchorWorktreeId: anchor, cwd },
      target
    )
    return { id: ptyId, incarnationId: mapping.incarnationId }
  }

  private async createShell(
    place: PodShellPlace,
    target: PodTerminalTarget
  ): Promise<PodTerminalMapping> {
    const mapping = await openPodShell(this.deps, place, target)
    this.deps.used(mapping.instanceId)
    // After this returns, so the runtime knows the id before its first bytes.
    setImmediate(() => this.follow(mapping, target.environment))
    return mapping
  }

  private asleep(ptyId: string): PtySpawnResult {
    setImmediate(() => this.emitData({ id: ptyId, data: ASLEEP }))
    return { id: ptyId, isReattach: true }
  }

  /** The pod is woken and the pane gets a new shell in the folder the old one opened in. */
  private async reopen(ptyId: string): Promise<void> {
    const slept = this.deps.mappings.get(ptyId)
    if (slept) {
      await this.deps.wake(slept.instanceId)
    }
    const target = slept && this.deps.target(slept.instanceId)
    if (!slept || !target) {
      throw this.refuse('That terminal no longer exists in the pod. Open a new one.', { ptyId })
    }
    await this.createShell(slept, target)
  }

  async attach(ptyId: string): Promise<PtySpawnResult> {
    this.authorize({ ptyId })
    if (this.deps.mappings.get(ptyId)?.slept) {
      return this.asleep(ptyId)
    }
    const { mapping, target } = this.reach(ptyId)
    if (!(await podShellAlive(this.deps.transport, target.environment, mapping))) {
      this.gone(ptyId, {})
      throw this.refuse('That terminal ended. Open a new one.', { ptyId })
    }
    auditPodTerminal('attach', { pod: target.instanceId, ptyId })
    this.follow(mapping, target.environment)
    return { id: ptyId, isReattach: true, incarnationId: mapping.incarnationId }
  }

  resize(ptyId: string, cols: number, rows: number): void {
    try {
      this.authorize({ ptyId })
      // Kept even asleep: the next shell opens at this size.
      this.sizes.set(ptyId, { cols, rows })
      const { mapping, target } = this.reach(ptyId)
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

  /** The workspace is being removed: its shells close whoever removes it, showing them nothing. */
  async closeWorkspace(anchorWorktreeId: string): Promise<void> {
    for (const { ptyId, instanceId } of await closePodShellsOf(this.deps, anchorWorktreeId)) {
      auditPodTerminal('close', { pod: instanceId, ptyId, reason: 'workspace removed' })
      this.gone(ptyId, {})
      this.deps.closed(instanceId)
    }
  }

  /** The pod was suspended or destroyed: its shells ended with it, their panes stay. Asleep for
   *  lack of use, a pane keeps its place and gets a new shell when someone types in it. */
  forgetPod(instanceId: string, idle = false): void {
    for (const mapping of this.deps.mappings.list()) {
      if (mapping.instanceId !== instanceId) {
        continue
      }
      if (!idle) {
        this.gone(mapping.ptyId, { hostLost: true })
        continue
      }
      const { handle: _handle, incarnationId: _incarnation, ...kept } = mapping
      this.streams.get(mapping.ptyId)?.()
      this.streams.delete(mapping.ptyId)
      this.writes.delete(mapping.ptyId)
      this.deps.mappings.save({ ...kept, slept: true })
      this.emitData({ id: mapping.ptyId, data: ASLEEP })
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

  protected send(ptyId: string, data: string): Promise<void> {
    this.authorize({ ptyId })
    // What is typed while the pod starts is dropped: half a command must not run in the new shell.
    if (this.waking.has(ptyId)) {
      return Promise.resolve()
    }
    if (this.deps.mappings.get(ptyId)?.slept) {
      this.waking.add(ptyId)
      this.emitData({ id: ptyId, data: WAKING })
      return this.reopen(ptyId).finally(() => this.waking.delete(ptyId))
    }
    const { mapping, target } = this.reach(ptyId)
    this.deps.used(mapping.instanceId)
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
}
