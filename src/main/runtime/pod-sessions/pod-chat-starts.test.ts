import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { podChatStart, savePodChatStart } from './pod-chat-starts'

const before = mkdtempSync(join(tmpdir(), 'pod-chat-starts-'))
const after = mkdtempSync(join(tmpdir(), 'pod-chat-starts-'))

afterAll(() => {
  rmSync(before, { recursive: true, force: true })
  rmSync(after, { recursive: true, force: true })
})

describe('a chat still being prepared', () => {
  it('keeps each queued send whole across a restart', () => {
    const sent = {
      envelope: { clientOperationId: 'op-1', payloadFingerprint: 'print' },
      body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'hola' }] },
      optionsAgent: 'claude',
      targetSelection: { agent: 'claude' }
    }
    savePodChatStart(before, 'chat', {
      sessionId: 'chat',
      instanceId: 'CHAT-1-qa',
      role: 'qa',
      repoId: 'repo',
      worktreeId: 'worktree',
      fingerprint: 'create',
      createdAt: 1,
      queued: [sent]
    })
    // Another directory, so the entry is read from disk rather than from memory.
    copyFileSync(join(before, 'pod-chat-starts.json'), join(after, 'pod-chat-starts.json'))

    expect(podChatStart(after, 'chat')?.queued).toEqual([sent])
  })
})
