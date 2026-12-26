import { afterEach, describe, expect, it } from 'vitest';
import type { Observation } from '../../../shared/src/observability/v1/index.ts';
import { openObservability, type ObservabilityHost } from '../observability/host.ts';
import type { DelegateBackend } from './backend.js';
import type { GitRunner } from './context.js';
import { DelegateJobs } from './jobs.js';
import { WorkspaceLimiter } from './limiter.js';

const noGit: GitRunner = async () => {
  throw new Error('no git');
};

let host: ObservabilityHost | undefined;

afterEach(async () => {
  await host?.close();
  host = undefined;
});

describe('DelegateJobs 观测 operationId 边界（项4）', () => {
  it('符合 DLG_RE 的随机委派编号写入 operationId；旧格式（Agy 原生会话编号）不写入 operationId', async () => {
    host = await openObservability();
    const accepted: Observation[] = [];
    const orig = host.sink.tryRecord.bind(host.sink);
    host.sink.tryRecord = (record: Observation) => {
      const ok = orig(record);
      if (ok) accepted.push(record);
      return ok;
    };

    const backend: DelegateBackend = {
      id: 'agy',
      label: 'Agy',
      available: () => true,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async () => ({ stopReason: 'end_turn', response: 'ok', sessionId: 'native-agy-sess-1234', toolCalls: 0 }),
    };
    const jobs = new DelegateJobs({
      sessionId: 'sess-1',
      limiter: new WorkspaceLimiter(),
      git: noGit,
      retryDelaysMs: [0, 0, 0],
    });
    const ctx = { cwd: '/work', backend, agents: { configDir: '', cwd: '/work', disabled: [] } };
    const signal = new AbortController().signal;

    // 1. 新委派任务：conversationId 符合 DLG_RE (dlg_<24 hex>)，应写入 operationId
    await jobs.callTool('delegate', { agent: 'research', description: 'd1', prompt: 'hi', run_in_background: false }, ctx, 'tu-1', signal);
    const exec1 = accepted.find(r => r.name === 'delegate.execute');
    expect(exec1?.ids?.operationId).toMatch(/^dlg_[0-9a-f]{24}$/);

    // 2. 续跑旧格式 Agy 原生会话编号（符合 LEGACY_CONV_RE，不符合 DLG_RE）：不得写入 operationId
    accepted.length = 0;
    const legacyId = '11111111-2222-4333-8444-555555555555';
    await jobs.callTool('delegate', { agent: 'research', description: 'd2', prompt: 'continue', conversation_id: legacyId, run_in_background: false }, ctx, 'tu-2', signal);
    const spans2 = accepted.filter(r => r.name === 'delegate.queue' || r.name === 'delegate.execute');
    expect(spans2.length).toBeGreaterThanOrEqual(1);
    for (const sp of spans2) {
      expect(sp.ids?.operationId).toBeUndefined();
    }
  });
});
