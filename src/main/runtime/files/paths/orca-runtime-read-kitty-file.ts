import { RuntimeWorkspaceSelectors } from '../../workspaces/workspace-selectors'
import { isFloatingWorkspaceId } from '../../../../shared/workspace/identity/floating-workspace-worktree'
import { getProviderForPty } from '../../../ipc/pty/provider/registry'
import { isPodPtyId } from '../../../providers/pod-pty/pod-terminal-mappings'
import { readTerminalKittyFile } from '../../terminal/output/terminal-kitty-file-read'
import type {
  TerminalKittyFileRequest,
  TerminalKittyFileResult
} from '../../../../shared/terminal/images/terminal-kitty-file'
import { physicalWorkspaceOf } from '../../../../shared/workspace/identity/person-workspace-key'

export abstract class OrcaRuntimeWithReadKittyFile extends RuntimeWorkspaceSelectors {
  async readKittyFile(
    handle: string,
    request: TerminalKittyFileRequest,
    signal?: AbortSignal
  ): Promise<TerminalKittyFileResult> {
    const leaf = this.resolveLiveLeafForHandle(handle)
    const ptyId = leaf?.ptyId
    const pty = ptyId ? this.ptysById.get(ptyId) : undefined
    if (!ptyId || !pty?.connected) {
      throw new Error('no_connected_pty')
    }
    // A pod shell's output must not make this server read its own files.
    if (pty.connectionId || isPodPtyId(ptyId)) {
      throw new Error('Kitty image file must be read on the terminal execution host')
    }
    getProviderForPty(ptyId)
    const incarnation = pty.incarnationId
    if (request.expectedIncarnationId && request.expectedIncarnationId !== incarnation) {
      throw new Error('terminal_handle_stale')
    }
    const workspacePath = isFloatingWorkspaceId(pty.worktreeId)
      ? null
      : (await this.resolveWorkspaceSelector(`id:${physicalWorkspaceOf(pty.worktreeId)}`)).path
    const result = await readTerminalKittyFile(
      request,
      {
        workspacePath,
        wslDistro: this.wslDistroByPtyId.get(ptyId) ?? pty.wslDistro
      },
      signal
    )
    if (
      this.resolveLiveLeafForHandle(handle)?.ptyId !== ptyId ||
      !pty.connected ||
      this.ptysById.get(ptyId) !== pty ||
      pty.incarnationId !== incarnation
    ) {
      throw new Error('terminal_handle_stale')
    }
    return result
  }
}
