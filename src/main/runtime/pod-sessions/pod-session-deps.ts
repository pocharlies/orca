import type { PodSessionWorker } from '../../../shared/remote-runtime/pod-sessions'
import type { OrcaVmRecipe } from '../../../shared/workspace-setup/orca-yaml-hook-types'
import type { PodWorkspaceRevision } from './pod-workspace-revision'

export type PodSessionDeps = {
  userDataPath: string
  showRepo(selector: string): Promise<{ id: string; path: string }>
  resolveRecipe(projectPath: string): Promise<OrcaVmRecipe | null>
  /** This Orca's pairings, keyed by the pod name. */
  environments: {
    has(name: string): Promise<boolean>
    pair(name: string, pairingCode: string): Promise<string>
  }
  /** Calls the Orca that runs in a pod; rejects when it does not answer. */
  call(
    environment: string,
    method: string,
    params: unknown,
    timeoutMs: number,
    /** A keyed write the pod replays, not repeats. */
    meta?: { orchestrationRequestId?: string; orchestrationContractVersion?: number }
  ): Promise<unknown>
  /** Workers this Orca dispatched to the pod. */
  workersOn(environment: string): Promise<PodSessionWorker[]>
  /** What a pod must check out to see a local workspace; throws when it cannot see it all. */
  workspaceRevision(worktreeId: string): Promise<PodWorkspaceRevision>
  /** The local workspace that stands in for a pod's, and the chat tabs it shows. */
  anchors: {
    ensure(repoId: string, name: string, current: string | undefined): Promise<string>
    setParent(worktreeId: string, parent: string): Promise<void>
    /** Whether a chat or agent of this id is this server's own, or it cannot tell. */
    hosts(sessionId: string): Promise<boolean>
    showChat(worktreeId: string, sessionId: string): Promise<void>
    hideChat(worktreeId: string, sessionId: string): Promise<void>
  }
  wait(ms: number): Promise<void>
  /** Something a person or a caller did in the pod. */
  used?: (instanceId: string) => void
  /** The pod was suspended: its shells ended with it; asleep for lack of use, they come back. */
  shellsEnded?(instanceId: string, idle: boolean): void
}
