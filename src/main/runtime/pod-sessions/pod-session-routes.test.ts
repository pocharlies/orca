import { describe, expect, it } from 'vitest'
import { renameWorkspace, routePodCall, type PodRoute } from './pod-session-routes'

const pod: PodRoute = {
  instanceId: 'INFRA-1-devops',
  environment: 'orca-k8s-pod-infra-1-devops',
  anchorWorktreeId: 'repo::/anchor',
  podWorktreeId: 'pod::/home/orca/repo',
  sessionIds: new Set(['chat-1']),
  down: false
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

  it.each([
    ['agentSession.create', { worktree: 'id:repo::/anchor' }],
    ['agent.launch', { target: { worktree: 'id:repo::/anchor' } }]
  ])('refuses %s on the anchor workspace', (method, params) => {
    expect(routePodCall([pod], method, params)).toMatchObject({ kind: 'refuse' })
  })

  it.each([
    ['agentSession.history', { sessionId: 'local-chat' }],
    ['agentSession.unsubscribe', { sessionId: 'chat-1' }],
    ['agentSession.create', { worktree: 'id:other' }],
    ['worktree.show', { worktree: 'id:repo::/anchor' }]
  ])('leaves %s to this server', (method, params) => {
    expect(routePodCall([pod], method, params)).toBeNull()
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
