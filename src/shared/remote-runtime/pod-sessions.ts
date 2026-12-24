type PodSessionErrorCode =
  | 'pod_repo_without_recipe'
  | 'pod_role_without_jira_account'
  | 'pod_no_capacity'
  | 'pod_start_failed'
  | 'pod_prerequisite_missing'
  | 'pod_unreachable'
  | 'pod_caller_not_local'

/** A recipe's output can carry the pod's pairing offer, which would give control of its Orca. */
export function withoutPairingOffer(text: string): string {
  return text.replaceAll(/orca(?::\/\/|%3A%2F%2F)pair\S*/gi, 'orca://pair[redacted]')
}

export class PodSessionError extends Error {
  /** The code the pod's Orca refused with, when it answered. */
  remoteCode?: string

  constructor(
    readonly code: PodSessionErrorCode,
    message: string
  ) {
    super(withoutPairingOffer(message))
    this.name = 'PodSessionError'
  }
}

/** A ticket pod's instance id is `<ticket>-<role>`, so its pod name is the one `orca-pod.sh` gives. */
export const POD_SESSION_INSTANCE_ID = /^([A-Z][A-Z0-9]*-\d+)-([a-z][a-z0-9-]*)$/

/** The recipe's stderr is the only place it says why it refused. */
export function classifyPodRecipeFailure(detail: string): PodSessionErrorCode {
  if (/falta en el pod/i.test(detail)) {
    return 'pod_prerequisite_missing'
  }
  if (/cuenta Jira|jira\.accounts|JIRA_CUENTA/i.test(detail)) {
    return 'pod_role_without_jira_account'
  }
  // A full node: the recipe's own limits, or a pod no node took (its events can be empty).
  if (
    /Insufficient |Unschedulable|FailedScheduling|no qued\u00f3 PodScheduled|no cabe otra sesi\u00f3n|ya tiene \d+ de \d+/i.test(
      detail
    )
  ) {
    return 'pod_no_capacity'
  }
  return 'pod_start_failed'
}

export type PodSessionState = 'preparing' | 'live' | 'idle' | 'suspended' | 'unknown'

export type PodSessionOpenResult = {
  environment: string
  projectRoot: string
  orcaSessionId: string | null
  state: 'live' | 'idle'
  podReused: boolean
  sessionReused: boolean
  /** Why the requested parent was not set; the pod and the session are there regardless. */
  lineageError?: string
}

export type PodSessionReleaseRow = {
  environment: string
  suspended: boolean
  /** Why it stayed up. */
  reason?: string
}

export type PodSessionChat = { orcaSessionId: string; state: string }

export type PodSessionWorker = { dispatchId: string; state: string }

export type PodSessionRow = {
  ticket: string
  role: string
  environment: string | null
  projectRoot: string | null
  orcaSessionId: string | null
  state: PodSessionState
  chats: PodSessionChat[]
  workers: PodSessionWorker[]
}
