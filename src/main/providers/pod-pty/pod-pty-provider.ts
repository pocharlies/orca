import { getAppEnvironment, hasAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import { currentPodRoutes } from '../../runtime/pod-sessions/pod-session-routes'
import { PodPtyAdapter } from './pod-pty-adapter'
import { podTerminalGrant } from './pod-terminal-authority'
import { isPodPtyId, mintPodPtyId, PodTerminalMappings } from './pod-terminal-mappings'
import type { PodTerminalTransport } from './pod-terminal-stream'

const CALL_TIMEOUT_MS = 60_000
/** Refusals that prove the pod's Orca no longer has the shell. */
const GONE = /terminal_handle_stale|terminal_gone|terminal_exited|selector_not_found|not_found/

/** What the pod's release does when a person closes a shell; set by the pod session service. */
let onClosed: (instanceId: string) => void = () => {}

export function onPodTerminalClosed(listener: (instanceId: string) => void): void {
  onClosed = listener
}

let onUsed: (instanceId: string) => void = () => {}

export function onPodTerminalUsed(listener: (instanceId: string) => void): void {
  onUsed = listener
}

let onWake: ((instanceId: string) => Promise<void>) | null = null

export function setPodTerminalWake(wake: (instanceId: string) => Promise<void>): void {
  onWake = wake
}

const transport: PodTerminalTransport = {
  call: async (environment, method, params) => {
    const { createOrchestrationEnvironmentTransport } =
      await import('../../ipc/runtime-environments/requests/orchestration-environment-transport')
    const response = await createOrchestrationEnvironmentTransport().call(
      environment,
      method,
      params,
      CALL_TIMEOUT_MS
    )
    if (response.ok) {
      return response.result
    }
    const error = new Error(response.error.message)
    if (GONE.test(response.error.code)) {
      error.name = 'PodTerminalRefused'
    }
    throw error
  },
  subscribe: (environment, method, params, onResult, onDrop) => {
    let closed = false
    let close = (): void => {}
    const drop = (): void => {
      if (!closed) {
        closed = true
        close()
        onDrop()
      }
    }
    void import('../../ipc/runtime-environments/requests/runtime-environment-transport-routing')
      .then(({ subscribeRuntimeEnvironment }) =>
        subscribeRuntimeEnvironment(
          getAppEnvironment().getPath('userData'),
          environment,
          method,
          params,
          CALL_TIMEOUT_MS,
          {
            onEvent: (event) => {
              if (closed) {
                return
              }
              if (event.type === 'response' && event.response.ok) {
                onResult(event.response.result)
              } else if (event.type !== 'binary') {
                drop()
              }
            },
            onClose: drop
          }
        )
      )
      .then((subscription) => {
        if (closed) {
          subscription.close()
        } else {
          close = () => subscription.close()
        }
      })
      .catch((error: unknown) => {
        console.warn(`[pod-terminal] no stream from ${environment}`, error)
        drop()
      })
    return () => {
      closed = true
      close()
    }
  }
}

let adapter: PodPtyAdapter | null = null

export function podPtyProvider(): PodPtyAdapter {
  adapter ??= new PodPtyAdapter({
    mappings: new PodTerminalMappings(() =>
      hasAppEnvironment() ? getAppEnvironment().getPath('userData') : null
    ),
    transport,
    targets: (anchor) => currentPodRoutes().filter((route) => route.anchorWorktreeId === anchor),
    target: (instanceId) => currentPodRoutes().find((route) => route.instanceId === instanceId),
    wake: (instanceId) => {
      if (!onWake) {
        throw new Error('The pod cannot be woken yet. Try again.')
      }
      return onWake(instanceId)
    },
    closed: (instanceId) => onClosed(instanceId),
    used: (instanceId) => onUsed(instanceId)
  })
  return adapter
}

/** Whether a terminal here could be a pod's: the window's own path, which names no caller, takes none. */
export function isPodTerminalPlace(worktreeId?: string, sessionId?: string): boolean {
  return (
    (sessionId !== undefined && isPodPtyId(sessionId)) ||
    currentPodRoutes().some((route) => route.anchorWorktreeId === worktreeId)
  )
}

/** The pod id a new or restored terminal must use, or null when it is a shell of this server.
 *  A pane restored from before the workspace had a pod stays where it was. */
export function podSpawnSessionId(
  worktreeId: string | undefined,
  sessionId: string | undefined,
  isNewSession?: boolean
): string | null {
  if (sessionId !== undefined && isPodPtyId(sessionId)) {
    return sessionId
  }
  const routes = currentPodRoutes().filter((route) => route.anchorWorktreeId === worktreeId)
  if (!worktreeId || routes.length === 0) {
    return null
  }
  // A shared workspace is the user's own: what no person asked for keeps running here.
  if (!podTerminalGrant() && routes.every((route) => !route.podOnly)) {
    return null
  }
  if (sessionId !== undefined && !isNewSession) {
    // On a pod's own workspace nothing runs here, not even an old pane.
    if (routes.some((route) => route.podOnly)) {
      throw new Error('This workspace stands for a ticket pod. Open a new terminal.')
    }
    return null
  }
  return mintPodPtyId(worktreeId)
}

/** Follows a shell again for the person now looking at it; the pane shows what it holds. */
export function rejoinPodShell(ptyId: string): void {
  void podPtyProvider()
    .rejoin(ptyId)
    .catch((error: unknown) => console.warn('[pod-terminal] not rejoined', ptyId, error))
}
