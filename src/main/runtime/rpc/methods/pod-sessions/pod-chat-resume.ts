import type { StructuredAgentId } from '../../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { agentSessionRefusalError } from '../../../../../shared/agent-session/failures/agent-session-wire-refusals'
import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import { podChatStart } from '../../../pod-sessions/pod-chat-starts'
import { currentPodRoutes, field, type PodRoute } from '../../../pod-sessions/pod-session-routes'
import { notePodConversations } from '../../../pod-sessions/pod-provider-sessions'
import { keepPodChats } from '../../../pod-sessions/pod-session-anchor'
import type { RpcContext, RpcRequest } from '../../core'
import { podChatWorkspace } from './pod-chat-begin'
import { isPersonsNewChat } from './pod-chat-callers'
import { answerFromPod } from './pod-chat-forwarding'
import { podSessions } from './pod-sessions'

type Answer = { handled: false } | { handled: true; result: unknown }

const UNHANDLED: Answer = { handled: false }

type Source = { kind: 'pod'; pod: PodRoute } | { kind: 'local' } | { kind: 'unknown' }

/** Where the conversation a resume or a fork starts from lives. */
async function sourceOf(params: unknown, context: RpcContext): Promise<Source> {
  const forked = field(field(params, 'forkFrom'), 'sessionId')
  if (typeof forked === 'string') {
    const pod = currentPodRoutes().find((route) => route.sessionIds.has(forked))
    if (pod) {
      return { kind: 'pod', pod }
    }
    // A chat still being prepared has nothing to fork, here or in its pod.
    if (podChatStart(getAppEnvironment().getPath('userData'), forked)) {
      return { kind: 'unknown' }
    }
    const here = await podSessions(context.runtime).hosts(forked)
    return here ? { kind: 'local' } : { kind: 'unknown' }
  }
  const resumed = String(field(field(params, 'resumeFrom'), 'providerSessionId'))
  const holder = (): PodRoute | undefined =>
    currentPodRoutes().find((route) => route.providerSessionIds.has(resumed))
  // This server's own word first: a pod that claims a local conversation never gets its resume.
  const local = await context.runtime.hasStructuredResumeTranscript(
    String(field(params, 'worktree')),
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the create params validated it
    field(params, 'agent') as StructuredAgentId,
    resumed
  )
  if (local || (await podSessions(context.runtime).hosts(resumed))) {
    return { kind: 'local' }
  }
  let pod = holder()
  if (!pod) {
    // A sleeping pod's were noted before it slept; an awake one is asked now.
    const { deps } = podSessions(context.runtime)
    await Promise.all(
      currentPodRoutes()
        .filter((route) => !route.down)
        .map((route) => notePodConversations(deps, route.instanceId, route.environment))
    )
    pod = holder()
  }
  return pod ? { kind: 'pod', pod } : { kind: 'unknown' }
}

/** A resume or fork of a pod's chat runs in that pod; a local one stays on this server; one that
 *  is neither is refused, never guessed. */
export async function answerResumeOrFork(
  request: RpcRequest,
  params: unknown,
  context: RpcContext
): Promise<Answer> {
  const { method } = request
  if (
    (method !== 'agentSession.create' && method !== 'agentSession.createSupport') ||
    (field(params, 'resumeFrom') === undefined && field(params, 'forkFrom') === undefined)
  ) {
    return UNHANDLED
  }
  const source = await sourceOf(params, context)
  if (source.kind === 'local') {
    return UNHANDLED
  }
  if (source.kind === 'unknown') {
    const recipe =
      isPersonsNewChat(context) && (await podChatWorkspace(context, field(params, 'worktree')))
    if (!recipe) {
      return UNHANDLED
    }
    throw agentSessionRefusalError(
      'agent_session_operation_invalid',
      { reason: 'savedConversationMissing' },
      'This conversation is neither on this server nor in a ticket pod.'
    )
  }
  // It spends the pod's credential and wakes it: only a person asks for that.
  if (!isPersonsNewChat(context)) {
    throw new Error('Only a person, from an Orca app, can resume or fork a ticket pod chat.')
  }
  if (method === 'agentSession.createSupport') {
    return { handled: true, result: { supported: true } }
  }
  const sessionId = String(field(field(params, 'envelope'), 'sessionId'))
  const result = await answerFromPod(
    { kind: 'forward', pod: source.pod, sessionId },
    request,
    { ...(typeof params === 'object' ? params : {}), worktree: `id:${source.pod.podWorktreeId}` },
    context
  )
  if (field(result, 'ok') === true) {
    // The new chat is the pod's: its calls go there from now on.
    await keepPodChats(podSessions(context.runtime).deps, source.pod.instanceId, [sessionId])
  }
  return { handled: true, result }
}
