// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, expect, it } from 'vitest'
import { personWorkspaceKey } from '../../../../../../shared/workspace/identity/person-workspace-key'
import {
  NativeChatLinkPeekContext,
  NativeChatLinkPeekProvider
} from './native-chat-link-peek-context'

afterEach(cleanup)

function webPreviewsIn(worktreeId: string | null): boolean {
  let previews = false
  function Probe(): null {
    previews = useContext(NativeChatLinkPeekContext).webPreviews !== null
    return null
  }
  render(
    <NativeChatLinkPeekProvider
      fileLinkContext={
        worktreeId ? { worktreeId, worktreePath: '/w', runtimeEnvironmentId: null } : null
      }
    >
      <Probe />
    </NativeChatLinkPeekProvider>
  )
  return previews
}

// A bot's chat holds outsiders' text, and a web preview requests the written URL on hover.
it('previews web links only in a chat known to be outside a folder workspace', () => {
  const person = personWorkspaceKey({ folderWorkspaceId: 'bot', botId: 'b', accountId: 'a' })
  expect(webPreviewsIn('folder:bot')).toBe(false)
  expect(webPreviewsIn(person)).toBe(false)
  expect(webPreviewsIn(null)).toBe(false)
  expect(webPreviewsIn('repo::/path/worktree')).toBe(true)
})
