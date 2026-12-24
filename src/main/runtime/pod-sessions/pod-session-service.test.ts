import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  listEphemeralVmRuntimes,
  updateEphemeralVmRuntimeStatus,
  upsertEphemeralVmRuntime
} from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import { PodSessionError } from '../../../shared/remote-runtime/pod-sessions'
import { cleanupFailedEphemeralVmStart } from '../../ephemeral-vm/failed-start-cleanup'
import { PodSessionOpenParams } from '../../../shared/rpc-contract/pod-sessions/pod-session-params'
import { podChatStart, savePodChatStart } from './pod-chat-starts'
import { listPending, queuePending } from './pod-pending-messages'
import { podRoutes } from './pod-session-routes'
import { PodSessionService } from './pod-session-service'
import { flushWaiting } from './pod-waiting-flush'
import type { PodSessionDeps } from './pod-session-deps'
import { input, pairingCode, waiting } from './pod-session-service-test-values'

const sent = z.object({ id: z.string().default(''), prompt: z.unknown().optional() })

describe.skipIf(process.platform === 'win32')('ticket pod sessions', () => {
  let root: string
  let launches: number
  let chats: string[]
  let sessions: string[]
  let shown: Set<string>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pod-sessions-'))
    launches = 0
    chats = []
    sessions = []
    shown = new Set()
    vi.stubEnv('ORCA_PODS_ENV', join(root, 'env.sh'))
    vi.stubEnv('ORCA_ACTIVADOR_URL', 'http://127.0.0.1:1')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  const sleepSetting = (seconds: number): void =>
    writeFileSync(join(root, 'env.sh'), `ORCA_PODS_SLEEP_AFTER_SECONDS=${seconds}\n`)

  const resumable = (): void =>
    writeFileSync(
      join(root, 'resume.sh'),
      succeeding().replace('echo created', 'cat >/dev/null; echo resumed')
    )

  function service(
    create: string,
    paired = new Set<string>(),
    listed: (method: string) => Record<string, unknown> | undefined = () => undefined
  ): PodSessionService {
    writeFileSync(join(root, 'create.sh'), create)
    writeFileSync(
      join(root, 'suspend.sh'),
      `cat >/dev/null; echo suspended >> ${join(root, 'log')}`
    )
    writeFileSync(
      join(root, 'destroy.sh'),
      `cat >/dev/null; echo destroyed >> ${join(root, 'log')}`
    )
    const deps: PodSessionDeps = {
      userDataPath: root,
      showRepo: async () => ({ id: 'repo', path: root }),
      resolveRecipe: async () => ({
        id: 'k8s-pod',
        name: 'pod',
        create: 'bash create.sh',
        suspend: 'bash suspend.sh',
        resume: 'bash resume.sh',
        destroy: 'bash destroy.sh'
      }),
      environments: {
        has: async (name) => paired.has(name),
        pair: async (name) => {
          paired.add(name)
          return 'environment-id'
        }
      },
      call: async (_environment, method, params) => {
        const answer = listed(method)
        if (answer) {
          return answer
        }
        if (method === 'agent.list') {
          return { agents: chats.map((orcaSessionId) => ({ orcaSessionId, kind: 'chat' })) }
        }
        // As a pod answers: a chat with no prompt has no tab, so only asking by id finds it.
        if (method === 'agent.launch') {
          launches += 1
          sessions.push(`chat-${launches}`)
          if (sent.parse(params).prompt) {
            chats.push(`chat-${launches}`)
          }
          return { outcome: { kind: 'structured', sessionId: `chat-${launches}` } }
        }
        if (method === 'agent.show' && !sessions.includes(sent.parse(params).id)) {
          throw Object.assign(new PodSessionError('pod_unreachable', 'no agent'), {
            remoteCode: 'agent_unknown'
          })
        }
        return method === 'worktree.show' ? { worktree: { id: 'pod::/repo' } } : {}
      },
      workersOn: async () => [],
      workspaceRevision: async () => ({ commit: 'a'.repeat(40), branch: 'feature' }),
      anchors: {
        ensure: async (_repoId, name, current) => current ?? `repo::/anchors/${name}`,
        setParent: async () => {},
        hosts: async (sessionId) => sessionId.startsWith('local-'),
        showChat: async (_worktreeId, sessionId) => {
          shown.add(sessionId)
        },
        hideChat: async (_worktreeId, sessionId) => {
          shown.delete(sessionId)
        }
      },
      wait: async () => {}
    }
    return new PodSessionService(deps)
  }

  const succeeding = (): string =>
    `echo created >> ${join(root, 'log')}
echo '{"schemaVersion":1,"pairingCode":"${pairingCode}","projectRoot":"/home/orca/repo"}'`

  const log = (): string => readFileSync(join(root, 'log'), 'utf8')

  it('makes one pod and one chat for concurrent and repeated opens', async () => {
    const pods = service(succeeding())

    const [first, second] = await Promise.all([pods.open(input), pods.open(input)])
    const third = await pods.open(input)

    expect(first).toMatchObject({
      environment: 'orca-k8s-pod-infra-1-devops',
      projectRoot: '/home/orca/repo',
      orcaSessionId: 'chat-1',
      sessionReused: false
    })
    expect([second.orcaSessionId, third.orcaSessionId]).toEqual(['chat-1', 'chat-1'])
    expect(third.sessionReused).toBe(true)
    expect(launches).toBe(1)
    expect(log()).toBe('created\n')
  })

  it("never takes a worker's terminal agent for the pod's chat", async () => {
    const pods = service(succeeding(), new Set(), (method) =>
      method === 'agent.list'
        ? { agents: [{ orcaSessionId: 'worker', kind: 'terminal' }] }
        : undefined
    )

    expect(await pods.open(input)).toMatchObject({ orcaSessionId: 'chat-1', sessionReused: false })
  })

  const empty: Record<string, Record<string, unknown>> = {
    'agent.list': { agents: [], truncated: false },
    'terminal.list': { terminals: [], truncated: false },
    'orchestration.workerList': { workers: [] }
  }

  it.each([
    ['a chat', 'agent.list', { agents: [{}], truncated: false }],
    ['a terminal', 'terminal.list', { terminals: [{}], truncated: false }],
    ['a worker', 'orchestration.workerList', { workers: [{ dispatchStatus: 'dispatched' }] }],
    ['an incomplete list', 'terminal.list', { terminals: [], truncated: true }],
    ['a list with no rows field', 'orchestration.workerList', {}]
  ])('keeps a pod up with %s', async (_case, busy, answer) => {
    let released = false
    const sessions = service(succeeding(), new Set(), (method) =>
      released ? (method === busy ? answer : empty[method]) : undefined
    )
    await sessions.open({ ...input, noChat: true })
    released = true

    const [pod] = await sessions.release('INFRA-1')

    expect(pod.suspended).toBe(false)
    expect(log()).toBe('created\n')
  })

  it('suspends an idle pod and remembers its conversations for a later resume', async () => {
    const sessions = service(succeeding(), new Set(), (method) =>
      method === 'aiVault.listSessions' ? { sessions: [{ sessionId: 'kept' }] } : empty[method]
    )
    await sessions.open({ ...input, noChat: true })

    expect(await sessions.release('INFRA-1')).toEqual([
      { environment: 'orca-k8s-pod-infra-1-devops', suspended: true }
    ])
    expect(log()).toBe('created\nsuspended\n')
    expect(listEphemeralVmRuntimes(root)[0].podProviderSessions).toEqual(['kept'])
    // `WS-<n>` reads as a ticket key: releasing it would take down a workspace's pod.
    await sessions.open({ ...input, ticket: 'WS-7', noChat: true })
    expect(await sessions.release('WS-7')).toEqual([])
  })

  it('lists every chat and every active worker of a pod', async () => {
    const pods = service(succeeding(), new Set(), (method) =>
      method === 'orchestration.workerList'
        ? {
            workers: [
              { dispatchId: 'ctx_a', dispatchStatus: 'dispatched' },
              { dispatchId: 'ctx_done', dispatchStatus: 'completed' }
            ]
          }
        : undefined
    )
    await pods.open(input)
    chats.push('chat-other')

    const [row] = await pods.list('INFRA-1')

    expect(row.chats.map((chat) => chat.orcaSessionId)).toEqual(['chat-other', 'chat-1'])
    expect(row.orcaSessionId).toBe('chat-1')
    expect(row.workers).toEqual([{ dispatchId: 'ctx_a', state: 'dispatched' }])
  })

  it('keeps a pod suspended when it does not fit again, and resumes it later', async () => {
    const pods = service(succeeding(), new Set(), (method) => empty[method])
    await pods.open({ ...input, noChat: true })
    await pods.release('INFRA-1')
    writeFileSync(
      join(root, 'resume.sh'),
      "cat >/dev/null; echo '0/4 nodes: Insufficient cpu.' >&2; exit 1"
    )

    await expect(pods.open({ ...input, noChat: true })).rejects.toMatchObject({
      code: 'pod_no_capacity'
    })
    expect(await pods.list('INFRA-1')).toMatchObject([{ state: 'suspended' }])

    writeFileSync(
      join(root, 'resume.sh'),
      succeeding().replace('echo created', 'cat >/dev/null; echo resumed')
    )
    expect(await pods.open({ ...input, noChat: true })).toMatchObject({ podReused: true })
    expect(log()).toBe('created\nsuspended\nresumed\n')
  })

  it('takes up a create it was cut out of, and leaves nothing if that fails', async () => {
    const pods = service(
      'echo "retoma=$ORCA_PODS_RETOMA" >> log; echo "Events: FailedMount secret/x" >&2; exit 1'
    )
    upsertEphemeralVmRuntime(root, {
      id: 'INFRA-1-devops',
      recipeId: 'k8s-pod',
      repoId: 'repo',
      repoPath: root,
      status: 'provisioning',
      cleanupStatus: 'not_started',
      createdAt: 1,
      updatedAt: 1
    })

    await expect(pods.open({ ...input, noChat: true })).rejects.toThrow(/^Algo falló al preparar/)

    expect(log()).toBe('retoma=1\n')
    expect(listEphemeralVmRuntimes(root)).toEqual([])
    await expect(pods.open({ ...input, noChat: true })).rejects.toThrow()
    expect(log()).toBe('retoma=1\nretoma=\n')
  })

  it('keeps the record of a pod it already had, however many starts fail', async () => {
    const paired = new Set<string>()
    const pods = service(succeeding(), paired)
    await pods.open({ ...input, noChat: true })
    writeFileSync(join(root, 'create.sh'), 'exit 1')
    paired.clear()

    await expect(pods.open({ ...input, noChat: true })).rejects.toThrow()
    await expect(pods.open({ ...input, noChat: true })).rejects.toThrow()

    expect(listEphemeralVmRuntimes(root).map((record) => record.id)).toEqual(['INFRA-1-devops'])
  })

  it('never opens a pod with another Jira account than its own', async () => {
    const pods = service(succeeding())
    await pods.open({ ...input, noChat: true })

    await expect(pods.open({ ...input, noChat: true, jiraAccount: 'other' })).rejects.toThrow(
      'mounts no other'
    )
  })

  it('wakes a pod asked for while it was being suspended', async () => {
    const pods = service(succeeding(), new Set(), (method) => empty[method])
    await pods.open({ ...input, noChat: true })
    writeFileSync(
      join(root, 'resume.sh'),
      succeeding().replace('echo created', 'cat >/dev/null; echo resumed')
    )

    await Promise.all([pods.release('INFRA-1'), pods.wake('INFRA-1-devops', true)])

    expect(log()).toBe('created\nsuspended\nresumed\n')
  })

  // A suspend that dies after deleting the pod would leave a chat that nothing wakes.
  it('takes a pod as asleep only when its suspend says it is gone', async () => {
    const sent: unknown[] = []
    const pods = service(succeeding(), new Set(), (method) => {
      if (method === 'agent.send') {
        sent.push(method)
        return { status: 'accepted' }
      }
      return empty[method]
    })
    resumable()
    await pods.open({ ...input, noChat: true })
    writeFileSync(join(root, 'suspend.sh'), 'cat >/dev/null; exit 1')

    expect((await pods.release('INFRA-1'))[0]).toMatchObject({ suspended: false })
    expect(pods.asleep('INFRA-1-devops')).toBe(false)

    writeFileSync(
      join(root, 'suspend.sh'),
      'cat >/dev/null; echo "suspend: el pod x ya no está y su copia quedó pendiente" >&2; exit 1'
    )
    expect((await pods.release('INFRA-1'))[0]).toMatchObject({ suspended: true })
    expect(pods.asleep('INFRA-1-devops')).toBe(true)
    queuePending(root, waiting('request-1'))
    await pods.wake('INFRA-1-devops', true)
    await pods.wake('INFRA-1-devops', true)

    expect(log()).toBe('created\nresumed\n')
    expect(sent).toEqual(['agent.send'])
    expect(listPending(root)).toEqual([])
  })

  // The pod died under its record (out of memory, eviction): a message must bring it back.
  it('takes a pod as down only when it no longer answers at all', async () => {
    resumable()
    let silent = false
    const pods = service(succeeding(), new Set(), (method) => {
      if (silent && method === 'status.get') {
        throw new Error('no answer')
      }
      return method === 'agent.send' ? { status: 'accepted' } : empty[method]
    })
    await pods.open({ ...input, noChat: true })

    expect(await pods.lost('INFRA-1-devops')).toBe(false)
    expect(pods.asleep('INFRA-1-devops')).toBe(false)

    silent = true
    expect(await pods.lost('INFRA-1-devops')).toBe(true)
    queuePending(root, waiting('request-1'))
    await pods.wake('INFRA-1-devops', true)

    expect(log()).toBe('created\nresumed\n')
    expect(listPending(root)).toEqual([])
  })

  it('keeps an automatic message for a sleeping pod and delivers it once, on the order', async () => {
    const sent: unknown[] = []
    const pods = service(succeeding(), new Set(), (method) => {
      if (method === 'agent.send') {
        sent.push(method)
        return { status: 'accepted' }
      }
      return empty[method]
    })
    writeFileSync(
      join(root, 'resume.sh'),
      succeeding().replace('echo created', 'cat >/dev/null; echo resumed')
    )
    await pods.open({ ...input, noChat: true })
    await pods.release('INFRA-1')
    sleepSetting(7200)
    queuePending(root, waiting('request-1'))
    queuePending(root, waiting('request-1'))

    expect(await pods.wake('INFRA-1-devops', false)).toBe(false)
    expect(sent).toEqual([])
    expect(pods.wakeFromQueue('orca-k8s-pod-infra-1-devops')).toEqual({
      accepted: true,
      state: 'preparing'
    })
    await pods.release('INFRA-1')

    expect(sent).toEqual(['agent.send'])
    expect(listPending(root)).toEqual([])
  })

  it('wakes a sleeping pod at once for an automatic caller while the queue is off', async () => {
    resumable()
    const pods = service(succeeding(), new Set(), (method) => empty[method])
    const first = await pods.open(input)
    await pods.release('INFRA-1')

    expect(await pods.wake('INFRA-1-devops', false)).toBe(true)
    expect(log()).toBe('created\nsuspended\nresumed\n')
    await pods.release('INFRA-1')
    // The same key and role give the same chat, also from a sleeping pod.
    expect((await pods.open(input)).orcaSessionId).toBe(first.orcaSessionId)
  })

  it('delivers what waits when the queue is turned off', async () => {
    resumable()
    const sent: unknown[] = []
    const pods = service(succeeding(), new Set(), (method) => {
      if (method === 'agent.send') {
        sent.push(method)
        return { status: 'accepted' }
      }
      return empty[method]
    })
    await pods.open({ ...input, noChat: true })
    await pods.release('INFRA-1')
    sleepSetting(7200)
    queuePending(root, waiting('request-1'))

    flushWaiting(root, pods)
    await pods.release('INFRA-1')
    expect(sent).toEqual([])
    sleepSetting(0)
    flushWaiting(root, pods)
    await pods.release('INFRA-1')

    expect(sent).toEqual(['agent.send'])
    expect(listPending(root)).toEqual([])
  })

  it('drops a refused message with its reason and delivers the next one', async () => {
    resumable()
    const sent: unknown[] = []
    let reached = false
    const pods = service(succeeding(), new Set(), (method) => empty[method])
    await pods.open({ ...input, noChat: true })
    const answering = service(succeeding(), new Set(['orca-k8s-pod-infra-1-devops']), (method) => {
      if (method !== 'agent.send') {
        return empty[method]
      }
      if (!reached) {
        reached = true
        throw Object.assign(new PodSessionError('pod_unreachable', 'the chat is closed'), {
          remoteCode: 'agent_unknown'
        })
      }
      sent.push(method)
      return { status: 'accepted' }
    })
    queuePending(root, waiting('request-1'))
    queuePending(root, waiting('request-2', 2))

    await answering.flush('INFRA-1-devops')

    expect(sent).toEqual(['agent.send'])
    expect(listPending(root)).toMatchObject([{ id: 'request-1', refused: 'the chat is closed' }])
  })

  it('keeps a message the pod could not be reached for', async () => {
    const pods = service(succeeding(), new Set(), (method) => {
      if (method === 'agent.send') {
        throw new Error('socket closed')
      }
      return empty[method]
    })
    await pods.open({ ...input, noChat: true })
    queuePending(root, waiting('request-1'))

    await pods.flush('INFRA-1-devops')

    expect(listPending(root)).toEqual([waiting('request-1')])
  })

  it('hands a woken pod what waited before the prompt of the open', async () => {
    resumable()
    const sent: string[] = []
    const pods = service(succeeding(), new Set(), (method) => {
      if (method === 'agent.send' || method === 'agent.launch') {
        sent.push(method)
      }
      return method === 'agent.send' ? { status: 'accepted' } : empty[method]
    })
    await pods.open(input)
    await pods.release('INFRA-1')
    sleepSetting(7200)
    queuePending(root, waiting('request-1'))

    // The pod lost that chat, so this open launches another with its prompt.
    sessions.length = 0
    chats.length = 0
    await pods.open({ ...input, prompt: 'next' })

    expect(sent).toEqual(['agent.launch', 'agent.send', 'agent.launch'])
  })

  const shell = [{ handle: 'shell', incarnationId: 'inc' }]

  it.each([
    ['an idle chat', 'done', [], '', 'slept'],
    ['a working chat', 'working', [], '', 'busy'],
    ['a chat waiting on the person', 'blocked', [], '', 'busy'],
    ['a shell at its prompt', 'done', shell, 'idle', 'slept'],
    ['a shell with a job', 'done', shell, 'busy', 'busy'],
    ['a shell it cannot inspect', 'done', shell, 'unknown', 'busy']
  ])(
    'lets a pod with %s sleep or not: %#',
    async (_case, state, terminals, runningWork, outcome) => {
      let opened = false
      const pods = service(succeeding(), new Set(), (method) =>
        !opened
          ? undefined
          : method === 'agent.list'
            ? { agents: [{ orcaSessionId: 'chat-1', kind: 'chat', state }], truncated: false }
            : method === 'terminal.list'
              ? { terminals, truncated: false }
              : method === 'terminal.inspectProcess'
                ? { process: { runningWork } }
                : empty[method]
      )
      await pods.open(input)
      writeFileSync(join(root, 'suspend.sh'), `cat >> ${join(root, 'payload')}`)
      opened = true

      expect(await pods.sleepIdle('INFRA-1-devops')).toBe(outcome)

      const payload = join(root, 'payload')
      const told = existsSync(payload) && readFileSync(payload, 'utf8').includes('"idle":true')
      expect(told).toBe(outcome === 'slept')
    }
  )

  it('shows the chat on the anchor, and releases the pod when its last chat closes', async () => {
    const pods = service(succeeding(), new Set(), (method) => empty[method])
    await pods.open(input)
    expect([...shown]).toEqual(['chat-1'])

    await pods.closed('INFRA-1-devops', 'chat-1')

    expect(shown.size).toBe(0)
    expect(log()).toBe('created\nsuspended\n')
  })

  it('lets another workspace join a pod only on its branch', async () => {
    const pods = service(succeeding())
    const from = (anchorWorktreeId: string, branch: string) =>
      pods.open({ ...input, noChat: true, anchorWorktreeId, branch })

    await from('repo::/first', 'feature')

    await expect(from('repo::/second', 'other')).rejects.toThrow('another branch')
    await expect(from('repo::/second', 'feature')).resolves.toBeDefined()
  })

  it('releases a pod whose shell sits at its prompt, not one still working', async () => {
    let runningWork = 'running'
    const pods = service(succeeding(), new Set(), (method) => {
      if (method === 'terminal.list') {
        return { terminals: [{ handle: 'term-1', incarnationId: 'inc-1' }], truncated: false }
      }
      if (method === 'terminal.inspectProcess') {
        return { process: { runningWork } }
      }
      return method === 'agent.list' ? { agents: [], truncated: false } : empty[method]
    })
    await pods.open({ ...input, noChat: true })

    expect((await pods.release('INFRA-1'))[0]).toMatchObject({ suspended: false })
    runningWork = 'unverifiable'
    expect((await pods.release('INFRA-1'))[0]).toMatchObject({ suspended: false })
    runningWork = 'idle'
    expect((await pods.release('INFRA-1'))[0]).toMatchObject({ suspended: true })
  })

  it('keeps a pod up while another chat stays open in it', async () => {
    const pods = service(succeeding(), new Set(), (method) => empty[method])
    await pods.open(input)
    updateEphemeralVmRuntimeStatus(root, 'INFRA-1-devops', { podChatIds: ['chat-1', 'chat-2'] })

    await pods.closed('INFRA-1-devops', 'chat-1')
    expect(log()).toBe('created\n')
    // The pod still reads a closed chat by id: listing must not bring its tab back.
    await pods.list('INFRA-1')
    await pods.open({ ...input, noChat: true })
    expect(shown.has('chat-1')).toBe(false)

    await pods.closed('INFRA-1-devops', 'chat-2')
    expect(log()).toBe('created\nsuspended\n')
  })

  it('keeps the tab of a sleeping pod and takes it down only when the ticket releases it', async () => {
    const pods = service(succeeding(), new Set(), (method) => empty[method])
    await pods.open(input)
    updateEphemeralVmRuntimeStatus(root, 'INFRA-1-devops', { status: 'suspended' })
    await pods.showChats()
    expect([...shown]).toEqual(['chat-1'])

    await pods.release('INFRA-1')
    await pods.showChats()
    expect(shown.size).toBe(0)

    writeFileSync(
      join(root, 'resume.sh'),
      succeeding().replace('echo created', 'cat >/dev/null; echo resumed')
    )
    await pods.open(input)
    await pods.showChats()
    expect([...shown]).toEqual(['chat-1'])
  })

  it('never takes a chat of this server that a pod announces', async () => {
    const pods = service(succeeding())
    await pods.open(input)
    chats.push('local-coordinator')

    await pods.list('INFRA-1')

    expect([...shown]).toEqual(['chat-1'])
  })

  it('refuses a chat of this server that a pod names as the one it launched', async () => {
    const pods = service(succeeding(), new Set(), (method) =>
      method === 'agent.launch'
        ? { outcome: { kind: 'structured', sessionId: 'local-coordinator' } }
        : undefined
    )

    await expect(pods.open(input)).rejects.toThrow('not its own')
    expect(listEphemeralVmRuntimes(root)[0].agentSessionId).toBeUndefined()
  })

  it('never repeats the pairing offer of a pod in an error', async () => {
    const pods = service(`echo 'serving orca://pair?code=SECRET' >&2; exit 1`)

    await expect(pods.open(input)).rejects.not.toThrow('SECRET')
  })

  it('opens no "cto" pod by RPC', () => {
    for (const asked of [{ role: 'cto' }, { jiraAccount: 'cto' }]) {
      expect(PodSessionOpenParams.safeParse({ ...input, ...asked }).success).toBe(false)
    }
  })

  it('takes the role variables from a pod born of a chat, and from no other', async () => {
    const asked = join(root, 'persona')
    const pods = service(
      `echo "$ORCA_VM_INSTANCE_ID=$ORCA_PODS_SESION_PERSONA" >> ${asked}\n${succeeding()}`
    )
    const chat = (sessionId: string, instanceId: string) =>
      savePodChatStart(root, sessionId, {
        sessionId,
        instanceId,
        role: 'devops',
        repoId: 'repo',
        worktreeId: `repo::/${sessionId}`,
        fingerprint: 'f',
        createdAt: 1,
        queued: []
      })

    chat('mine', 'WS-7-devops')
    await pods.startChat('mine')
    await pods.open(input)
    // A ticket key that reads like a workspace pod gets nothing of one.
    await pods.open({ ...input, ticket: 'WS-9' })
    chat('in-ticket', 'INFRA-1-devops')
    await pods.startChat('in-ticket')

    expect(readFileSync(asked, 'utf8')).toBe('WS-7-devops=1\nINFRA-1-devops=\nWS-9-devops=\n')
    const born = Object.fromEntries(
      listEphemeralVmRuntimes(root).map((record) => [
        record.id,
        record.podWorkspace?.personSession ?? false
      ])
    )
    expect(born).toEqual({ 'WS-7-devops': true, 'INFRA-1-devops': false, 'WS-9-devops': false })
    expect(PodSessionOpenParams.safeParse({ ...input, personSession: true }).success).toBe(false)
  })

  it('never destroys the pod that a failed or closed chat only joined', async () => {
    const paired = new Set<string>()
    const pods = service(succeeding(), paired)
    await pods.open(input)
    paired.clear()
    writeFileSync(join(root, 'create.sh'), 'exit 1')
    savePodChatStart(root, 'joined', {
      sessionId: 'joined',
      instanceId: 'INFRA-1-devops',
      role: 'devops',
      repoId: 'repo',
      worktreeId: 'repo::/anchors/INFRA-1-devops',
      fingerprint: 'f',
      createdAt: 1,
      queued: [],
      existingPod: true
    })

    await pods.startChat('joined')
    expect(podChatStart(root, 'joined')?.error).toBeTruthy()
    pods.dropChat('joined')
    await pods.release('INFRA-1')

    expect(podChatStart(root, 'joined')).toBeUndefined()
    expect(log()).not.toContain('destroyed')
  })

  it('keeps a pod another chat joined when the chat that asked for it is discarded', async () => {
    const pods = service(succeeding())
    await pods.open(input)
    updateEphemeralVmRuntimeStatus(root, 'INFRA-1-devops', { podChatIds: ['creator', 'joined'] })
    savePodChatStart(root, 'creator', {
      sessionId: 'creator',
      instanceId: 'INFRA-1-devops',
      role: 'devops',
      repoId: 'repo',
      worktreeId: 'repo::/anchors/INFRA-1-devops',
      fingerprint: 'f',
      createdAt: 1,
      queued: [],
      error: 'send failed'
    })

    pods.dropChat('creator')
    await pods.release('INFRA-1')

    expect(podChatStart(root, 'creator')).toBeUndefined()
    expect(log()).not.toContain('destroyed')
  })

  it('never destroys after a failed open, and names the reason', async () => {
    const sessions = service(`echo 'orca-pods: falta en el pod: gh' >&2; exit 1`)

    await expect(sessions.open(input)).rejects.toMatchObject({ code: 'pod_prerequisite_missing' })

    expect(launches).toBe(0)
    expect(() => log()).toThrow()
    expect(listEphemeralVmRuntimes(root)).toEqual([])
  })

  it('keeps the chats and workspace of a pod it has to make again', async () => {
    const paired = new Set<string>()
    const pods = service(succeeding(), paired)
    await pods.open(input)
    paired.clear()

    await pods.open(input)

    expect(listEphemeralVmRuntimes(root)[0]).toMatchObject({
      podChatIds: ['chat-1'],
      podWorkspace: { anchorWorktreeId: 'repo::/anchors/INFRA-1-devops' }
    })
  })

  it('keeps routing to a pod while it is being made again', async () => {
    const paired = new Set<string>()
    const pods = service(`mkdir -p during; cp ./*.json during/\n${succeeding()}`, paired)
    await pods.open(input)
    paired.clear()

    await pods.open(input)

    // A call with no route runs on this server: a pod's terminal would open as a shell here.
    expect(podRoutes(listEphemeralVmRuntimes(join(root, 'during')))).toMatchObject([
      { anchorWorktreeId: 'repo::/anchors/INFRA-1-devops', sessionIds: new Set(['chat-1']) }
    ])
  })

  it('caps what waits for a sleeping chat and starts over an unreadable queue', () => {
    for (let index = 0; index < 20; index++) {
      queuePending(root, waiting(`held-${index}`))
    }
    expect(() => queuePending(root, waiting('one-more'))).toThrow(PodSessionError)
    const huge = { ...waiting('huge'), sessionId: 'chat-2', params: { text: 'x'.repeat(2 ** 23) } }
    expect(() => queuePending(root, huge)).toThrow(PodSessionError)

    writeFileSync(join(root, 'pod-pending-messages.json'), '{"cut')

    expect(listPending(root)).toEqual([])
    expect(readdirSync(root).some((name) => name.includes('.unreadable-'))).toBe(true)
  })

  it('keeps the pod of a failed start it could not clean up', async () => {
    const pods = service(succeeding())
    await pods.open(input)
    // Reads its input first: a script gone before it was written is an EPIPE in the test run.
    writeFileSync(join(root, 'destroy.sh'), 'cat >/dev/null; exit 1')

    await cleanupFailedEphemeralVmStart(
      {
        userDataPath: root,
        repoPath: root,
        recipe: { id: 'k8s-pod', name: 'pod', create: 'true', destroy: 'bash destroy.sh' }
      },
      {
        context: { instanceId: 'INFRA-1-devops', recipeId: 'k8s-pod', repoPath: root },
        recipeResult: { schemaVersion: 1, pairingCode, projectRoot: '/home/orca/repo' }
      }
    )

    expect(listEphemeralVmRuntimes(root)[0]).toMatchObject({
      status: 'cleanup_failed',
      podChatIds: ['chat-1'],
      podWorkspace: { anchorWorktreeId: 'repo::/anchors/INFRA-1-devops' }
    })
  })

  const fillRegistry = (): void => {
    const path = join(root, 'orca-ephemeral-vm-runtimes.json')
    const held = existsSync(path) ? readFileSync(path, 'utf8') : '{"version":1,"runtimes":[]}'
    writeFileSync(path, held.padEnd(1024 * 1024 - 1024, ' '))
  }

  it('refuses a new pod before making it when the registry is full', async () => {
    const pods = service(succeeding())
    fillRegistry()

    await expect(pods.open(input)).rejects.toMatchObject({ code: 'pod_registry_full' })

    expect(() => log()).toThrow()
    expect(listEphemeralVmRuntimes(root)).toEqual([])
  })

  it('keeps the record of a pod it cannot make again because the registry is full', async () => {
    const paired = new Set<string>()
    const pods = service(succeeding(), paired)
    await pods.open(input)
    paired.clear()
    const held = listEphemeralVmRuntimes(root)[0]
    fillRegistry()

    await expect(pods.open(input)).rejects.toMatchObject({ code: 'pod_registry_full' })

    expect(listEphemeralVmRuntimes(root)).toEqual([held])
    expect(log()).toBe('created\n')
  })

  it.each([
    'el pod orca-k8s-pod-x no quedó PodScheduled',
    'no cabe otra sesión en el nodo sauvage: 16 de 16; duerme o cierra una'
  ])('reports no capacity for "%s"', async (reason) => {
    const pods = service(`echo 'orca-pods: ${reason}' >&2; exit 1`)

    await expect(pods.open(input)).rejects.toMatchObject({ code: 'pod_no_capacity' })
  })

  it('forgets a pod destroyed outside this Orca and makes it again', async () => {
    const paired = new Set<string>()
    const pods = service(succeeding(), paired, (method) => empty[method])
    await pods.open({ ...input, noChat: true })
    await pods.release('INFRA-1')
    paired.clear()

    expect(await pods.release('INFRA-1')).toEqual([])
    expect(await pods.list('INFRA-1')).toEqual([])
    expect(await pods.open({ ...input, noChat: true })).toMatchObject({ podReused: false })
    expect(log()).toBe('created\nsuspended\ncreated\n')
  })

  it('does not call asleep a running pod whose pairing is gone', async () => {
    const paired = new Set<string>()
    const pods = service(succeeding(), paired, (method) => empty[method])
    await pods.open({ ...input, noChat: true })
    paired.clear()

    expect(await pods.sleepIdle('INFRA-1-devops')).toBe('kept')
  })

  it('never destroys a pod this Orca already had paired', async () => {
    const sessions = service(
      `echo 'el pod ya es de otro rol' >&2; exit 1`,
      new Set(['orca-k8s-pod-infra-1-devops'])
    )

    await expect(sessions.open(input)).rejects.toMatchObject({ code: 'pod_start_failed' })

    expect(() => log()).toThrow()
  })

  it('gives a chat answered before its pod one pod chat and its messages in order', async () => {
    const creates: unknown[] = []
    const accepted: string[] = []
    let failures = 1
    const pods = service(succeeding(), new Set(), (method) =>
      method === 'agentSession.create' ? { ok: true, value: { fence: 3 } } : undefined
    )
    const deps: PodSessionDeps = Reflect.get(pods, 'deps')
    const call = deps.call
    deps.call = async (environment, method, params, timeoutMs) => {
      if (method === 'agentSession.create') {
        creates.push(params)
      }
      if (method === 'agentSession.send') {
        const send = z
          .object({ envelope: z.object({ clientOperationId: z.string() }) })
          .parse(params)
        if (send.envelope.clientOperationId === 'second' && failures-- > 0) {
          throw new PodSessionError('pod_unreachable', 'gone')
        }
        accepted.push(send.envelope.clientOperationId)
        return { ok: true, value: {} }
      }
      return await call(environment, method, params, timeoutMs)
    }
    const message = (id: string) => ({
      envelope: { clientOperationId: id },
      body: { blocks: [{ type: 'text' }] }
    })
    savePodChatStart(root, 'client-chat', {
      sessionId: 'client-chat',
      instanceId: 'CHAT-1-devops',
      role: 'devops',
      repoId: 'repo',
      worktreeId: 'repo::/mine',
      fingerprint: 'print',
      createdAt: 1,
      queued: [message('first'), message('second')]
    })

    await pods.startChat('client-chat')
    expect(podChatStart(root, 'client-chat')).toMatchObject({
      error: 'gone',
      queued: [message('second')]
    })
    await pods.startChat('client-chat')

    expect(accepted).toEqual(['first', 'second'])
    expect(creates).toHaveLength(2)
    expect(creates[1]).toEqual(creates[0])
    expect(podChatStart(root, 'client-chat')).toBeUndefined()
    expect(listEphemeralVmRuntimes(root)[0]).toMatchObject({
      podChatIds: ['client-chat'],
      podWorkspace: { anchorWorktreeId: 'repo::/mine' }
    })
    expect(log()).toBe('created\n')
  })
})
