import { readTextOrFileFlag } from '../arguments/command-body-input'
import { getOptionalStringFlag, getRequiredStringFlag } from '../arguments/flags'
import type { CommandHandler } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import type {
  PodSessionOpenResult,
  PodSessionReleaseRow,
  PodSessionRow
} from '../../shared/remote-runtime/pod-sessions'

// A pod can take minutes to schedule, clone and start.
const OPEN_TIMEOUT_MS = 1_200_000

export const POD_HANDLERS: Record<string, CommandHandler> = {
  'pod open': async ({ flags, client, cwd, json }) => {
    const response = await client.call<PodSessionOpenResult>(
      'podSession.open',
      {
        ticket: getRequiredStringFlag(flags, 'ticket'),
        role: getRequiredStringFlag(flags, 'role'),
        jiraAccount: getRequiredStringFlag(flags, 'jira-account'),
        repo: getRequiredStringFlag(flags, 'repo'),
        model: getOptionalStringFlag(flags, 'model'),
        title: getOptionalStringFlag(flags, 'title'),
        prompt: await readTextOrFileFlag(flags, cwd, 'prompt', false),
        parentWorktree: getOptionalStringFlag(flags, 'parent-worktree'),
        ...(flags.has('no-chat') ? { noChat: true } : {})
      },
      { timeoutMs: OPEN_TIMEOUT_MS }
    )
    printResult(
      response,
      json,
      (opened) =>
        `${opened.environment} ${opened.projectRoot} ${opened.orcaSessionId ?? 'no chat'}${
          opened.lineageError ? `\nlineage: ${opened.lineageError}` : ''
        }`
    )
  },
  'pod release': async ({ flags, client, json }) => {
    const response = await client.call<{ pods: PodSessionReleaseRow[] }>(
      'podSession.release',
      { ticket: getRequiredStringFlag(flags, 'ticket') },
      { timeoutMs: OPEN_TIMEOUT_MS }
    )
    printResult(response, json, ({ pods }) =>
      pods.length === 0
        ? 'No running ticket pods.'
        : pods
            .map(
              (pod) => `${pod.environment} ${pod.suspended ? 'suspended' : `kept: ${pod.reason}`}`
            )
            .join('\n')
    )
  },
  'pod list': async ({ flags, client, json }) => {
    const response = await client.call<{ sessions: PodSessionRow[] }>('podSession.list', {
      ticket: getOptionalStringFlag(flags, 'ticket')
    })
    printResult(response, json, ({ sessions }) =>
      sessions.length === 0
        ? 'No ticket pods.'
        : sessions
            .map(
              (row) =>
                `${row.ticket} ${row.role} ${row.state} ${row.environment ?? '-'} ${row.orcaSessionId ?? '-'}`
            )
            .join('\n')
    )
  }
}
