import {
  WRITE_ACCEPTED,
  writeRefused,
  writeUnverifiable,
  type WriteSettlement
} from '../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import type { PtyDataEvent } from '../pty/events'
import type { PtyProcessInfo } from '../pty/process-info'
import { paneIncarnation, type PodTerminalMappings } from './pod-terminal-mappings'

type ExitEvent = { id: string; code: number; hostLost?: true }

/** The provider calls a pod shell answers without asking the pod. Its folders and processes are not
 *  this server's, so nothing here reads them. */
export abstract class PodPtySurface {
  private readonly dataListeners = new Set<(payload: PtyDataEvent) => void>()
  private readonly exitListeners = new Set<(payload: ExitEvent) => void>()

  constructor(private readonly shells: PodTerminalMappings) {}

  onData(callback: (payload: PtyDataEvent) => void): () => void {
    this.dataListeners.add(callback)
    return () => this.dataListeners.delete(callback)
  }

  onExit(callback: (payload: ExitEvent) => void): () => void {
    this.exitListeners.add(callback)
    return () => this.exitListeners.delete(callback)
  }

  onReplay(): () => void {
    return () => {}
  }

  hasPty = (ptyId: string): boolean => this.shells.get(ptyId) !== undefined

  probePtyLiveness = async (ptyId: string): Promise<boolean> => this.hasPty(ptyId)

  /** The pod, with its ticket and role, a shell runs in. */
  podOf = (ptyId: string): string | undefined => this.shells.get(ptyId)?.instanceId

  async listProcesses(opts?: { ptyIds?: readonly string[] }): Promise<PtyProcessInfo[]> {
    return this.shells
      .list()
      .filter((mapping) => !opts?.ptyIds || opts.ptyIds.includes(mapping.ptyId))
      .map((mapping) => ({
        id: mapping.ptyId,
        cwd: '',
        title: '',
        worktreeId: mapping.anchorWorktreeId,
        // Without it a restarted server cannot tie the shell back to its pane.
        incarnationId: paneIncarnation(mapping)
      }))
  }

  getCwd = async (): Promise<string> => ''
  getInitialCwd = async (): Promise<string> => ''
  sendSignal = async (): Promise<void> => {}
  clearBuffer = async (): Promise<void> => {}
  resetInputModes = async (): Promise<void> => {}
  acknowledgeDataEvent = (): void => {}
  serialize = async (): Promise<string> => ''
  revive = async (): Promise<void> => {}
  getDefaultShell = async (): Promise<string> => ''
  getProfiles = async (): Promise<{ name: string; path: string }[]> => []

  protected abstract send(ptyId: string, data: string): Promise<void>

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

  protected emitData(payload: PtyDataEvent): void {
    for (const listener of this.dataListeners) {
      listener(payload)
    }
  }

  protected emitExit(payload: ExitEvent): void {
    for (const listener of this.exitListeners) {
      listener(payload)
    }
  }
}
