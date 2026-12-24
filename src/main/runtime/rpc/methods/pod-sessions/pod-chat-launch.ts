import { randomUUID } from 'node:crypto'
import { computeAgentLaunchFingerprint } from '../../../../../shared/agent-launch/contracts/agent-launch-operation'
import type {
  AgentLaunchPromptReceipt,
  AgentLaunchResult
} from '../../../../../shared/agent-launch/contracts/agent-launch-intent'
import { withoutReservedAgentCreateFields } from '../../../../../shared/agent-launch/contracts/agent-launch-intent'
import { AGENT_LAUNCH_SESSION_ALREADY_EXISTS_CODE } from '../../../../../shared/agent-launch/contracts/agent-launch-session-already-exists'
import { createOrcaSessionId } from '../../../../../shared/agent-session/identity/orca-session-address'
import { createStructuredAgentSessionOperationId } from '../../../../../shared/agent-session/lifecycle/operations/structured-agent-session-mutation'
import { structuredAgentSessionTabId } from '../../../../../shared/agent-session/view/structured-agent-session-projection'
import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import type { AgentLaunchParams } from '../../../../../shared/rpc-contract/agent-launch/agent-launch-params'
import { SendBody } from '../../../../../shared/rpc-contract/structured-agent-session/structured-agent-session-message-params'
import { AgentLaunchSurfaceUnavailableError } from '../../../../agent-launch/agent-launch-surface-refusal'
import { podChatStart } from '../../../pod-sessions/pod-chat-starts'
import { resolvePodRecipe } from '../../../pod-sessions/pod-session-recipe'
import { currentPodRoutes, field } from '../../../pod-sessions/pod-session-routes'
import type { RpcContext, RpcRequest } from '../../core'
import { agentLaunchRefusalError } from '../agent-launch/agent-launch-execution-outcome'
import { agentLaunchFailureCode } from '../agent-launch/agent-launch-failure-code'
import { admitAgentLaunchOperation } from '../agent-launch/agent-launch-replay'
import {
  assertAgentLaunchTargetAuthorized,
  supportsAgentLaunch
} from '../agent-launch/agent-launch-target-authorization'
import { agentLaunchWorkspaceFactory } from '../agent-launch/agent-launch-worktree-creation'
import { isStructuredNativeChatDefaultFor } from '../structured-sessions/structured-agent-session-policy'
import { beginPodChat, podChatWorkspace, type PodChatWorkspace } from './pod-chat-begin'
import { isPersonsAppLaunch, isPersonsNewChat } from './pod-chat-callers'
import { podSessions } from './pod-sessions'

type Answer = { handled: false } | { handled: true; result: unknown }

const UNHANDLED: Answer = { handled: false }

async function recipeRepo(context: RpcContext, selector: unknown): Promise<string | null> {
  const repo =
    typeof selector === 'string' ? await context.runtime.showRepo(selector).catch(() => null) : null
  return repo && (await resolvePodRecipe(repo.path)) ? repo.id : null
}

/** An agent terminal with a new workspace would run on this server, and the app cannot paint a
 *  chat for it: refused, never silently local. */
async function refuseStartupAgent(params: unknown, context: RpcContext): Promise<void> {
  const starts = ['startupAgent', 'startupCommand', 'startupPrompt', 'startupDraft']
  if (
    isPersonsNewChat(context) &&
    starts.some((key) => field(params, key)) &&
    (await recipeRepo(context, field(params, 'repo')))
  ) {
    throw new AgentLaunchSurfaceUnavailableError(
      'Este proyecto abre sus agentes en un pod: crea el espacio sin agente y abre un chat en él.'
    )
  }
}

/** The new workspace is made on this server as any other; its chat then goes to a pod. */
async function newWorkspace(
  context: RpcContext,
  create: Record<string, unknown>,
  repoId: string
): Promise<PodChatWorkspace> {
  const { worktreeId } = await agentLaunchWorkspaceFactory(context, 'claude').createWorktree({
    create: withoutReservedAgentCreateFields(create),
    startupAgent: undefined,
    promisedAgentChat: true
  })
  return { worktreeId, repoId }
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

/** A person's new chat from their app (desktop or phone) in a project with a pod recipe:
 *  answered before its pod is up, and never run on this server. */
export async function answerPodLaunch(
  request: RpcRequest,
  params: unknown,
  context: RpcContext
): Promise<Answer> {
  if (request.method === 'worktree.create') {
    await refuseStartupAgent(params, context)
  }
  if (
    (request.method !== 'agent.launch' && request.method !== 'agent.launchReplay') ||
    !isPersonsAppLaunch(context) ||
    !supportsAgentLaunch(context)
  ) {
    return UNHANDLED
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the method's own schema parsed these
  const launch = params as AgentLaunchParams
  const { target, operationId } = launch
  const repoId =
    target.kind === 'create-worktree' ? await recipeRepo(context, target.create.repo) : null
  const existing =
    target.kind === 'existing' ? await podChatWorkspace(context, target.worktree) : null
  if (!repoId && !existing) {
    return UNHANDLED
  }
  assertAgentLaunchTargetAuthorized(target, context)
  const chat =
    launch.surface === 'chat' ||
    (launch.surface === undefined &&
      (launch.nativeChatDefault ?? isStructuredNativeChatDefaultFor(context.runtime, launch.agent)))
  // Without a replay key a retry would make a second workspace.
  const unkeyed = target.kind === 'create-worktree' && !operationId
  if (!chat || launch.reuseTerminal) {
    throw new AgentLaunchSurfaceUnavailableError('En este proyecto los agentes se abren como chat')
  }
  if (launch.agent !== 'claude' || launch.cwd || unkeyed) {
    throw new AgentLaunchSurfaceUnavailableError(
      'Los chats de este proyecto se abren en un pod: solo chat de Claude, sin terminal.'
    )
  }
  const fingerprint = computeAgentLaunchFingerprint(launch)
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
  let workspace = existing
  if (!workspace && target.kind === 'create-worktree' && repoId) {
    workspace = await newWorkspace(context, target.create, repoId).catch(async (error: unknown) => {
      await admission?.fail(agentLaunchFailureCode(error), error)
      throw error
    })
  }
  if (!workspace) {
    return UNHANDLED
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
