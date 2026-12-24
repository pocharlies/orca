import { AsyncResource } from 'node:async_hooks'
import {
  withPodTerminalGrant,
  type PodTerminalGrant
} from '../../../providers/pod-pty/pod-terminal-authority'
import { isPersonsNewChat } from '../methods/pod-sessions/pod-chat-callers'
import type { RpcContext } from '../core'

/** What a person does to open, type in, resize or close a terminal; a new workspace opens one. */
const TERMINAL_CALL = /^(?:(?:terminal|session\.tabs|layout)\.|worktree\.create$)/

/** Who the transport says is calling, when that may drive a pod terminal. */
export function podTerminalCaller(context: RpcContext): PodTerminalGrant | null {
  const { caller, clientKind } = context
  if (!caller || caller.kind === 'local-cli' || !isPersonsNewChat(context)) {
    return null
  }
  if (caller.kind === 'desktop') {
    return { caller: 'desktop', deviceId: null }
  }
  return { caller: clientKind === 'mobile' ? 'mobile' : 'paired', deviceId: caller.deviceId }
}

/** A method's handler, run under its caller's grant when it is a terminal call. */
export function podScoped<P, A extends unknown[], R>(method: {
  name: string
  handler: (params: P, context: RpcContext, ...rest: A) => R
}): (params: P, context: RpcContext, ...rest: A) => R {
  return (params, context, ...rest) =>
    inPodTerminalScope(method.name, context, (scoped) => method.handler(params, scoped, ...rest))
}

/** Runs a terminal call with its caller's grant, which its input frames keep after it returns. */
export function inPodTerminalScope<T>(
  method: string,
  context: RpcContext,
  work: (context: RpcContext) => T
): T {
  const grant = TERMINAL_CALL.test(method) ? podTerminalCaller(context) : null
  if (!grant) {
    return work(context)
  }
  return withPodTerminalGrant(grant, () => {
    const register = context.registerBinaryStreamHandler
    return work(
      register
        ? {
            ...context,
            registerBinaryStreamHandler: (streamId, handler) =>
              register(streamId, AsyncResource.bind(handler))
          }
        : context
    )
  })
}
