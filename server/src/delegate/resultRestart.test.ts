import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { DelegateNotification } from '@cosyee/shared';
import type { DelegateBackend } from './backend.js';
import { RESULT_CHUNK } from './format.js';
import { DelegateJobs } from './jobs.js';
import type { DelegateCtx } from './jobTypes.js';
import { WorkspaceLimiter } from './limiter.js';
import { DelegateRecorder } from './recordFixture.js';

it('SQLite 重开保留各 51 项待投和未读，读最早一项只清除自己的引用', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-many-'));
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const open = () => {
    const rec = new DelegateRecorder(cwd);
    return { rec, jobs: new DelegateJobs({ sessionId, ...rec.ports(sessionId) }) };
  };
  try {
    const first = open();
    const notices = Array.from({ length: 102 }, (_, i) => {
      const conversationId = `dlg_${i.toString(16).padStart(24, '0')}`;
      const result = `仅正文可见-${i}`;
      const n: DelegateNotification = {
        conversationId, taskId: `task_${i.toString(16).padStart(32, '0')}`, toolUseId: `call_${i}`,
        description: `任务${i}`, status: 'done', result, resultId: first.jobs['persistence'].storeResult(result, conversationId),
      };
      first.jobs['notifications'].enqueue(n, false);
      if (i % 2 === 0) first.jobs.ackNotification(n);
      return n;
    });
    await first.jobs.flushPersist(true);
    first.jobs.beginClosing();
    await first.rec.close();
    const second = open();
    const state = second.jobs.delegateStatus();
    for (const n of notices) expect(state).toContain(n.resultId);
    expect(state).not.toContain('仅正文可见');
    expect(second.jobs.pendingNotifications()).toHaveLength(51);
    expect(second.jobs.unreadResultIds(sessionId)).toHaveLength(51);
    const read = await second.jobs.callTool('AgentResult', { result_id: notices[0]!.resultId },
      { cwd, agents: { cwd, configDir: cwd, disabled: [] }, backend: {
        id: 'claude', label: 'read-only fixture', available: () => false,
        models: async () => ({ models: [], current: null, at: 0 }),
        run: async () => { throw new Error('读取结果不能启动引擎'); },
      } }, 'read', new AbortController().signal);
    expect(JSON.parse(read.content[0].text)).toMatchObject({ body: '仅正文可见-0', eof: true });
    await second.jobs.flushPersist(true);
    second.jobs.beginClosing();
    await second.rec.close();
    const third = open();
    expect(third.jobs.pendingNotifications()).toHaveLength(51);
    expect(third.jobs.unreadResultIds(sessionId)).toHaveLength(50);
    expect(third.jobs.delegateStatus()).not.toContain(notices[0]!.resultId);
    third.jobs.beginClosing();
  } finally {
    await DelegateRecorder.closeAll();
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
});

it('近期 AgentResult 分页中断后重开 SQLite 续读，读完再重开未读不复活', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-result-'));
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const response = 'a'.repeat(RESULT_CHUNK) + '第二页全文';
  const backend: DelegateBackend = {
    id: 'claude', label: 'Fake', available: () => true,
    models: async () => ({ models: [], current: null, at: 0 }),
    run: async () => ({ sessionId: 'bk_1', response, stopReason: 'end_turn', toolCalls: 0 }),
  };
  const ctx: DelegateCtx = {
    cwd, backend, backendFor: id => id === backend.id ? backend : null,
    agents: { cwd, configDir: cwd, disabled: [] },
  };
  const signal = new AbortController().signal;
  const notices: DelegateNotification[] = [];
  const open = () => {
    const recorder = new DelegateRecorder(cwd);
    const jobs = new DelegateJobs({
      sessionId, limiter: new WorkspaceLimiter(), git: async () => '',
      onFinish: n => notices.push(n), ...recorder.ports(sessionId),
    });
    return { jobs, recorder };
  };
  try {
    const first = open();
    const start = await first.jobs.callTool('AgentStart', {
      type: 'general-purpose', description: '分页', prompt: 'run',
    }, ctx, 'toolu_start', signal);
    expect(start.isError).toBeUndefined();
    await vi.waitFor(() => expect(notices).toHaveLength(1));
    first.jobs.ackNotification(notices[0]!);
    const result_id = notices[0]!.resultId!;
    const read = async (jobs: DelegateJobs, offset = 0) => {
      const res = await jobs.callTool('AgentResult', { result_id, offset }, ctx, `toolu_${offset}`, signal);
      expect(res.isError).toBeUndefined();
      return JSON.parse(res.content[0].text);
    };
    const page = await read(first.jobs);
    expect(page).toMatchObject({ result_id, eof: false, offset: RESULT_CHUNK });
    expect(first.jobs.unreadResultIds(sessionId)).toEqual([result_id]);
    await first.jobs.flushPersist();
    first.jobs.beginClosing();
    await first.recorder.close();

    const second = open();
    expect(second.jobs.unreadResultIds(sessionId)).toEqual([result_id]);
    expect(second.jobs.delegateStatus()).toContain(`offset: ${page.offset}`);
    const last = await read(second.jobs, page.offset);
    expect(last).toMatchObject({ result_id, eof: true, offset: null });
    expect(page.body + last.body).toBe(notices[0]!.result);
    expect(page.body + last.body).toContain(response);
    expect(second.jobs.unreadResultIds(sessionId)).toEqual([]);
    await second.jobs.flushPersist();
    second.jobs.beginClosing();
    await second.recorder.close();

    const reopened = open();
    expect(reopened.jobs.list().map(j => j.toolUseId)).toEqual(['toolu_start']);
    expect(reopened.jobs.unreadResultIds(sessionId)).toEqual([]);
    expect(reopened.jobs.pendingNotifications()).toEqual([]);
    reopened.jobs.beginClosing();
  } finally {
    await DelegateRecorder.closeAll();
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
});
