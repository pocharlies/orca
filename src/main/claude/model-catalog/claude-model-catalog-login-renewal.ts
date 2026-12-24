import { claudeLoginRenewalDue } from '../../claude-accounts/runtime-auth/claude-login-renewal-due'
import { AgentModelCatalogListingDeferredError } from '../../native-chat/agent-model-catalog/agent-model-catalog-failures'

// Keep the saved list instead: a listing renewing the login can exit before saving it.
export async function skipWhileLoginRenewalDue(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<void> {
  if (await claudeLoginRenewalDue(env, undefined, signal)) {
    throw new AgentModelCatalogListingDeferredError('Claude login renewal is due')
  }
}
