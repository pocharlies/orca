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

export function projectRootOf(record: EphemeralVmRuntimeRecord): string {
  return record.recipeResult
    ? getEphemeralVmRecipeResultConnection(record.recipeResult).projectRoot
    : ''
}
