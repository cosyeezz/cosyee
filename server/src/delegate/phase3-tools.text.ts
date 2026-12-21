import type { AgentName } from './phase3-tools.contract.js';

export const agentText = {
  AgentList: {
    description: 'List available types, machines, engines, models, accounts, quotas and capacity.',
    fields: { query: 'Match a type or its details.', machine: 'Filter by machine.' },
  },
  AgentStart: {
    description: 'Start asynchronously and return sessionId and any taskId, attemptId or messageId. No conversation context is inherited. Delegates send a resultId on completion; independent sessions reply by message.',
    fields: {
      description: 'Short display label.', message: 'Complete, self-contained instructions.',
      type: 'Agent type. Defaults to the configured role.', mode: 'Delegate (default) or independent session.',
      machine: 'Destination machine; defaults to local.', engine: 'Override the configured engine.',
      model: 'Override the configured model.', effort: 'Override the configured effort.',
      account: 'Select an available account instead of automatic selection.',
      cwd: 'Absolute destination directory. Defaults to the current local directory or remote shared workspace.',
      skills: 'Authorized skills to preload on the first turn only.',
    },
  },
  AgentAppend: {
    description: 'Send a follow-up asynchronously in the existing session, preserving its context.',
    fields: { sessionId: 'Target session ID.', message: 'Follow-up message.', mode: 'Steer (default) or queue after the current turn.' },
  },
  AgentCancel: {
    description: 'Request cancellation of the current execution. This does not confirm termination or undo changes. Read any returned partialResultId with AgentResult.',
    fields: { sessionId: 'Target session ID.' },
  },
  AgentResult: {
    description: 'Read a finished result, including available partial output after cancellation. Wait for notification; this cannot poll progress. Reading the last page marks it read.',
    fields: { resultId: 'Result ID from the notification.', offset: 'Character offset from the previous page; defaults to zero.' },
  },
} satisfies Record<AgentName, { description: string; fields: Record<string, string> }>;
