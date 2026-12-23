import { isPersonRpcCaller } from '../../callers/rpc-caller-identity'
import type { RpcContext } from '../../core'

type Caller = Pick<RpcContext, 'caller' | 'plugin' | 'clientKind' | 'callerScope'>

/** A new chat or workspace a person asks for from an app: not the CLI, a bot or a plugin. */
export function isPersonsNewChat(context: Caller): boolean {
  return isPersonRpcCaller(context) && context.callerScope?.kind !== 'bot-share'
}

/** `agent.launch` is also how the CLI, automations and other servers start agents, so only the
 *  desktop's own window and a paired phone are taken over. */
export function isPersonsAppLaunch(context: Caller): boolean {
  const { caller, clientKind, callerScope } = context
  return (
    isPersonsNewChat(context) &&
    (caller?.kind === 'desktop' || (clientKind === 'mobile' && callerScope?.kind === 'mobile'))
  )
}
