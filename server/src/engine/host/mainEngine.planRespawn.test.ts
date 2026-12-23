import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PromptReply, ServerMsg, SessionConfig } from '@cosyee/shared';
import { CONFIG, crashFixture, SID, until, type Host } from './crashFixture.js';

// 压缩会在同一个会话里换新的命令行进程，启动参数必须用批准后的模式，不能回到建会话时的计划模式。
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
    expect(got.find(m => m.t === 'prompt.reply.result')).toMatchObject({ ok: true });
  }
  /** 放行压缩，等换回普通进程后再发一条消息，返回压缩起的全部启动模式 */
  async function compacted(h: Host, mark: number) {
    await until(() => f.starts().slice(mark).some(s => s.compactProc), '压缩进程未启动');
    await until(() => f.received().some(t => t.startsWith('/compact')), '未收到压缩指令');
    f.release();
    await until(() => f.starts().slice(mark).some((s, i, all) => i > 0 && !s.compactProc && all[i - 1]!.compactProc), '压缩后未换回普通进程');
    await idle(h);
    send(h, '压缩后继续', h.manager['configs']!.get(SID)!);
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
    h.manager['configs']!.set(SID, PLAN);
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

  it.each([true, false])('中途把 ultracode 切为 %s，压缩与重启的 --settings 跟随当前配置', async ultracode => {
    const h = f.boot();
    const initial = { ...CONFIG, ultracode: !ultracode };
    const next = { ...CONFIG, ultracode };
    async function turn(text: string, config: SessionConfig, isNew = false) {
      h.manager['configs']!.set(SID, config);
      send(h, text, config, isNew);
      await until(() => h.errors.length || f.received().some(t => t.includes(text)), text);
      expect(h.errors).toEqual([]);
      await idle(h);
    }
    await turn('切换前', initial, true);
    expect(f.starts().map(s => s.ultracode)).toEqual([!ultracode]);
    await turn('切换后', next);
    expect(f.starts()).toHaveLength(1);
    send(h, '/compact', next);
    await compacted(h, 1);
    const starts = f.starts().slice(1);
    expect(starts.length).toBeGreaterThanOrEqual(2);
    expect(new Set(starts.map(s => s.ultracode))).toEqual(new Set([ultracode]));
  }, 60_000);

  it('重启后已加载的旧计划卡：批准后手动压缩', async () => {
    const h = f.boot();
    send(h, '你好', PLAN, true);
    await until(() => f.received().length === 1);
    await idle(h);
    h.manager['configs']!.set(SID, PLAN);
    send(h, 'PLANCARD 写方案', PLAN);
    await until(() => h.manager['hasPendingPrompt'](SID));
    const home = f.crash();
    await h.close();

    const n = f.boot(home);
    n.recover();
    const before = f.starts().length;
    await n.manager['startProbe'](SID, n.cwd);
    await idle(n);
    // 前提：这个会话是以计划模式建起来的
    expect(f.starts().slice(before).map(s => s.mode)).toEqual(['plan']);
    const seen = f.received().length;
    await approve(n);
    await until(() => f.received().length > seen);
    await idle(n);

    const mark = f.starts().length;
    send(n, '/compact', n.manager['configs']!.get(SID)!);
    const modes = await compacted(n, mark);
    expect(modes.length).toBeGreaterThanOrEqual(2);
    expect(new Set(modes)).toEqual(new Set(['bypassPermissions']));
    expect(runner(n).config.permissionMode).toBe('auto');
    expect(n.manager['configs']!.get(SID)?.permissionMode).toBe('auto');
  }, 60_000);

  it('当场批准计划卡：同一回合里模型请求压缩', async () => {
    const h = f.boot();
    h.manager['configs']!.set(SID, PLAN);
    send(h, 'PLANCARD 写方案', PLAN, true);
    await until(() => h.manager['hasPendingPrompt'](SID));
    expect(f.starts().map(s => s.mode)).toEqual(['plan']);
    await approve(h);
    await until(() => runner(h).config.permissionMode === 'auto', '批准后未切自动');
    const mark = f.starts().length;
    (runner(h) as unknown as { requestCompaction(focus: string): void }).requestCompaction('');
    f.release();
    const modes = await compacted(h, mark);
    expect(modes.length).toBeGreaterThanOrEqual(2);
    expect(new Set(modes)).toEqual(new Set(['bypassPermissions']));
    expect(runner(h).config.permissionMode).toBe('auto');
  }, 60_000);

  it('以计划模式预启动还没完成时改用自动发消息', async () => {
    const h = f.boot();
    send(h, '你好', PLAN, true);
    await until(() => f.received().length === 1);
    await idle(h);
    const home = f.crash();
    await h.close();
    const n = f.boot(home);
    n.recover();
    const before = f.starts().length, raw = n.raw().length;
    n.manager['configs']!.set(SID, PLAN);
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
