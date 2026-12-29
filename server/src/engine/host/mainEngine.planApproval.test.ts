import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerMsg } from '@cosyee/shared';
import { PLAN_APPROVED_NOTE } from '../shared/planReply.js';
import { CONFIG, crashFixture, SID, until } from './crashFixture.js';

describe('M9：重启后旧计划卡不能续跑', () => {
  let f: ReturnType<typeof crashFixture>;

  beforeEach(() => {
    f = crashFixture();
  });

  afterEach(async () => {
    await f.dispose();
  });

  async function setupCrashedPlanCard() {
    const h = f.boot();
    h.send('你好', undefined, true);
    await until(() => f.received().length === 1);
    await until(() => h.manager['runners'].get(SID)?.status === 'idle');

    const planCfg = { ...CONFIG, permissionMode: 'plan' as const };
    h.sessionStore.setConfig(SID, planCfg);
    await h.manager['sendInternal'](SID, h.cwd, 'PLANCARD 写方案', planCfg, {
      msgId: crypto.randomUUID(),
      mode: 'later',
      isNew: false,
    });
    await until(() => h.manager['hasPendingPrompt'](SID));
    // 预先放入一条 PLAN_APPROVED_NOTE，验证不重复注入
    h.promptStore.addNote(SID, PLAN_APPROVED_NOTE);
    // 该用例验证已持久化的 plan 偏好不被旧卡答复改变；快照不能抢在异步写盘前。
    await h.state.idle();
    expect(h.sessionStore.configOf(SID)?.permissionMode).toBe('plan');
    const home = f.crash();
    await h.close();
    return home;
  }

  it.each([
    ['未加载会话', false],
    ['先 startProbe 被旧计划拦截后', true],
  ] as const)('%s批准旧计划卡：不启动、不切换、不消费卡片', async (_label, preload) => {
    const home = await setupCrashedPlanCard();
    const recvMark = f.received().length;

    const n = f.boot(home);
    expect(n.sessionStore.configOf(SID)?.permissionMode).toBe('plan');
    n.recover();

    const got: ServerMsg[] = [];
    const client = { send: (m: ServerMsg) => got.push(m) };
    n.manager.addClient(client as never);
    n.manager.handle(client as never, { t: 'subscribe', sessionId: SID } as never);

    const mark = f.starts().length;
    const before = n.promptStore.read(SID);
    const requests = structuredClone(n.store.get(SID)?.requests);
    if (preload) {
      expect(requests).toMatchObject([{ kind: 'plan' }]);
      const probe = await n.manager['startProbe'](SID, n.cwd);
      await probe.whenClosed();
      expect(n.store.get(SID)?.requests).toEqual(requests);
      expect(got.some(m => m.t === 'status' && m.error?.includes('[CONFLICT] 旧计划已暂停'))).toBe(true);
      expect(n.manager['runners'].has(SID)).toBe(false);
    }

    const promptId = n.manager['mergedPromptItems'](SID)[0]?.id ?? n.store.get(SID)?.requests?.[0]?.requestId;
    expect(promptId).toBeTruthy();

    const rawBeforeReply = n.raw().length;
    n.manager.handle(client as never, {
      t: 'prompt.reply',
      sessionId: SID,
      id: promptId,
      reqId: 'req-m9',
      reply: { kind: 'approve' },
    } as never);

    await until(() => got.some(m => m.t === 'prompt.reply.result' && m.reqId === 'req-m9'));
    const replyRes = got.find(m => m.t === 'prompt.reply.result' && m.reqId === 'req-m9') as Extract<ServerMsg, { t: 'prompt.reply.result' }>;
    expect(replyRes).toMatchObject({ ok: false, reason: 'stale' });
    expect(f.starts()).toHaveLength(mark);
    expect(f.received()).toHaveLength(recvMark);
    expect(n.raw().slice(rawBeforeReply).some(t => t.setMode === 'bypassPermissions')).toBe(false);
    expect(n.sessionStore.configOf(SID)?.permissionMode).toBe('plan');
    expect(n.promptStore.read(SID)).toEqual(before);
    if (preload) expect(n.store.get(SID)?.requests).toEqual(requests);
    expect(n.manager['hasPendingPrompt'](SID)).toBe(true);
  }, 45_000);
});
