import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listEphemeralVmRuntimes } from '../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import { PodSessionService, type PodSessionDeps } from './pod-session-service'

const pairingCode = `orca://pair?code=${Buffer.from(
  JSON.stringify({
    v: 2,
    endpoint: 'ws://pod.invalid:6767',
    deviceToken: 'token',
    publicKeyB64: Buffer.alloc(32, 7).toString('base64')
  })
).toString('base64url')}`

const input = {
  ticket: 'INFRA-1',
  role: 'devops',
  jiraAccount: 'maker',
  repo: 'name:app',
  model: 'claude-sonnet-5-6'
}

describe.skipIf(process.platform === 'win32')('ticket pod sessions', () => {
  let root: string
  let launches: number
  let chats: string[]

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pod-sessions-'))
    launches = 0
    chats = []
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  function service(create: string, paired = new Set<string>()): PodSessionService {
    writeFileSync(join(root, 'create.sh'), create)
    writeFileSync(join(root, 'destroy.sh'), `echo destroyed >> ${join(root, 'log')}`)
    const deps: PodSessionDeps = {
      userDataPath: root,
      showRepo: async () => ({ id: 'repo', path: root }),
      resolveRecipe: async () => ({
        id: 'k8s-pod',
        name: 'pod',
        create: 'bash create.sh',
        destroy: 'bash destroy.sh'
      }),
      environments: {
        has: async (name) => paired.has(name),
        pair: async (name) => {
          paired.add(name)
          return 'environment-id'
        }
      },
      call: async (_environment, method) => {
        if (method === 'agent.list') {
          return { agents: chats.map((orcaSessionId) => ({ orcaSessionId })) }
        }
        if (method === 'agent.launch') {
          launches += 1
          chats.push(`chat-${launches}`)
          return { outcome: { kind: 'structured', sessionId: `chat-${launches}` } }
        }
        return {}
      },
      workersOn: async () => [],
      wait: async () => {}
    }
    return new PodSessionService(deps)
  }

  const succeeding = (): string =>
    `echo created >> ${join(root, 'log')}
echo '{"schemaVersion":1,"pairingCode":"${pairingCode}","projectRoot":"/home/orca/repo"}'`

  const log = (): string => readFileSync(join(root, 'log'), 'utf8')

  it('makes one pod and one chat for concurrent and repeated opens', async () => {
    const sessions = service(succeeding())

    const [first, second] = await Promise.all([sessions.open(input), sessions.open(input)])
    const third = await sessions.open(input)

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

  it('removes a new pod that failed to start and names the reason', async () => {
    const sessions = service(`echo 'orca-pods: falta en el pod: gh' >&2; exit 1`)

    await expect(sessions.open(input)).rejects.toMatchObject({ code: 'pod_prerequisite_missing' })

    expect(launches).toBe(0)
    expect(log()).toBe('destroyed\n')
    expect(listEphemeralVmRuntimes(root)).toEqual([])
  })

  it('never destroys a pod this Orca already had paired', async () => {
    const sessions = service(
      `echo 'el pod ya es de otro rol' >&2; exit 1`,
      new Set(['orca-k8s-pod-infra-1-devops'])
    )

    await expect(sessions.open(input)).rejects.toMatchObject({ code: 'pod_start_failed' })

    expect(() => log()).toThrow()
  })
})
