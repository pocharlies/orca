import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { setAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { forgetPodRoutes } from '../../../pod-sessions/pod-session-routes'
import type { RpcContext } from '../../core'
import { beginPodChat } from './pod-chat-begin'

// The pod itself is not what is under test.
vi.mock('./pod-sessions', () => ({ podSessions: () => ({ startChat: async () => {} }) }))

const root = mkdtempSync(join(tmpdir(), 'pod-begin-'))
// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
const context = { runtime: { showRemoteChatTab: async () => {} } } as unknown as RpcContext
const at = (worktreeId: string, sessionId: string) =>
  beginPodChat(context, { worktreeId, repoId: 'repo' }, { sessionId, fingerprint: sessionId })

describe('the pod of a new chat', () => {
  beforeAll(() => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
    setAppEnvironment({ getPath: () => root, isPackaged: () => false } as never)
    forgetPodRoutes()
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('is one per workspace, even for chats asked for at once', async () => {
    const [first, second] = await Promise.all([at('repo::/root', 'a'), at('repo::/root', 'b')])
    const other = await at('repo::/other', 'c')

    expect(second.instanceId).toBe(first.instanceId)
    expect(other.instanceId).not.toBe(first.instanceId)
  })
})
