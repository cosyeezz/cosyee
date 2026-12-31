import { expect, it } from 'vitest';
import { RunAttempt } from './attempt.js';
import type { DelegateBackend } from './backend.js';
import type { DelegateCtx, DelegateRouteChoice, Job } from './jobTypes.js';
import { runOptions } from './runOptions.js';

const attempt = new RunAttempt({ id: 'fake' } as DelegateBackend, 'slot', '');
const data = {
  job: { conversationId: 'session', taskId: `task_${'a'.repeat(32)}`, agent: { tools: [] }, cwdExplicit: true } as unknown as Job,
  ctx: { readOnly: true } as DelegateCtx, attempt, rec: null, routed: { accountId: 'route' } as DelegateRouteChoice,
  cwd: '/work', prompt: 'p', agentReadOnly: true, systemPrompt: 's', disallowedTools: [], mcpServers: [], attach: false,
};

it('新会话带路线，空禁用和同步列表不传，保留显式空工具集', () => {
  expect(runOptions(data)).toStrictEqual({
    cwd: '/work', cwdExplicit: true, prompt: 'p', taskId: `task_${'a'.repeat(32)}`, systemPrompt: 's', signal: attempt.ctl.signal,
    readOnly: true, agentReadOnly: true, tools: [], routeAccountId: 'route',
  });
});

it('续接绑定优先于路线，远端接回保留来源和父会话', () => {
  const origin = { sessionId: 'parent', title: 'title' };
  const rec = { backend: 'remote', accountId: 'bound', sessionId: 's', agent: 'agent', cwd: '/work', createdAt: 1 };
  const opts = runOptions({ ...data, rec, origin, parentSessionId: 'parent', attach: true });
  expect(opts).toMatchObject({ origin, parentSessionId: 'parent', attach: true, accountId: 'bound', sessionId: 's' });
  expect(opts).not.toHaveProperty('routeAccountId');
});
