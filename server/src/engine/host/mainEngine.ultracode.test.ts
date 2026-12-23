import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerMsg, SessionConfig } from '@cosyee/shared';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { CONFIG, crashFixture, SID, until, type Host } from './crashFixture.js';

const ON = { ...CONFIG, ultracode: true };
const OFF = { ...CONFIG, ultracode: false };

describe('Claude 超强模式', () => {
  let f: ReturnType<typeof crashFixture>;
  afterEach(() => f.dispose());
  const idle = (h: Host) => until(() => h.manager['runners'].get(SID)?.status === 'idle', '会话未空闲');
  const send = (h: Host, text: string, config: SessionConfig, isNew = false) =>
    h.manager['sendInternal'](SID, h.cwd, text, config, { msgId: crypto.randomUUID(), mode: 'later', isNew });
  const flags = (h: Host) => h.raw().flatMap(t => t.flags?.ultracode === undefined ? [] : [t.flags]);
  function setup(mode: Parameters<typeof crashFixture>[1] = 'normal') {
    f = crashFixture('claude', mode);
    const h = f.boot();
    const warnings: string[] = [];
    const settings: Extract<ServerMsg, { t: 'settings' }>['applied'][] = [];
    h.manager['subs'].get(SID)!.add({ send(m: ServerMsg) {
      if (m.t === 'status' && m.error?.includes('超强模式')) warnings.push(m.error);
      if (m.t === 'settings') settings.push(m.applied);
    } } as never);
    async function turn(text: string, config: SessionConfig) {
      h.manager['configs']!.set(SID, config);
      send(h, text, config, !f.received().length);
      await until(() => h.errors.length || f.received().some(t => t.includes(text)), text);
      expect(h.errors).toEqual([]);
      await idle(h);
    }
    return { h, turn, warnings, settings };
  }
  async function compacted(h: Host, mark: number) {
    await until(() => f.starts().slice(mark).some(s => s.compactProc), '压缩进程未启动');
    await until(() => f.received().some(t => t.startsWith('/compact')), '未收到压缩指令');
    f.release();
    await until(() => f.starts().slice(mark).some((s, i, all) => i > 0 && !s.compactProc && all[i - 1]!.compactProc), '压缩后未换回普通进程');
    await idle(h);
    send(h, '压缩后继续', h.manager['configs']!.get(SID)!);
    await until(() => f.received().some(t => t.includes('压缩后继续')), '压缩后的消息未送达');
    await idle(h);
  }

  it.each([true, false])('中途把 ultracode 切为 %s，压缩与重启的 --settings 跟随当前配置', async ultracode => {
    f = crashFixture('claude', 'normal');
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
    expect(flags(h)).toEqual([{ ultracode }]);
  }, 60_000);

  it('初始开启首条送达，启动只回读不重复下发', async () => {
    const { h, turn, settings, warnings } = setup();
    await turn('首次', ON);
    expect(f.starts().map(t => t.ultracode)).toEqual([true]);
    expect(flags(h)).toEqual([]);
    expect(h.raw().filter(t => t.readFlags)).toHaveLength(1);
    expect(settings.at(-1)).toMatchObject({ ultracode: true, ultracodeAvailable: true });
    expect(warnings).toEqual([]);
  });

  it('同一进程中途开、关各发送并上报实际值', async () => {
    const { h, turn, settings, warnings } = setup();
    await turn('初始', OFF);
    await turn('打开', ON);
    expect(settings.at(-1)).toMatchObject({ ultracode: true });
    await turn('关闭', OFF);
    expect(settings.at(-1)).toMatchObject({ ultracode: false });
    expect(flags(h)).toEqual([{ ultracode: true }, { ultracode: false }]);
    expect(f.starts()).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it('开启后重启宿主，续聊从保存的开关启动且不重复下发', async () => {
    const { h, turn } = setup();
    await turn('之前', OFF);
    await turn('开启', ON);
    const home = f.crash();
    await h.close();
    const next = f.boot(home);
    next.recover();
    const saved = next.manager['configs']!.get(SID)!;
    expect(saved.ultracode).toBe(true);
    send(next, '重启续聊', saved);
    await until(() => f.received().some(t => t.includes('重启续聊')));
    await idle(next);
    expect(f.starts().at(-1)).toMatchObject({ resume: true, ultracode: true });
    expect(flags(next)).toEqual([{ ultracode: true }]);
    expect(next.manager['settingsCache'].get(SID)).toMatchObject({ ultracode: true, ultracodeAvailable: true });
  });

  it('启动即不支持，首条和后续都送达且仅提示一次', async () => {
    const { h, turn, settings, warnings } = setup();
    const config = { ...ON, model: 'haiku' };
    await turn('首条', config);
    await turn('下一条', config);
    expect(f.starts().map(t => t.ultracode)).toEqual([true]);
    expect(flags(h)).toEqual([]);
    expect(settings.at(-1)).toMatchObject({ ultracode: false, ultracodeAvailable: false });
    expect(warnings).toHaveLength(1);
  });

  it.each([[false, 0], [true, 1]] as const)('回读一直失败：开关为 %s 时提示 %i 次，消息照常送达', async (ultracode, count) => {
    const { h, turn, warnings } = setup('broken');
    await turn('首条', { ...CONFIG, ultracode });
    await turn('下一条', { ...CONFIG, ultracode });
    expect(h.raw().filter(t => t.readFlags)).toHaveLength(1);
    expect(flags(h)).toEqual([]);
    expect(f.received()).toHaveLength(2);
    expect(warnings).toHaveLength(count);
  });

  it('换号续聊使用当前超强模式', async () => {
    const { h, turn, settings } = setup();
    await turn('之前', OFF);
    await turn('开启', ON);
    expect(await h.manager.switchSessionAccount(SID, 'b', { force: false })).toEqual({ ok: true });
    await turn('换号后', ON);
    expect(f.starts().at(-1)).toMatchObject({ account: 'claude-b', resume: true, ultracode: true });
    expect(flags(h)).toEqual([{ ultracode: true }]);
    expect(settings.at(-1)).toMatchObject({ ultracode: true });
  });

  it('切到不支持的模型后更新可用性并提示一次', async () => {
    const { h, turn, settings, warnings } = setup();
    await turn('可用', ON);
    expect(settings.at(-1)?.ultracodeAvailable).toBe(true);
    const next = { ...ON, model: 'haiku' };
    await turn('切换', next);
    await turn('继续', next);
    expect(h.raw().filter(t => t.setModel).map(t => t.setModel)).toEqual(['haiku']);
    expect(settings.at(-1)).toMatchObject({ model: 'haiku', ultracode: false, ultracodeAvailable: false });
    expect(warnings).toHaveLength(1);
  });

  it('与思考强度同时改，只发一组设置', async () => {
    const { h, turn, settings } = setup();
    await turn('之前', OFF);
    await turn('同时改', { ...ON, effort: 'high' });
    expect(flags(h)).toEqual([{ effortLevel: 'high', ultracode: true }]);
    expect(settings.at(-1)).toMatchObject({ effort: 'high', ultracode: true });
  });

  it.each(['normal', 'reject', 'ignore', 'unreadable'] as const)('%s：模型不支持、下发失败、实际不符或回读失败，连发两条只提示一次', async mode => {
    const { h, turn, settings, warnings } = setup(mode);
    const model = mode === 'normal' ? 'haiku' : 'sonnet';
    await turn('初始', { ...OFF, model });
    await turn('第一条', { ...ON, model });
    await turn('第二条', { ...ON, model });
    expect(flags(h)).toEqual([{ ultracode: true }]);
    expect(h.raw().filter(t => t.readFlags)).toHaveLength(2);
    expect(f.received()).toHaveLength(3);
    expect(f.starts()).toHaveLength(1);
    expect(settings.at(-1)).toMatchObject({ ultracode: false, ultracodeAvailable: mode !== 'normal' });
    expect(warnings).toHaveLength(1);
  });
});

it.each(['codex', 'pi', 'agy', 'codebuddy', 'dsh', 'kirocli'])('%s 运行层忽略超强模式，不重启且送达', async type => {
  const f = fakeAdapter();
  const registry = createHostTestRegistry([{ ...f.adapter, type, async accounts() {
    return (await f.adapter.accounts()).map(a => ({ ...a, ref: { ...a.ref, type } }));
  } }]);
  try {
    const s = await (await registry.get(type)).open({ cwd: f.cwd });
    const { driver } = await registry.placement.driver((await s.info()).account);
    const start = vi.spyOn(driver, 'start');
    await s.warm();
    for (const ultracode of [true, false]) expect((await s.configure({ ultracode })).fields).toEqual({});
    await s.send({ messageId: 'test', content: [{ type: 'text', text: '发送' }] });
    await until(() => f.requests.length);
    expect(f.requests[0]?.messages[0]?.messageId).toBe('test');
    expect(start).toHaveBeenCalledTimes(1);
  } finally { await registry.dispose(); }
});
