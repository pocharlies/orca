import { statSync } from 'node:fs'
import { getEphemeralVmRecipeResultConnection } from '../../../shared/remote-runtime/ephemeral-vm-recipes/ephemeral-vm-recipes'
import { PodSessionError } from '../../../shared/remote-runtime/pod-sessions'
import {
  getEphemeralVmRuntimeStorePath,
  listEphemeralVmRuntimes,
  MAX_EPHEMERAL_VM_RUNTIME_STORE_FILE_BYTES
} from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import type { EphemeralVmRuntimeRecord } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'
import { getEphemeralVmWriteAheadRuntimeStorePath } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-write-ahead-store'

/** A record with every chat it may hold. */
const FULL_POD_RECORD_BYTES = 16 * 1024

export function podRecord(userDataPath: string, id: string): EphemeralVmRuntimeRecord | undefined {
  return listEphemeralVmRuntimes(userDataPath).find((record) => record.id === id)
}

/** A failed resume leaves the pod down: it is resumed again, never created over its saved disk. */
export function isDown(record: EphemeralVmRuntimeRecord | undefined): boolean {
  return record?.status === 'suspended' || record?.status === 'resume_failed'
}

/** The last chat opened in the pod, unless it was closed: the pod still reads a closed one by id. */
export function heldChat(record: EphemeralVmRuntimeRecord | undefined): string | undefined {
  const last = record?.agentSessionId
  return record?.podChatIds && last && !record.podChatIds.includes(last) ? undefined : last
}

export function projectRootOf(record: EphemeralVmRuntimeRecord): string {
  return record.recipeResult
    ? getEphemeralVmRecipeResultConnection(record.recipeResult).projectRoot
    : ''
}

/** A pod keeps the Jira account it was born with and never mounts another. */
export function assertPodAccount(
  record: EphemeralVmRuntimeRecord | undefined,
  account: string
): void {
  const held = record?.podWorkspace?.jiraAccount
  if (held && held !== account) {
    throw new PodSessionError(
      'pod_start_failed',
      `This pod has the Jira account "${held}" and mounts no other; "${account}" was asked for.`
    )
  }
}

/** Asked before a pod is made: a full registry would only refuse its record once the pod exists. */
export function assertPodRegistryRoom(userDataPath: string): void {
  // Records still provisioning wait in the second file and move to the first when their pod is up.
  const used = [
    getEphemeralVmRuntimeStorePath(userDataPath),
    getEphemeralVmWriteAheadRuntimeStorePath(userDataPath)
  ].reduce((sum, path) => sum + (statSync(path, { throwIfNoEntry: false })?.size ?? 0), 0)
  if (used + FULL_POD_RECORD_BYTES > MAX_EPHEMERAL_VM_RUNTIME_STORE_FILE_BYTES) {
    throw new PodSessionError(
      'pod_registry_full',
      'The pod registry is full: close pods that are no longer needed before making another.'
    )
  }
}
