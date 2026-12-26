import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerMsg } from '@cosyee/shared';
import { STALE_PLAN_APPROVE_TEXT } from '../../claude/manager.js';
import { PLAN_APPROVED_NOTE } from '../../claude/notices.js';
import { CONFIG, crashFixture, SID, until } from './crashFixture.js';

describe('M9：重启后批准旧计划卡切 auto 并只注入一次 PLAN_APPROVED_NOTE', () => {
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
    h.manager['sendInternal'](SID, h.cwd, 'PLANCARD 写方案', planCfg, {
      msgId: crypto.randomUUID(),
      mode: 'later',
      isNew: false,
    });
    await until(() => h.manager['hasPendingPrompt'](SID));
    // 预先放入一条 PLAN_APPROVED_NOTE，验证不重复注入
    h.promptStore.addNote(SID, PLAN_APPROVED_NOTE);
    const home = f.crash();
    await h.close();
    return home;
  }

  it.each([
    ['未加载会话', false],
    ['已加载会话（先 startProbe）', true],
  ] as const)('%s批准旧计划卡：保存配置、运行配置、CLI 模式均为 auto，且只注入一次 PLAN_APPROVED_NOTE', async (_label, preload) => {
    const home = await setupCrashedPlanCard();
    const mark = f.starts().length;
    const recvMark = f.received().length;

    const n = f.boot(home);
    n.recover();

    const got: ServerMsg[] = [];
    const client = { send: (m: ServerMsg) => got.push(m) };
    n.manager.addClient(client as never);
    n.manager.handle(client as never, { t: 'subscribe', sessionId: SID } as never);

    if (preload) {
      await (n.manager as any).startProbe(SID, n.cwd);
      await until(() => n.manager['runners'].get(SID)?.status === 'idle');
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
    expect(replyRes.ok).toBe(true);

    // 等 CLI 收到批准消息并完成该回合
    await until(() => f.received().length > recvMark, 'CLI 应收到批准消息');
    await until(() => n.manager['runners'].get(SID)?.status === 'idle');

    // 三处配置一致为 auto（auto 为缺省值，落盘时省略）
    expect(n.sessionStore.configOf(SID)?.permissionMode ?? 'auto').toBe('auto');
    expect(n.manager['runners'].get(SID)?.config?.permissionMode).toBe('auto');

    const newStarts = f.starts().slice(mark);
    const traceAfterReply = n.raw().slice(rawBeforeReply);
    if (!preload) {
      // 未加载会话直接拉起 CLI：启动参数必须是 bypassPermissions，而非 plan
      expect(newStarts.length).toBeGreaterThanOrEqual(1);
      expect(newStarts[newStarts.length - 1]!.mode).toBe('bypassPermissions');
    } else {
      // 已加载会话：CLI 要么以 bypassPermissions 启动，要么收到了 set_permission_mode: bypassPermissions
      const latestStartMode = newStarts[newStarts.length - 1]?.mode;
      const switchedToAuto = traceAfterReply.some(t => t.setMode === 'bypassPermissions');
      expect(latestStartMode === 'bypassPermissions' || switchedToAuto).toBe(true);
    }

    // 批准消息文本与 PLAN_APPROVED_NOTE 只注入一次
    const approveMsg = f.received()[recvMark]!;
    expect(approveMsg).toContain(STALE_PLAN_APPROVE_TEXT);
    expect(approveMsg.split(PLAN_APPROVED_NOTE).length - 1).toBe(1);

    // 卡片与 note 均已清空
    expect(n.promptStore.read(SID).prompts).toEqual([]);
    expect(n.promptStore.read(SID).notes).toEqual([]);
    expect(n.manager['mergedPromptItems'](SID)).toEqual([]);

    // 再发一条普通消息，不再包含 PLAN_APPROVED_NOTE
    const recvBeforeNext = f.received().length;
    n.manager['sendInternal'](SID, n.cwd, '继续执行', n.sessionStore.configOf(SID)!, {
      msgId: crypto.randomUUID(),
      mode: 'later',
      isNew: false,
    });
    await until(() => f.received().length > recvBeforeNext);
    await until(() => n.manager['runners'].get(SID)?.status === 'idle');
    expect(f.received()[recvBeforeNext]!).not.toContain(PLAN_APPROVED_NOTE);
  }, 45_000);
});
