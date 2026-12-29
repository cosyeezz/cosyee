import { testSessions } from './session/sessionFixture.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromptReply, ServerMsg, SessionConfig } from '@cosyee/shared';
import { Manager } from './claude/manager.js';
import { SessionStore } from './session/store.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { fakeMainHost } from './engine/testing/fakeMain.js';

const SID = '11111111-1111-4111-8111-111111111111';

describe('Manager prompt.reply 回执', () => {
  const stores = new TestStores();
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-prompt-reply-')); });
  afterEach(async () => {
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup(opts: { hasRunner?: boolean; replyOk?: boolean; initialPlan?: boolean; initialTemporary?: boolean } = {}) {
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(dir, 'session-engines.json'), log: () => {} });
    sessionStore.setConfig(SID, { model: 'sonnet', effort: 'medium', permissionMode: 'plan' });
    const configs = {
      get: (id: string) => sessionStore.configOf(id),
      set: (id: string, c: SessionConfig) => { sessionStore.setConfig(id, c); },
      delete: (id: string) => { sessionStore.remove(id); },
    };
    const dots = new DotState(store);
    const m = new Manager({
      dual: fakeMainHost({
        prepare: runner => {
          if (opts.initialPlan) runner.hooks.onMode?.('plan');
          if (opts.initialTemporary) runner.hooks.onTemporaryMode?.('auto');
        },
      }).dual,
      sessionStore,
      dots,
      sessions: Object.assign(testSessions(dots), { findCwd: async () => dir }),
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

  it('旧批准即使 runner 会接受也只向发起端返回 stale', () => {
    const { m, client, received, otherReceived, configs, replyFn } = setup({ hasRunner: true, replyOk: true });
    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: 'p1', reqId: 'req-1', reply: { kind: 'approve' } });

    expect(replyFn).not.toHaveBeenCalled();
    expect(received).toEqual([
      { t: 'prompt.reply.result', sessionId: SID, id: 'p1', reqId: 'req-1', ok: false, reason: 'stale' },
    ]);
    expect(otherReceived).toEqual([]);
    expect(configs.get(SID)?.permissionMode).toBe('plan');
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
    m.handle(client, { t: 'prompt.reply', sessionId: SID, id: 'gone', reqId: 'req-3', reply: { kind: 'skip' } });
    expect(replyFn).toHaveBeenCalledWith('gone', { kind: 'skip' });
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

  it('计划卡不接收改时、恢复倒计时或伪装问答；普通问答和意图计时照常转发', () => {
    const { m, client, received, replyFn } = setup();
    const holdPrompt = vi.fn(), retimePrompt = vi.fn();
    Object.assign(m['runners'].get(SID)!, {
      holdPrompt, retimePrompt,
      promptItems: () => [{ id: 'p', kind: 'plan' }, { id: 'q', kind: 'question' }, { id: 'i', kind: 'intent' }],
    });
    for (const id of ['p', 'i']) {
      m.handle(client, { t: 'prompt.hold', sessionId: SID, id, hold: false, manual: true });
      m.handle(client, { t: 'prompt.retime', sessionId: SID, id, seconds: 30 });
    }
    expect(holdPrompt.mock.calls).toEqual([['i', false, true]]);
    expect(retimePrompt.mock.calls).toEqual([['i', 30]]);
    for (const id of ['p', 'q']) m.handle(client, { t: 'prompt.reply', sessionId: SID, id, reply: { kind: 'skip' } });
    expect(replyFn.mock.calls).toEqual([['q', { kind: 'skip' }]]);
    expect(received).toMatchObject([{ id: 'p', ok: false, reason: 'stale' }, { id: 'q', ok: true }]);
  });

  // SessionStore 省略默认 auto；仍须验证配置存在，不能把整条丢失当成默认模式。
  function expectAuto(config: SessionConfig | null) {
    expect(config).toMatchObject({ model: 'sonnet', effort: 'medium' });
    expect(config?.permissionMode ?? 'auto').toBe('auto');
  }

  it.each(['移除', '替换'])('runner 被%s后迟到的 onMode 不写配置、不广播', action => {
    const { m, client, received, otherReceived, configs } = setup({ hasRunner: false });
    const config = { model: 'sonnet', effort: 'medium', permissionMode: 'auto' } as const;
    configs.set(SID, config);
    (m as any).subs.set(SID, new Set([client]));
    const old = m['createRunner'](SID, dir, true, config, false);
    m['runners'].set(SID, old);
    if (action === '移除') m['runners'].delete(SID);
    else m['runners'].set(SID, m['createRunner'](SID, dir, true, config, false));

    (old as any).hooks.onMode('plan');
    m.changes.flush();
    expectAuto(configs.get(SID));
    expect(received).toEqual([]);
    expect(otherReceived).toEqual([]);
  });

  it('普通首次创建时保留工厂同步上报的 onMode，登记后继续接受当前实例', () => {
    const { m, client, received, otherReceived, configs } = setup({ hasRunner: false, initialPlan: true });
    const config = { model: 'sonnet', effort: 'medium', permissionMode: 'auto' } as const;
    configs.set(SID, config);
    (m as any).subs.set(SID, new Set([client]));
    const runner = m['createRunner'](SID, dir, true, config, false);
    m['runners'].set(SID, runner);
    expect(configs.get(SID)?.permissionMode).toBe('plan');
    expect(received).toEqual([{ t: 'mode', sessionId: SID, permissionMode: 'plan' }]);
    expect(otherReceived).toEqual([]);

    (runner as any).hooks.onMode('auto');
    expectAuto(configs.get(SID));
    expect(received.at(-1)).toEqual({ t: 'mode', sessionId: SID, permissionMode: 'auto' });
    m.changes.flush();
  });

  it.each(['移除', '替换'])('runner 被%s后迟到的 onTemporaryMode 不刷新权限、不广播', action => {
    const { m, client, received, otherReceived, configs } = setup({ hasRunner: false });
    const config = { model: 'sonnet', effort: 'medium', permissionMode: 'auto' } as const;
    configs.set(SID, config);
    (m as any).subs.set(SID, new Set([client]));
    const old = m['createRunner'](SID, dir, true, config, false);
    m['runners'].set(SID, old);
    if (action === '移除') m['runners'].delete(SID);
    else m['runners'].set(SID, m['createRunner'](SID, dir, true, config, false));

    const refresh = vi.spyOn(m['dual'], 'refreshToolPermissions');
    (old as any).hooks.onTemporaryMode('plan');
    expect(refresh).not.toHaveBeenCalled();
    m.changes.flush();
    expectAuto(configs.get(SID));
    expect(received).toEqual([]);
    expect(otherReceived).toEqual([]);
  });

  it('首次构造和登记后的临时模式只刷新权限和订阅界面，不覆盖持久模式', () => {
    const { m, client, received, otherReceived, configs } = setup({ hasRunner: false, initialTemporary: true });
    const config = { model: 'sonnet', effort: 'medium', permissionMode: 'plan' } as const;
    (m as any).subs.set(SID, new Set([client]));
    const refresh = vi.spyOn(m['dual'], 'refreshToolPermissions');
    const runner = m['createRunner'](SID, dir, true, config, false);
    expect(refresh).toHaveBeenCalledWith(runner);
    expect(configs.get(SID)?.permissionMode).toBe('plan');
    expect(received).toEqual([{ t: 'mode', sessionId: SID, permissionMode: 'auto' }]);

    m['runners'].set(SID, runner);
    refresh.mockClear();
    (runner as any).hooks.onTemporaryMode('plan');
    m.changes.flush();
    expect(refresh).toHaveBeenCalledWith(runner);
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({ t: 'mode', sessionId: SID, permissionMode: 'plan' });
    expect(otherReceived).toEqual([]);
  });

  it('runner 触发 onMode(plan) 时更新会话配置并向订阅客户端广播 { t: mode }', () => {
    const { m, client, received, otherReceived, configs } = setup({ hasRunner: false });
    configs.set(SID, { model: 'sonnet', effort: 'medium', permissionMode: 'auto' });
    (m as any).subs.set(SID, new Set([client]));
    const runner = (m as any).createRunner(SID, dir, true, { model: 'sonnet', effort: 'medium', permissionMode: 'auto' });
    (m as any).runners.set(SID, runner);

    expect((runner as any).hooks.onPlanAutoApproved).toBeUndefined();
    expect((runner as any).init.promptCountdown().planSeconds).toBe(0);
    (runner as any).hooks.onMode('plan');

    expect(configs.get(SID)?.permissionMode).toBe('plan');
    expect(otherReceived).toEqual([]);
    m.changes.flush();
    expect(received).toEqual([
      { t: 'mode', sessionId: SID, permissionMode: 'plan' },
      expect.objectContaining({ t: 'sessions.changed', dirs: [dir] }),
    ]);
    expect(otherReceived).toEqual([received.at(-1)]);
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
