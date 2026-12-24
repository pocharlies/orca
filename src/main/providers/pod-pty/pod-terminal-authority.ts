import { AsyncLocalStorage } from 'node:async_hooks'

/** Who a pod terminal call acts for, set from the transport by the RPC layer. */
export type PodTerminalGrant = { caller: 'desktop' | 'paired' | 'mobile'; deviceId: string | null }

// The PTY provider cannot tell who calls it, so it denies whatever carries no grant.
const grants = new AsyncLocalStorage<PodTerminalGrant>()

export function withPodTerminalGrant<T>(grant: PodTerminalGrant, work: () => T): T {
  return grants.run(grant, work)
}

export function podTerminalGrant(): PodTerminalGrant | null {
  return grants.getStore() ?? null
}

/** One line per event in the daemon's log. Never commands or output: they would capture secrets. */
export function auditPodTerminal(
  event: 'open' | 'attach' | 'close' | 'refused',
  facts: { pod?: string; ptyId?: string; reason?: string }
): void {
  const grant = podTerminalGrant()
  const who = grant ? `${grant.caller} device=${grant.deviceId ?? '-'}` : 'none device=-'
  const extra = facts.reason ? ` reason="${facts.reason}"` : ''
  console.log(
    `[pod-terminal] ${new Date().toISOString()} ${event} caller=${who} pod=${facts.pod ?? '-'} pty=${facts.ptyId ?? '-'}${extra}`
  )
}
