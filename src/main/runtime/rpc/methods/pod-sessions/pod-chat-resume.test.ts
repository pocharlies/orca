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
import { AGENT_CONVERSATION_REFUSAL_CODES } from '../../../../../shared/agent-conversations/agent-conversation-contracts'
import { AgentConversationRefusal } from '../../../agent-conversations/agent-conversation-refusal'
import type { RpcContext } from '../../core'
import { answerResumeOrFork } from './pod-chat-resume'

const userData = mkdtempSync(join(tmpdir(), 'pod-resume-'))
const phone = { kind: 'paired-device' as const, deviceId: 'phone' }

beforeEach(() => {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only getPath is read
  setAppEnvironment({
    getPath: () => userData,
    isPackaged: () => false
  } as unknown as AppEnvironment)
  upsertEphemeralVmRuntime(userData, {
    id: 'INFRA-1-devops',
    recipeId: 'k8s-pod',
    status: 'suspended',
    cleanupStatus: 'not_started',
    createdAt: 1,
    updatedAt: 1,
    podChatIds: ['pod-chat'],
    podProviderSessions: ['pod-conversation'],
    podWorkspace: { anchorWorktreeId: 'repo::/anchor', podWorktreeId: 'pod::/repo' }
  })
  forgetPodRoutes()
})

afterAll(() => rmSync(userData, { recursive: true, force: true }))

describe('resuming or forking a ticket pod chat', () => {
  it.each([
    ['the local CLI and automations', { caller: { kind: 'local-cli' } }],
    ['the CLI over a pairing', { caller: { ...phone, agent: true }, clientKind: 'mobile' }],
    ['a plugin', { caller: { kind: 'desktop' }, plugin: {} }],
    ['a shared bot', { caller: phone, callerScope: { kind: 'bot-share' } }],
    ['an unnamed caller', {}]
  ])('is refused to %s', async (_who, context) => {
    const request = { id: '1', method: 'agentSession.create', params: {} }
    // A chat store that does not know the conversation, and no transcript of it here.
    const runtime = {
      hasStructuredResumeTranscript: async () => false,
      openAgentSessionRecordStore: async () => {
        throw new AgentConversationRefusal(AGENT_CONVERSATION_REFUSAL_CODES.unknown, 'unknown')
      }
    }

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a refusal reads only these
    const caller = { ...context, runtime } as unknown as RpcContext

    for (const params of [
      { forkFrom: { sessionId: 'pod-chat' } },
      { resumeFrom: { providerSessionId: 'pod-conversation' } }
    ]) {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a test fake with only the members the code under test reads.
      await expect(answerResumeOrFork(request as never, params, caller)).rejects.toThrow(
        'Only a person'
      )
    }
  })
})
