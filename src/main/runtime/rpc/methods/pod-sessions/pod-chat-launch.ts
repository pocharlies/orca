import { randomUUID } from 'node:crypto'
import { computeAgentLaunchFingerprint } from '../../../../../shared/agent-launch/contracts/agent-launch-operation'
import type {
  AgentLaunchPromptReceipt,
  AgentLaunchResult
} from '../../../../../shared/agent-launch/contracts/agent-launch-intent'
import { AGENT_LAUNCH_SESSION_ALREADY_EXISTS_CODE } from '../../../../../shared/agent-launch/contracts/agent-launch-session-already-exists'
import { AgentLaunchTargetForbiddenError } from '../../../../../shared/agent-launch/contracts/agent-launch-target-forbidden'
import { createOrcaSessionId } from '../../../../../shared/agent-session/identity/orca-session-address'
import { createStructuredAgentSessionOperationId } from '../../../../../shared/agent-session/lifecycle/operations/structured-agent-session-mutation'
import { structuredAgentSessionTabId } from '../../../../../shared/agent-session/view/structured-agent-session-projection'
import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import type { AgentLaunchParams } from '../../../../../shared/rpc-contract/agent-launch/agent-launch-params'
import { SendBody } from '../../../../../shared/rpc-contract/structured-agent-session/structured-agent-session-message-params'
import { AgentLaunchSurfaceUnavailableError } from '../../../../agent-launch/agent-launch-surface-refusal'
import { podChatStart } from '../../../pod-sessions/pod-chat-starts'
import { resolvePodRecipe } from '../../../pod-sessions/pod-session-recipe'
import { currentPodRoutes } from '../../../pod-sessions/pod-session-routes'
import { isPersonRpcCaller } from '../../callers/rpc-caller-identity'
import type { RpcContext, RpcRequest } from '../../core'
import { agentLaunchRefusalError } from '../agent-launch/agent-launch-execution-outcome'
import { admitAgentLaunchOperation } from '../agent-launch/agent-launch-replay'
import {
  assertAgentLaunchTargetAuthorized,
  supportsAgentLaunch
} from '../agent-launch/agent-launch-target-authorization'
import { isStructuredNativeChatDefaultFor } from '../structured-sessions/structured-agent-session-policy'
import { beginPodChat, podChatWorkspace } from './pod-chat-begin'
import { podSessions } from './pod-sessions'

type Answer = { handled: false } | { handled: true; result: unknown }

const UNHANDLED: Answer = { handled: false }

/** Only the official desktop's own window and a paired phone: the CLI, bots, automations,
 *  plugins and other servers launch as before. */
function fromPersonsApp(context: RpcContext): boolean {
  const { caller } = context
  return (
    isPersonRpcCaller(context) &&
    (caller?.kind === 'desktop' ||
      (caller?.kind === 'paired-device' &&
        context.clientKind === 'mobile' &&
        context.callerScope?.kind === 'mobile'))
  )
}

async function refuseNewWorkspace(params: AgentLaunchParams, context: RpcContext): Promise<void> {
  if (params.target.kind !== 'create-worktree') {
    return
  }
  const selector = params.target.create.repo
  const repo =
    typeof selector === 'string' ? await context.runtime.showRepo(selector).catch(() => null) : null
  if (repo && (await resolvePodRecipe(repo.path))) {
    throw new AgentLaunchTargetForbiddenError()
  }
}

function openingMessage(prompt: AgentLaunchParams['prompt']): {
  firstMessage?: Record<string, unknown>
  receipt?: AgentLaunchPromptReceipt
} {
  if (!prompt) {
    return {}
  }
  const body = SendBody.safeParse({
    kind: 'message',
    role: 'user',
    blocks: [{ type: 'text', text: prompt.text }]
  })
  // A draft stays the caller's: nothing here holds an unsent composer.
  if (prompt.delivery !== 'submit' || !body.success) {
    return { receipt: { delivery: prompt.delivery, outcome: 'not-delivered' } }
  }
  const messageId = createStructuredAgentSessionOperationId(randomUUID)
  return {
    firstMessage: { clientMessageId: messageId, body: body.data },
    receipt: { delivery: 'submit', outcome: 'journaled', messageId }
  }
}

/** A phone's new chat in a project with a pod recipe: answered before its pod is up, and never
 *  run on this server. */
export async function answerPodLaunch(
  request: RpcRequest,
  params: unknown,
  context: RpcContext
): Promise<Answer> {
  if (
    (request.method !== 'agent.launch' && request.method !== 'agent.launchReplay') ||
    !fromPersonsApp(context) ||
    !supportsAgentLaunch(context)
  ) {
    return UNHANDLED
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the method's own schema parsed these
  const launch = params as AgentLaunchParams
  await refuseNewWorkspace(launch, context)
  if (launch.target.kind !== 'existing') {
    return UNHANDLED
  }
  const workspace = await podChatWorkspace(context, launch.target.worktree)
  if (!workspace) {
    return UNHANDLED
  }
  assertAgentLaunchTargetAuthorized(launch.target, context)
  const chat =
    launch.surface === 'chat' ||
    (launch.surface === undefined &&
      (launch.nativeChatDefault ?? isStructuredNativeChatDefaultFor(context.runtime, launch.agent)))
  if (launch.agent !== 'claude' || !chat || launch.reuseTerminal || launch.cwd) {
    throw new AgentLaunchSurfaceUnavailableError(
      'Los chats de este proyecto se abren en un pod: solo chat de Claude, sin terminal.'
    )
  }
  const fingerprint = computeAgentLaunchFingerprint(launch)
  const { operationId } = launch
  const admission = operationId
    ? await admitAgentLaunchOperation(context, { ...launch, operationId }, fingerprint)
    : null
  if (admission?.decision === 'refuse') {
    throw agentLaunchRefusalError(admission.refusal)
  }
  if (admission?.decision === 'replay') {
    return { handled: true, result: admission.result }
  }
  const sessionId = launch.sessionId ?? createOrcaSessionId(randomUUID)
  const taken =
    launch.sessionId !== undefined &&
    (podChatStart(getAppEnvironment().getPath('userData'), sessionId) !== undefined ||
      currentPodRoutes().some((route) => route.sessionIds.has(sessionId)) ||
      (await podSessions(context.runtime).hosts(sessionId)))
  if (taken) {
    await admission?.fail(AGENT_LAUNCH_SESSION_ALREADY_EXISTS_CODE)
    throw Object.assign(new Error(AGENT_LAUNCH_SESSION_ALREADY_EXISTS_CODE), {
      code: AGENT_LAUNCH_SESSION_ALREADY_EXISTS_CODE
    })
  }
  const { firstMessage, receipt } = openingMessage(launch.prompt)
  const options = launch.chatOptions ?? launch.sessionOptions
  await beginPodChat(context, workspace, {
    sessionId,
    fingerprint,
    ...(options ? { options } : {}),
    ...(firstMessage ? { firstMessage } : {})
  })
  const handle = structuredAgentSessionTabId(sessionId)
  const result: AgentLaunchResult = {
    outcome: { kind: 'structured', sessionId, handle, tabId: `agent-session:${sessionId}` },
    worktreeId: workspace.worktreeId,
    receipt: {
      mode: 'structured',
      preferred: 'structured',
      reason: launch.surface === 'chat' ? 'requested' : 'user_default',
      detail: 'ticket-pod'
    },
    ...(receipt ? { prompt: receipt } : {})
  }
  // The chat is saved first: a replay must never answer a chat this server does not hold.
  await admission?.settle(result)
  return { handled: true, result }
}
