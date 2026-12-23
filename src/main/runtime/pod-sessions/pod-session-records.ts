import { getEphemeralVmRecipeResultConnection } from '../../../shared/remote-runtime/ephemeral-vm-recipes/ephemeral-vm-recipes'
import { listEphemeralVmRuntimes } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import type { EphemeralVmRuntimeRecord } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'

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
