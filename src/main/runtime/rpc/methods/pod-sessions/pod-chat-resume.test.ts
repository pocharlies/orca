import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  setAppEnvironment,
  type AppEnvironment
} from '../../../../../shared/app-lifecycle/app-environment'
import { upsertEphemeralVmRuntime } from '../../../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import { forgetPodRoutes } from '../../../pod-sessions/pod-session-routes'
import type { RpcContext } from '../../core'
import { answerResumeOrFork } from './pod-chat-resume'

const userData = mkdtempSync(join(tmpdir(), 'pod-resume-'))
const phone = { kind: 'paired-device' as const, deviceId: 'phone' }

beforeEach(() => {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only getPath is read
  setAppEnvironment({ getPath: () => userData } as unknown as AppEnvironment)
  upsertEphemeralVmRuntime(userData, {
    id: 'INFRA-1-devops',
    recipeId: 'k8s-pod',
    status: 'suspended',
    cleanupStatus: 'not_started',
    createdAt: 1,
    updatedAt: 1,
    podChatIds: ['pod-chat'],
    podWorkspace: { anchorWorktreeId: 'repo::/anchor', podWorktreeId: 'pod::/repo' }
  })
  forgetPodRoutes()
})

afterAll(() => rmSync(userData, { recursive: true, force: true }))

describe('forking a ticket pod chat', () => {
  it.each([
    ['the local CLI and automations', { caller: { kind: 'local-cli' } }],
    ['the CLI over a pairing', { caller: { ...phone, agent: true }, clientKind: 'mobile' }],
    ['a plugin', { caller: { kind: 'desktop' }, plugin: {} }],
    ['a shared bot', { caller: phone, callerScope: { kind: 'bot-share' } }],
    ['an unnamed caller', {}]
  ])('is refused to %s', async (_who, context) => {
    const request = { id: '1', method: 'agentSession.create', params: {} }
    const params = { forkFrom: { sessionId: 'pod-chat' } }

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a refusal reads only the caller
    const caller = context as unknown as RpcContext

    await expect(answerResumeOrFork(request as never, params, caller)).rejects.toThrow(
      'Only a person'
    )
  })
})
