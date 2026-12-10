import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromptReply, ServerMsg, SessionConfig } from '@cosyee/shared';
import { Manager } from './claude/manager.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';

const SID = '11111111-1111-4111-8111-111111111111';

describe('Manager prompt.reply 回执', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-prompt-reply-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function setup(opts: { hasRunner?: boolean; replyOk?: boolean } = {}) {
    const store = new StateStore(path.join(dir, 'state.json'));
    const configs = new Map<string, SessionConfig>([
      [SID, { model: 'sonnet', effort: 'medium', permissionMode: 'plan' }],
    ]);
    const m = new Manager({
      dots: new DotState(store),
      sessions: { findCwd: async () => dir } as any,
      configs: {
        get: (id: string) => configs.get(id),
        set: (id: string, c: SessionConfig) => { configs.set(id, c); },
      } as any,
    } as any);
    const replyFn = vi.fn((_id: string, _reply: PromptReply) => opts.replyOk ?? true);
    if (opts.hasRunner !== false) {
      (m as any).runners.set(SID, { reply: replyFn });
    }
    const received: ServerMsg[] = [];
    const otherReceived: ServerMsg[] = [];
    const client = { send: (msg: ServerMsg) => received.push(msg) };
    const otherClient = { send: (msg: ServerMsg) => otherReceived.push(msg) };
    m.addClient(client);
    m.addClient(otherClient);
    return { m, client, received, otherReceived, configs, replyFn };
  }

  it('reply 成功时回传 ok: true 给发起客户端，approve 同时把会话配置切到 auto', () => {
    const { m, client, received, otherReceived, configs, replyFn } = setup({ hasRunner: true, replyOk: true });
    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: 'p1', reqId: 'req-1', reply: { kind: 'approve' } });

    expect(replyFn).toHaveBeenCalledWith('p1', { kind: 'approve' });
    expect(received).toEqual([
      { t: 'prompt.reply.result', sessionId: SID, id: 'p1', reqId: 'req-1', ok: true },
    ]);
    expect(otherReceived).toEqual([]);
    expect(configs.get(SID)?.permissionMode).toBe('auto');
  });

  it('无 runner（重启后）回传 ok: false + reason: stale，且不修改会话配置', () => {
    const { m, client, received, configs } = setup({ hasRunner: false });
    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: 'p1', reqId: 'req-2', reply: { kind: 'approve' } });

    expect(received).toEqual([
      { t: 'prompt.reply.result', sessionId: SID, id: 'p1', reqId: 'req-2', ok: false, reason: 'stale' },
    ]);
    expect(configs.get(SID)?.permissionMode).toBe('plan');
  });

  it('runner 存在但 prompt 已失效（reply 返回 false）时回传 stale，且不修改会话配置', () => {
    const { m, client, received, configs, replyFn } = setup({ hasRunner: true, replyOk: false });
    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: 'gone', reqId: 'req-3', reply: { kind: 'approve' } });

    expect(replyFn).toHaveBeenCalledWith('gone', { kind: 'approve' });
    expect(received).toEqual([
      { t: 'prompt.reply.result', sessionId: SID, id: 'gone', reqId: 'req-3', ok: false, reason: 'stale' },
    ]);
    expect(configs.get(SID)?.permissionMode).toBe('plan');
  });

  it('不带 reqId 时仍正常回传结果（省略 reqId 字段）', () => {
    const { m, client, received } = setup({ hasRunner: false });
    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: 'p2', reply: { kind: 'revise', feedback: '改一下' } });

    expect(received).toEqual([
      { t: 'prompt.reply.result', sessionId: SID, id: 'p2', ok: false, reason: 'stale' },
    ]);
  });

  it('enterPlan / declinePlan 回应校验通过并转发给 runner', () => {
    const { m, client, received, configs, replyFn } = setup({ hasRunner: true, replyOk: true });
    configs.set(SID, { model: 'sonnet', effort: 'medium', permissionMode: 'auto' });

    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: 'ep1', reqId: 'req-ep1', reply: { kind: 'enterPlan' } });
    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: 'ep2', reqId: 'req-ep2', reply: { kind: 'declinePlan' } });

    expect(replyFn).toHaveBeenNthCalledWith(1, 'ep1', { kind: 'enterPlan' });
    expect(replyFn).toHaveBeenNthCalledWith(2, 'ep2', { kind: 'declinePlan' });
    expect(received).toEqual([
      { t: 'prompt.reply.result', sessionId: SID, id: 'ep1', reqId: 'req-ep1', ok: true },
      { t: 'prompt.reply.result', sessionId: SID, id: 'ep2', reqId: 'req-ep2', ok: true },
    ]);
    // 不会误触发 approve 的切 auto 逻辑
    expect(configs.get(SID)?.permissionMode).toBe('auto');
  });

  it('runner 触发 onMode(plan) 时更新会话配置并向订阅客户端广播 { t: mode }', () => {
    const { m, client, received, otherReceived, configs } = setup({ hasRunner: false });
    configs.set(SID, { model: 'sonnet', effort: 'medium', permissionMode: 'auto' });
    (m as any).subs.set(SID, new Set([client]));
    const runner = (m as any).createRunner(SID, dir, true, { model: 'sonnet', effort: 'medium', permissionMode: 'auto' });
    (m as any).runners.set(SID, runner);

    (runner as any).hooks.onMode('plan');

    expect(configs.get(SID)?.permissionMode).toBe('plan');
    // 订阅者收到 mode；所有客户端收到 sessions.changed（会话列表 / 阶段摘要里的 config 同步刷新）
    expect(received).toEqual([
      { t: 'mode', sessionId: SID, permissionMode: 'plan' },
      { t: 'sessions.changed', cwd: dir },
    ]);
    expect(otherReceived).toEqual([{ t: 'sessions.changed', cwd: dir }]);
  });

  it('订阅快照：服务端有模式记录时补发 { t: mode }，没有记录时不发', async () => {
    const { m, client, received, configs } = setup({ hasRunner: false });
    m.handle(client, { t: 'subscribe', sessionId: SID });
    await vi.waitFor(() => expect(received.some((x) => x.t === 'prompts')).toBe(true));
    const idx = received.findIndex((x) => x.t === 'status');
    expect(received[idx + 1]).toEqual({ t: 'mode', sessionId: SID, permissionMode: 'plan' });

    received.length = 0;
    configs.delete(SID);
    m.handle(client, { t: 'subscribe', sessionId: SID });
    await vi.waitFor(() => expect(received.some((x) => x.t === 'prompts')).toBe(true));
    expect(received.some((x) => x.t === 'mode')).toBe(false);
  });
});
