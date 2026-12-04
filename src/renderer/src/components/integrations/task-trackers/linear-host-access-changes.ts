import { useAppStore } from '@/store/index'
import { getInflightStatusRequest } from '@/store/slices/linear/linear-slice-request-state'
import {
  acknowledgeLinearAccount,
  removeLinearAccountWorkspaces
} from '@/store/slices/linear/linear-slice-status-actions'
import type { LinearReadScope } from '@/store/slices/linear/linear-slice-scope'
import { getEnvironmentRuntimeContextKey } from '@/runtime/hosts/observations/provider-runtime-context'
import { forgetLinearStatusReadsUnderWay } from '@/runtime/linear/runtime-linear-client'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import type { LinearViewer, LinearWorkspace } from '../../../../../shared/linear/workspace-types'
import {
  linearHostWritePin,
  type LinearHostWritePin
} from '@/runtime/linear/runtime-linear-account-client'

/** What the host answered: an account added or re-filed, a workspace removed, or (neither) a key
 *  the provider refused and the host dropped. */
export type AccessChange = {
  added?: { viewer: LinearViewer; workspace?: LinearWorkspace }
  removedWorkspaceId?: string
}
// A write may finish after its card was replaced (a host switch and back); whichever card shows
// that host then applies the change.
export const accessChangeListeners = new Map<string, Set<(change: AccessChange) => void>>()

/** A picked-host change is sent to that host by name, never through the store's default-host
 *  actions: the default may have moved since the card was drawn. The host's answer is then applied
 *  to the store's copy when that copy is this host's, as the store's own actions apply theirs. */
export function announceLinearAccessChange(
  hostKey: string,
  target: RuntimeClientTarget,
  change: AccessChange = {}
): void {
  forgetLinearStatusReadsUnderWay(target)
  accessChangeListeners.get(hostKey)?.forEach((listener) => listener(change))
  const environmentId = target.kind === 'environment' ? target.environmentId : null
  const hostContextKey = getEnvironmentRuntimeContextKey(environmentId)
  const store = useAppStore
  if (store.getState().linearStatusContextKey !== hostContextKey) {
    // A store read of this host still on its way may predate the change.
    if (getInflightStatusRequest()?.contextKey === hostContextKey) {
      void store.getState().checkLinearConnection(true)
    }
    return
  }
  const scope: LinearReadScope = {
    settings: target,
    contextKey: hostContextKey,
    runtimeContextKey: hostContextKey,
    cachePrefix: null,
    explicitSource: true,
    isCurrentRuntime: () => getEnvironmentRuntimeContextKey(environmentId) === hostContextKey
  }
  if (change.added) {
    acknowledgeLinearAccount(
      store.setState,
      store.getState,
      scope,
      change.added.viewer,
      change.added.workspace
    )
  } else if (change.removedWorkspaceId !== undefined && store.getState().linearStatus.workspaces) {
    removeLinearAccountWorkspaces(store.setState, store.getState, scope, [
      change.removedWorkspaceId
    ])
  } else {
    void store.getState().checkLinearConnection(true)
  }
}

// As in the store's own actions, only the change started last on a host applies its answer: a test
// whose reply arrives after a later disconnect must not put the workspace back.
const latestChangeByHost = new Map<string, number>()

/** `latest()` is asked once, when the change settles; the host's entry goes with its last change. */
export function beginLinearHostChange(hostKey: string): () => boolean {
  const started = (latestChangeByHost.get(hostKey) ?? 0) + 1
  latestChangeByHost.set(hostKey, started)
  return () => {
    const latest = latestChangeByHost.get(hostKey) === started
    if (latest) {
      latestChangeByHost.delete(hostKey)
    }
    return latest
  }
}

export type WriteAdmission = { pin?: LinearHostWritePin } | 'unsupported' | 'unreachable'

/** Checked right before each change or test against what the card last learned from the host
 *  (re-read whenever contact is regained); the host itself refuses a caller it does not accept. */
export function admitLinearWrite(
  environmentId: string | null,
  host: { reachable: boolean; acceptsWrites: boolean }
): WriteAdmission {
  if (!host.reachable) {
    return 'unreachable'
  }
  if (!host.acceptsWrites) {
    return 'unsupported'
  }
  return environmentId ? { pin: linearHostWritePin(environmentId) } : {}
}
