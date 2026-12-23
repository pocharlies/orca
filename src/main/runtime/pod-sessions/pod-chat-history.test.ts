import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { savePodChatHistory } from './pod-chat-history'

const userData = mkdtempSync(join(tmpdir(), 'pod-history-'))

afterEach(() => rmSync(userData, { recursive: true, force: true }))

const row = (sessionId: string, title: string) => ({
  id: title,
  agent: 'claude',
  sessionId: title,
  title,
  updatedAt: null,
  modifiedAt: '2026-01-01T00:00:00.000Z',
  antigravityArtifactPath: '/etc/passwd',
  accountHome: null,
  structuredSession: { sessionId, workspaceId: 'pod::/repo' }
})

it("keeps a pod's own chats across saves and never one it merely names", () => {
  const save = (chats: string[], rows: unknown[]) =>
    savePodChatHistory(userData, 'PRUEBA-1-qa', 'repo::/anchor', chats, { sessions: rows })
  save(['a'], [row('a', 'first'), row('local-chat', 'claimed')])
  save(['b'], [row('b', 'second')])
  const kept: { sessionId: string }[] = JSON.parse(
    readFileSync(join(userData, 'pod-chat-history.json'), 'utf8')
  )
  expect(kept.map((entry) => entry.sessionId)).toEqual(['a', 'b'])
  // A pod's paths and accounts never become this server's.
  expect(JSON.stringify(kept)).not.toMatch(/antigravityArtifactPath|accountHome/)
})
