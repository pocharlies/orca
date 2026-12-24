import type { CommandSpec } from '../discovery/command-spec'
import { CLI_GLOBAL_FLAGS as GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'

export const POD_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['pod', 'open'],
    summary: 'Create or reuse the pod of a ticket and role, with its chat',
    usage:
      'orca pod open --ticket <KEY> --role <role> --jira-account <account> --repo <selector> [--model <id>] [--title <text>] [--prompt <text>|--prompt-file <path|->] [--no-chat] [--parent-worktree <selector>] [--json]',
    allowedFlags: [
      ...GLOBAL_FLAGS,
      'ticket',
      'role',
      'jira-account',
      'repo',
      'model',
      'title',
      'prompt',
      'prompt-file',
      'no-chat',
      'parent-worktree'
    ],
    booleanFlags: ['no-chat'],
    notes: [
      'A repeat returns the same pod and chat. The prompt is sent only when this call creates the chat.',
      'A chat needs --model. --no-chat leaves the pod ready for a worker you start with `orca orchestration worker-start --on <environment>`.',
      '--parent-worktree takes folder:<id> or id:<worktreeId> of this Orca. If it cannot be set, the answer says why in lineageError.',
      'Fails with its reason when the pod cannot be had; it never opens the chat on this Orca instead.'
    ],
    examples: [
      'orca pod open --ticket INFRA-12 --role devops --jira-account maker --repo name:app --model claude-sonnet-5-6 --json'
    ]
  },
  {
    path: ['pod', 'release'],
    summary: "Suspend a ticket's pods that have nothing active",
    usage: 'orca pod release --ticket <KEY> [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'ticket'],
    notes: [
      'A pod with a chat, agent, busy terminal or worker stays up, as does one that does not answer. The output says why.'
    ],
    examples: ['orca pod release --ticket INFRA-12 --json']
  },
  {
    path: ['pod', 'list'],
    summary: 'List ticket pods with their chat and workers',
    usage: 'orca pod list [--ticket <KEY>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'ticket'],
    notes: [
      'States: preparing, live, idle (pod up, no chat), suspended, unknown (the pod did not answer). It never wakes a pod.'
    ],
    examples: ['orca pod list --ticket INFRA-12 --json']
  }
]
