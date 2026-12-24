import { describe, expect, it } from 'vitest'
import {
  podStatusEvents,
  renameWorkspace,
  routePodCall,
  startSelector,
  type PodRoute
} from './pod-session-routes'

const pod: PodRoute = {
  instanceId: 'INFRA-1-devops',
  environment: 'orca-k8s-pod-infra-1-devops',
  anchorWorktreeId: 'repo::/anchor',
  podWorktreeId: 'pod::/home/orca/repo',
  projectRoot: '/home/orca/repo',
  sessionIds: new Set(['chat-1']),
  down: false,
  podOnly: false,
  providerSessionIds: new Set()
}

const forward = { kind: 'forward', pod, sessionId: 'chat-1' }

describe('ticket pod call routing', () => {
  it.each([
    ['agentSession.history', { sessionId: 'chat-1' }],
    ['agentSession.send', { envelope: { sessionId: 'chat-1' } }],
    ['agent.send', { id: 'orca_session_id:chat-1' }]
  ])('sends %s of a pod chat to its pod', (method, params) => {
    expect(routePodCall([pod], method, params)).toEqual(forward)
  })

  it('refuses a pod chat call it has no forwarding for, instead of running it here', () => {
    expect(routePodCall([pod], 'agentSession.reveal', { sessionId: 'chat-1' })).toMatchObject({
      kind: 'refuse'
    })
  })

  it("never answers here a call for several chats that names a pod's", () => {
    const params = { sessionIds: ['local-chat', 'chat-1'] }

    expect(routePodCall([pod], 'agentSession.restartContinue', params)).toMatchObject({
      kind: 'refuse'
    })
  })

  it.each([
    ['agentSession.create', { worktree: 'path:/anchor' }],
    ['agent.launch', { target: { worktree: 'path:/anchor' } }],
    ['agent.launchReplay', { target: { worktree: 'path:/anchor' } }],
    ['terminal.create', { worktree: 'path:/anchor' }]
  ])('names the workspace %s would start something in', (method, params) => {
    expect(startSelector(method, params)).toBe('path:/anchor')
  })

  it.each([
    ['agentSession.create', { location: { workspaceId: 'repo::/anchor' } }],
    ['agentSession.ensure', { location: { workspaceId: 'repo::/anchor' } }],
    ['terminal.split', { pane: { worktreeId: 'repo::/anchor' } }]
  ])('names the workspace %s gives by id', (method, params) => {
    expect(startSelector(method, params)).toBe('id:repo::/anchor')
  })

  it.each([
    ['agentSession.history', { sessionId: 'local-chat' }],
    ['agentSession.unsubscribe', { sessionId: 'chat-1' }],
    ['agentSession.create', { worktree: 'id:other' }],
    ['worktree.show', { worktree: 'id:repo::/anchor' }]
  ])('leaves %s to this server', (method, params) => {
    expect(routePodCall([pod], method, params)).toBeNull()
  })

  it("adds a pod's statuses one by one, never as a snapshot that replaces the local ones", () => {
    const session = { sessionId: 'chat-1', workspaceId: 'pod::/home/orca/repo' }
    expect(
      podStatusEvents(pod, { type: 'snapshot', sessions: [session, { sessionId: 'other' }] })
    ).toEqual([{ type: 'status', session: { ...session, workspaceId: 'repo::/anchor' } }])
    expect(podStatusEvents(pod, { type: 'removed', sessionIds: ['chat-1'] })).toEqual([])
  })

  it('never lets the pod workspace id reach a client', () => {
    expect(
      renameWorkspace(
        { worktree: 'id:pod::/home/orca/repo', rows: [{ worktreeId: 'pod::/home/orca/repo' }] },
        pod.podWorktreeId,
        pod.anchorWorktreeId
      )
    ).toEqual({ worktree: 'id:repo::/anchor', rows: [{ worktreeId: 'repo::/anchor' }] })
  })
})
