import { access } from 'node:fs/promises'
import { join } from 'node:path'
import type { OrcaVmRecipe } from '../../../shared/workspace-setup/orca-yaml-hook-types'
import { loadHooksAsync } from '../../workspace-hooks/hooks'

export const POD_RECIPE_ID = 'k8s-pod'
const POD_RECIPES_DIR = '/opt/orca-pods/recipes'

const present = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false
  )

/** The orca-pods chart mounts its scripts on the daemon; a project opts in with its state file. */
export async function resolvePodRecipe(projectPath: string): Promise<OrcaVmRecipe | null> {
  const declared = (await loadHooksAsync(projectPath))?.environmentRecipes?.find(
    (recipe) => recipe.id === POD_RECIPE_ID
  )
  if (declared) {
    return declared
  }
  const stateFile = join(projectPath, 'scripts', 'orca-vm', 'k8s-state.json')
  if (!(await present(stateFile)) || !(await present(join(POD_RECIPES_DIR, 'k8s-create.sh')))) {
    return null
  }
  return {
    id: POD_RECIPE_ID,
    name: 'Kubernetes pod (orca-pods)',
    create: join(POD_RECIPES_DIR, 'k8s-create.sh'),
    suspend: join(POD_RECIPES_DIR, 'k8s-suspend.sh'),
    resume: join(POD_RECIPES_DIR, 'k8s-resume.sh'),
    destroy: join(POD_RECIPES_DIR, 'k8s-destroy.sh'),
    // Suspend waits up to 3600 s for the disk copy.
    timeoutSeconds: { create: 900, suspend: 4200, resume: 600, destroy: 900 }
  }
}
