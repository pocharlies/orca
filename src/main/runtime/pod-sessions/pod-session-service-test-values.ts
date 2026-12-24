export const pairingCode = `orca://pair?code=${Buffer.from(
  JSON.stringify({
    v: 2,
    endpoint: 'ws://pod.invalid:6767',
    deviceToken: 'token',
    publicKeyB64: Buffer.alloc(32, 7).toString('base64')
  })
).toString('base64url')}`

export const input = {
  ticket: 'INFRA-1',
  role: 'devops',
  jiraAccount: 'maker',
  repo: 'name:app',
  model: 'claude-sonnet-5-6'
}

export const waiting = (id: string, since = 1) => ({
  instanceId: 'INFRA-1-devops',
  sessionId: 'chat-1',
  id,
  method: 'agent.send' as const,
  params: { id: 'chat-1', text: id },
  since,
  person: false
})
