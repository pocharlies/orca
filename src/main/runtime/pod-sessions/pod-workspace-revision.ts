import { PodSessionError } from '../../../shared/remote-runtime/pod-sessions'
import { gitExecFileAsync } from '../../git/command-runner/git-exec-file'

export type PodWorkspaceRevision = {
  /** Absent on a detached HEAD. */
  branch?: string
  /** Absent for a project that is not a git checkout: the recipe decides what its pod holds. */
  commit?: string
}

/** What a chat's pod must check out to see this workspace. A pod clones from the remote, so
 *  work that exists only here refuses the chat instead of starting it on other code. */
export async function podWorkspaceRevision(path: string): Promise<PodWorkspaceRevision> {
  const git = async (...args: string[]): Promise<string> =>
    (await gitExecFileAsync(args, { cwd: path })).stdout.trim()
  const checkout = await git('rev-parse', '--is-inside-work-tree').catch((error: unknown) => {
    if (String(error).includes('not a git repository')) {
      return null
    }
    throw error
  })
  if (checkout === null) {
    return {}
  }
  const unsaved = (await git('status', '--porcelain', '--untracked-files=all')).split('\n')
  const unpushed = Number(await git('rev-list', '--count', 'HEAD', '--not', '--remotes'))
  const missing = [
    ...(unpushed > 0 ? [`${unpushed} commits sin subir`] : []),
    ...(unsaved[0] ? [`${unsaved.length} ficheros con cambios sin guardar en git`] : [])
  ]
  if (missing.length > 0) {
    throw new PodSessionError(
      'pod_start_failed',
      `El pod no ve parte del trabajo de este espacio: ${missing.join(' y ')}. Haz commit y push.`
    )
  }
  const branch = await git('rev-parse', '--abbrev-ref', 'HEAD')
  return {
    commit: await git('rev-parse', 'HEAD'),
    ...(branch === 'HEAD' ? {} : { branch })
  }
}
