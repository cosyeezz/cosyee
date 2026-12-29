import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PromptReply, ServerMsg, SessionConfig } from '@cosyee/shared';
import { CONFIG, crashFixture, SID, until, type Host } from './crashFixture.js';

// 旧卡不能触发权限切换或后续压缩。
describe('切换模式后压缩重启命令行', () => {
  const PLAN = { ...CONFIG, permissionMode: 'plan' } as SessionConfig;
  let f: ReturnType<typeof crashFixture>;
  beforeEach(() => { f = crashFixture(); });
  afterEach(() => f.dispose());

  const runner = (h: Host) => h.manager['runners'].get(SID)!;
  const idle = (h: Host) => until(() => runner(h)?.status === 'idle', '会话未空闲');
  const send = (h: Host, text: string, config: SessionConfig, isNew = false) =>
    h.manager['sendInternal'](SID, h.cwd, text, config, { msgId: crypto.randomUUID(), mode: 'later', isNew });
  async function approve(h: Host) {
    const got: ServerMsg[] = [];
    const client = { send: (m: ServerMsg) => got.push(m) };
    h.manager.addClient(client as never);
    h.manager.handle(client as never, { t: 'subscribe', sessionId: SID } as never);
    const id = h.manager['mergedPromptItems'](SID)[0]!.id;
    h.manager.handle(client as never, { t: 'prompt.reply', sessionId: SID, id, reqId: 'r', reply: { kind: 'approve' } as PromptReply } as never);
    await until(() => got.some(m => m.t === 'prompt.reply.result'));
    expect(got.find(m => m.t === 'prompt.reply.result')).toMatchObject({ ok: false, reason: 'stale' });
  }
  /** 放行压缩，等换回普通进程后再发一条消息，返回压缩起的全部启动模式 */
  async function compacted(h: Host, mark: number) {
    await until(() => f.starts().slice(mark).some(s => s.compactProc), '压缩进程未启动');
    await until(() => f.received().some(t => t.startsWith('/compact')), '未收到压缩指令');
    f.release();
    await until(() => f.starts().slice(mark).some((s, i, all) => i > 0 && !s.compactProc && all[i - 1]!.compactProc), '压缩后未换回普通进程');
    await idle(h);
    const savedCfg = h.sessionStore.configOf(SID)!;
    send(h, '压缩后继续', { ...savedCfg, permissionMode: savedCfg.permissionMode ?? 'auto' });
    await until(() => f.received().some(t => t.includes('压缩后继续')), '压缩后的消息未送达');
    await idle(h);
    return f.starts().slice(mark).map(s => s.mode);
  }

  it('自动建会话，切计划后压缩，重启仍为 plan', async () => {
    const h = f.boot();
    send(h, '你好', { ...CONFIG, permissionMode: 'auto' }, true);
    await until(() => f.received().length === 1);
    await idle(h);
    expect(f.starts().map(s => s.mode)).toEqual(['bypassPermissions']);
    h.sessionStore.setConfig(SID, PLAN);
    send(h, '先做计划', PLAN);
    await until(() => f.received().length === 2);
    await idle(h);
    expect(f.starts()).toHaveLength(1);
    expect(h.raw().filter(t => t.setMode).at(-1)?.setMode).toBe('plan');
    send(h, '/compact', PLAN);
    const modes = await compacted(h, 1);
    expect(modes.length).toBeGreaterThanOrEqual(2);
    expect(new Set(modes)).toEqual(new Set(['plan']));
  }, 60_000);

  it('重启后旧计划卡阻止预启动：不接受批准，不启动后续工作', async () => {
    const h = f.boot();
    send(h, '你好', PLAN, true);
    await until(() => f.received().length === 1);
    await idle(h);
    h.sessionStore.setConfig(SID, PLAN);
    send(h, 'PLANCARD 写方案', PLAN);
    await until(() => h.manager['hasPendingPrompt'](SID));
    await h.sessionStore.idle();
    const home = f.crash();
    await h.close();

    const n = f.boot(home);
    n.recover();
    const before = f.starts().length;
    const seen = f.received().length;
    const saved = n.promptStore.read(SID);
    const got: ServerMsg[] = [];
    const client = { send: (m: ServerMsg) => got.push(m) };
    n.manager.addClient(client as never);
    n.manager.handle(client as never, { t: 'subscribe', sessionId: SID });
    const requests = structuredClone(n.store.get(SID)?.requests);
    expect(requests).toMatchObject([{ kind: 'plan' }]);
    const probe = await n.manager['startProbe'](SID, n.cwd);
    await probe.whenClosed();
    expect(got.some(m => m.t === 'status' && m.error?.includes('[CONFLICT] 旧计划已暂停'))).toBe(true);
    expect(n.store.get(SID)?.requests).toEqual(requests);
    expect(n.manager['runners'].has(SID)).toBe(false);
    await approve(n);
    expect(f.starts()).toHaveLength(before);
    expect(f.received()).toHaveLength(seen);
    expect(n.promptStore.read(SID)).toEqual(saved);
    expect(n.store.get(SID)?.requests).toEqual(requests);
    expect(n.sessionStore.configOf(SID)?.permissionMode).toBe('plan');
    expect(n.manager['hasPendingPrompt'](SID)).toBe(true);
  }, 60_000);

  it('运行中计划卡也不接受批准', async () => {
    const h = f.boot();
    h.sessionStore.setConfig(SID, PLAN);
    send(h, 'PLANCARD 写方案', PLAN, true);
    await until(() => h.manager['hasPendingPrompt'](SID));
    expect(f.starts().map(s => s.mode)).toEqual(['plan']);
    await approve(h);
    expect(runner(h).config.permissionMode).toBe('plan');
    expect(h.manager['hasPendingPrompt'](SID)).toBe(true);
    expect(f.starts().some(s => s.compactProc)).toBe(false);
  }, 60_000);

  it('以计划模式预启动还没完成时改用自动发消息', async () => {
    const h = f.boot();
    send(h, '你好', PLAN, true);
    await until(() => f.received().length === 1);
    await idle(h);
    await h.sessionStore.idle();
    const home = f.crash();
    await h.close();
    const n = f.boot(home);
    n.recover();
    const before = f.starts().length, raw = n.raw().length;
    n.sessionStore.setConfig(SID, PLAN);
    void n.manager['startProbe'](SID, n.cwd);
    await until(() => runner(n));
    send(n, '直接执行', CONFIG);
    await until(() => f.received().some(t => t.includes('直接执行')));
    await idle(n);
    // 命令行最后所处的模式：启动参数或之后的切换
    const last = n.raw().slice(raw).map(t => t.setMode ?? t.mode).filter(Boolean).at(-1);
    expect(f.starts().length).toBeGreaterThan(before);
    expect(last).toBe('bypassPermissions');
  }, 60_000);
});
