// PROTOTIPO INFRA-1884, no se fusiona: un chat contestado como creado sin agente, para ver qué hace
// la app oficial. Solo chats de Antigravity en el daemon de pruebas.
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agentSessionRefusalError } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import { getAppEnvironment } from '../../../../shared/app-lifecycle/app-environment'
import { field } from '../../pod-sessions/pod-session-routes'
import type { RpcContext, RpcRequest } from '../core'

type Proto = {
  worktreeId: string
  createdAt: number
  queued: { messageId: string; text: string }[]
}

const file = (): string => join(getAppEnvironment().getPath('userData'), 'infra1884-proto.json')

function read(): Record<string, Proto> {
  try {
    return JSON.parse(readFileSync(file(), 'utf8'))
  } catch {
    return {}
  }
}

const write = (all: Record<string, Proto>): void => writeFileSync(file(), JSON.stringify(all))

const cursor = { epoch: 'proto', sequence: 1 }

function queuedOf(proto: Proto): unknown[] {
  return proto.queued.map((message, index) => ({
    messageId: message.messageId,
    position: index + 1,
    state: 'waiting',
    body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: message.text }] }
  }))
}

function page(sessionId: string, proto: Proto): Record<string, unknown> {
  return {
    sessionId,
    epoch: cursor.epoch,
    fence: 1,
    direction: 'tail',
    items: [
      {
        itemId: 'proto-preparing',
        revision: 1,
        sequence: 1,
        observedAt: proto.createdAt,
        body: { kind: 'status', text: 'Preparando el pod…' }
      }
    ],
    removedItemIds: [],
    submissions: [],
    window: { oldest: cursor, newest: cursor, nextCursor: cursor },
    liveCursor: cursor,
    hasOlder: false,
    hasNewer: false,
    queuedMessages: queuedOf(proto)
  }
}

const watchers = new Map<string, Set<() => void>>()

export async function answerButtonProto(
  request: RpcRequest,
  params: unknown,
  context: RpcContext,
  emit?: (result: unknown) => void
): Promise<{ handled: false } | { handled: true; result: unknown }> {
  const { method } = request
  // The official phone's new-tab menu starts chats with agent.launch, not agentSession.create.
  const launch = method === 'agent.launch' || method === 'agent.launchReplay'
  if (!launch && !method.startsWith('agentSession.') && !method.startsWith('session.tabs.')) {
    return { handled: false }
  }
  const all = read()
  if (launch) {
    const agent = field(params, 'agent')
    console.log('[proto]', method, String(agent))
    if (agent === 'gemini') {
      throw agentSessionRefusalError(
        'structured_agent_session_unsupported',
        { reason: 'clientCapabilityMissing' },
        'Prueba INFRA-1884: este chat no se puede preparar.'
      )
    }
    if (agent !== 'antigravity') {
      return { handled: false }
    }
    const { id } = await context.runtime.showManagedWorktree(
      String(field(field(params, 'target'), 'worktree')),
      undefined,
      { matchFolders: true }
    )
    const launched = String(field(params, 'sessionId') ?? randomUUID())
    write({
      ...all,
      [launched]: all[launched] ?? { worktreeId: id, createdAt: Date.now(), queued: [] }
    })
    await context.runtime.showRemoteChatTab(id, launched)
    const tabId = `agent-session:${launched}`
    const outcome = { kind: 'structured', sessionId: launched, handle: tabId, tabId }
    const receipt = {
      mode: 'structured',
      preferred: 'structured',
      reason: 'requested',
      detail: '-'
    }
    return { handled: true, result: { outcome, worktreeId: id, receipt } }
  }
  if (method.startsWith('session.tabs.')) {
    for (const [sessionId, proto] of Object.entries(all)) {
      await context.runtime.showRemoteChatTab(proto.worktreeId, sessionId)
    }
    return { handled: false }
  }
  const sessionId = String(
    field(params, 'sessionId') ?? field(field(params, 'envelope'), 'sessionId') ?? ''
  )
  const create = method === 'agentSession.create' && field(params, 'agent') === 'antigravity'
  let proto = all[sessionId]
  if (sessionId && (create || proto)) {
    console.log('[proto]', method, sessionId.slice(0, 8))
  }
  // Architect test 2: does a refused create open a local terminal in the official app?
  if (method === 'agentSession.create' && field(params, 'agent') === 'gemini') {
    console.log('[proto] refuse', sessionId.slice(0, 8))
    throw agentSessionRefusalError(
      'structured_agent_session_unsupported',
      { reason: 'clientCapabilityMissing' },
      'Prueba INFRA-1884: este chat no se puede preparar.'
    )
  }
  if (create) {
    if (!proto) {
      const { id } = await context.runtime.showManagedWorktree(
        String(field(params, 'worktree')),
        undefined,
        { matchFolders: true }
      )
      proto = { worktreeId: id, createdAt: Date.now(), queued: [] }
      write({ ...all, [sessionId]: proto })
    }
    await context.runtime.showRemoteChatTab(proto.worktreeId, sessionId)
    const first = field(params, 'firstMessage')
    const firstId = field(first, 'clientMessageId')
    const value = {
      sessionId,
      fence: 1,
      page: page(sessionId, proto),
      unconfirmedClientMessageIds: [],
      ...(typeof firstId === 'string'
        ? {
            firstMessage: {
              clientMessageId: firstId,
              fence: 1,
              payloadFingerprint: 'proto',
              dispatchState: 'pending',
              providerItemId: null,
              reason: null,
              submittedAt: proto.createdAt,
              resolvedAt: null
            }
          }
        : {})
    }
    return { handled: true, result: { ok: true, replayed: false, fence: 1, cursor, value } }
  }
  if (!proto) {
    return { handled: false }
  }
  if (method === 'agentSession.history') {
    return { handled: true, result: { ok: true, page: page(sessionId, proto) } }
  }
  if (method === 'agentSession.send') {
    const envelope = field(params, 'envelope')
    const messageId = String(field(envelope, 'clientOperationId'))
    const blocks = field(field(params, 'body'), 'blocks')
    const text = Array.isArray(blocks)
      ? blocks.map((block) => String(field(block, 'text') ?? '')).join('')
      : ''
    if (!proto.queued.some((message) => message.messageId === messageId)) {
      proto.queued.push({ messageId, text })
      write({ ...all, [sessionId]: proto })
    }
    watchers.get(sessionId)?.forEach((notify) => notify())
    const queued = { messageId, position: proto.queued.length, state: 'waiting' }
    const value = { clientMessageId: messageId, queued }
    return { handled: true, result: { ok: true, replayed: false, fence: 1, cursor, value } }
  }
  if (method === 'agentSession.subscribe' && emit) {
    const publish = (): void => {
      const current = read()[sessionId]
      if (current) {
        emit({
          type: 'snapshot',
          sessionId,
          fence: 1,
          page: page(sessionId, current),
          queuedMessages: queuedOf(current)
        })
      }
    }
    const set = watchers.get(sessionId) ?? new Set()
    watchers.set(sessionId, set.add(publish))
    publish()
    await new Promise<void>((resolve) => {
      if (context.signal?.aborted) {
        resolve()
      }
      context.signal?.addEventListener('abort', () => resolve(), { once: true })
    })
    set.delete(publish)
    return { handled: true, result: { type: 'end' } }
  }
  // Holds, reveals, options and the rest: an empty success, logged above to learn what the app asks.
  return { handled: true, result: { ok: true } }
}
