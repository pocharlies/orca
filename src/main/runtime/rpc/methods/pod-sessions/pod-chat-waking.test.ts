import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { setAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { upsertEphemeralVmRuntime } from '../../../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import { forgetPodRoutes } from '../../../pod-sessions/pod-session-routes'
import type { RpcContext, RpcRequest } from '../../core'
import { answerWakingChat } from './pod-chat-waking'

// The pod is being suspended: its record still says it runs, and the wake waits behind.
vi.mock('./pod-sessions', () => ({
  podSessions: () => ({ asleep: () => true, wake: () => new Promise(() => {}) })
}))

const root = mkdtempSync(join(tmpdir(), 'pod-waking-'))

describe('a chat whose pod is being suspended', () => {
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('keeps a message and says the pod is waking while it waits', () => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
    setAppEnvironment({ getPath: () => root } as never)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
    upsertEphemeralVmRuntime(root, {
      id: 'INFRA-1-devops',
      recipeId: 'k8s-pod',
      status: 'running',
      cleanupStatus: 'not_started',
      createdAt: 1,
      updatedAt: 1,
      podChatIds: ['chat-1'],
      podWorkspace: { anchorWorktreeId: 'repo::/anchor', podWorktreeId: 'pod::/repo' }
    } as never)
    forgetPodRoutes()
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
    const context = {
      caller: { kind: 'desktop' },
      runtime: { registerSubscriptionCleanup: () => {}, cleanupSubscription: () => {} }
    } as unknown as RpcContext
    const send = {
      envelope: { sessionId: 'chat-1', clientOperationId: 'op-1' },
      body: { kind: 'text', text: 'escrito mientras se copia' }
    }

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
    answerWakingChat({ id: '1', method: 'agentSession.send' } as RpcRequest, send, context)
    const frames: unknown[] = []
    answerWakingChat(
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
      { id: '2', method: 'agentSession.subscribe' } as RpcRequest,
      { sessionId: 'chat-1' },
      context,
      (frame) => frames.push(frame)
    )

    expect(frames).toMatchObject([
      {
        type: 'snapshot',
        page: {
          items: [{ body: { kind: 'status', text: 'Despertando el pod…' } }],
          queuedMessages: [{ messageId: 'op-1', state: 'waiting' }]
        }
      }
    ])
  })
})
