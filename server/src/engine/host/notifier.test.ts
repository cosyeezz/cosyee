import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { EngineSessionInfo, ServerMsg } from '@cosyee/shared';
import type { RegistryChange } from '../contract.js';
import { accountFrames, changeFrames, createGlobalNotifier, engineUpdatedFrames } from './notifier.js';

type RegistryWatch = (change: RegistryChange) => void;
type AccountWatch = () => void;

import { SessionChanges } from '../../session/changes.js';

// 适配器属于注册中心；即便运行时能访问，也不允许通知器绕过 watch 直订。
function registryWithAdapters<T>(registry: T, adapters: unknown[]) {
  return { ...registry, adapters };
}

const sessionChange = (cwd: string, machine = 'local'): RegistryChange => ({
  kind: 'session', machine, info: { sessionId: 's1', cwd } as unknown as EngineSessionInfo,
});
const accountsChange = (type: string, machine = 'local'): RegistryChange => ({
  kind: 'accounts', machine, type,
});

function setup(types: string[] = ['claude', 'agy', 'codex', 'codebuddy', 'dsh', 'pi', 'kirocli']) {
  let registryCb: RegistryWatch | undefined;
  const registryOff = vi.fn();
  const registry = {
    machine: 'local',
    watch(cb: RegistryWatch) {
      registryCb = cb;
      return registryOff;
    },
  };
  const adapterOffs = new Map<string, ReturnType<typeof vi.fn>>();
  const adapterWatch = vi.fn();
  const adapters = types.map((type) => {
    const off = vi.fn();
    adapterOffs.set(type, off);
    return {
      type,
      watchAccounts(cb: AccountWatch) {
        adapterWatch(type, cb);
        return off;
      },
    };
  });
  const frames: ServerMsg[] = [];
  const broadcast = vi.fn((msg: ServerMsg) => { frames.push(msg); });
  const onError = vi.fn();
  const changes = new SessionChanges(() => null, broadcast);
  const notifier = createGlobalNotifier({ registry: registryWithAdapters(registry, adapters), broadcast, onError,
    session: (id, cwd) => changes.session(id, cwd) });
  const registryChange = (change: RegistryChange) => {
    if (!registryCb) throw new Error('registry.watch 未订阅');
    registryCb(change);
  };
  return { changes, notifier, frames, broadcast, onError, registryOff, adapterOffs, adapterWatch, registryChange };
}

describe('全局帧对照表', () => {
  it('RegistryChange session 交发布器合并', () => {
    const h = setup();
    h.registryChange(sessionChange('/work/a'));
    expect(h.frames).toEqual([]);
    h.changes.flush();
    expect(h.frames).toMatchObject([{ dirs: ['/work/a'] }]);
    expect(h.broadcast).toHaveBeenCalledTimes(1);
  });

  it('RegistryChange session.removed 不重复通知', () => {
    const h = setup();
    h.registryChange({ kind: 'session.removed', machine: 'local', sessionId: 's1' });
    h.changes.flush();
    expect(h.frames).toEqual([]);
  });

  it('RegistryChange engines → subagents.changed（旧组件装/卸只刷新后端可用性）', () => {
    const h = setup();
    h.registryChange({ kind: 'engines', machine: 'local' });
    expect(h.frames).toEqual([{ t: 'subagents.changed' }]);
  });

  it('RegistryChange accounts → 经由 registry 映射（含传入适配器的类型与远端机器）', () => {
    const h = setup([]);
    h.registryChange(accountsChange('codex'));
    expect(h.frames).toEqual([{ t: 'codex.changed' }, { t: 'subagents.changed' }]);

    h.frames.length = 0;
    const withAdapters = setup();
    withAdapters.registryChange(accountsChange('codex'));
    expect(withAdapters.frames).toEqual([{ t: 'codex.changed' }, { t: 'subagents.changed' }]);

    const remote = setup();
    remote.registryChange(accountsChange('codex', 'other-machine'));
    expect(remote.frames).toEqual([{ t: 'codex.changed' }, { t: 'subagents.changed' }]);
  });

  it.each([
    ['claude', [{ t: 'account.changed', reload: false }, { t: 'subagents.changed' }]],
    ['agy', [{ t: 'agy.changed' }, { t: 'subagents.changed' }]],
    ['codex', [{ t: 'codex.changed' }, { t: 'subagents.changed' }]],
    ['codebuddy', [{ t: 'codebuddy.changed' }, { t: 'subagents.changed' }]],
    ['dsh', [{ t: 'dsh.changed' }, { t: 'subagents.changed' }]],
    ['pi', [{ t: 'pi.changed' }, { t: 'subagents.changed' }]],
    ['kirocli', [{ t: 'kirocli.changed' }, { t: 'subagents.changed' }, { t: 'account.changed', reload: false }]],
  ] as const)('RegistryChange accounts %s → 旧版帧序列', (type, expected) => {
    const h = setup();
    h.registryChange(accountsChange(type));
    expect(h.frames).toEqual(expected);
    expect(h.adapterWatch).not.toHaveBeenCalled();
  });

  it('未知引擎类型的账号变化不发帧（旧版没有该家族的 watcher 分支）', () => {
    const h = setup(['mystery']);
    h.registryChange(accountsChange('mystery'));
    expect(h.frames).toEqual([]);
    expect(h.onError).not.toHaveBeenCalled();
    expect(h.adapterWatch).not.toHaveBeenCalled();
    expect(accountFrames('mystery')).toEqual([]);
    expect(changeFrames(accountsChange('mystery'))).toEqual([]);
  });

  it('每次映射生成独立帧对象，广播方修改帧不会污染后续事件', () => {
    const h = setup();
    h.registryChange(sessionChange('/work/a'));
    h.changes.flush();
    const first = h.frames[0];
    if (first?.t === 'sessions.changed') first.dirs.push('/mutated');
    h.registryChange(sessionChange('/work/a'));
    h.changes.flush();
    expect(h.frames[1]).toMatchObject({ dirs: ['/work/a'] });
  });
});

describe('组件更新 engineUpdated', () => {
  // 旧 server.ts:1875-1901 + 1306-1327 的 onUpdated 逐帧行为模型：
  // claude/agy 只 notifySubagents；codex/codebuddy/dsh/pi/kirocli 经 notifyXChanged
  // 先发家族帧再发 subagents.changed，kirocli 追加 account.changed(false)。
  // 未知类型按任务约定只发 subagents.changed。
  const legacyUpdatedFrames = (type: string): ServerMsg[] => {
    if (type === 'claude' || type === 'agy') return [{ t: 'subagents.changed' }];
    if (type === 'codex') return [{ t: 'codex.changed' }, { t: 'subagents.changed' }];
    if (type === 'codebuddy') return [{ t: 'codebuddy.changed' }, { t: 'subagents.changed' }];
    if (type === 'dsh') return [{ t: 'dsh.changed' }, { t: 'subagents.changed' }];
    if (type === 'pi') return [{ t: 'pi.changed' }, { t: 'subagents.changed' }];
    if (type === 'kirocli') return [{ t: 'kirocli.changed' }, { t: 'subagents.changed' }, { t: 'account.changed', reload: false }];
    return [{ t: 'subagents.changed' }];
  };
  const knownCases: [string, ServerMsg[]][] = [
    ['claude', [{ t: 'subagents.changed' }]],
    ['agy', [{ t: 'subagents.changed' }]],
    ['codex', [{ t: 'codex.changed' }, { t: 'subagents.changed' }]],
    ['codebuddy', [{ t: 'codebuddy.changed' }, { t: 'subagents.changed' }]],
    ['dsh', [{ t: 'dsh.changed' }, { t: 'subagents.changed' }]],
    ['pi', [{ t: 'pi.changed' }, { t: 'subagents.changed' }]],
    ['kirocli', [{ t: 'kirocli.changed' }, { t: 'subagents.changed' }, { t: 'account.changed', reload: false }]],
  ];

  it.each(knownCases)('已知类型 %s 与旧 onUpdated 逐帧一致', (type, expected) => {
    expect(legacyUpdatedFrames(type)).toEqual(expected);
    expect(engineUpdatedFrames(type)).toEqual(expected);
    const h = setup();
    h.notifier.engineUpdated(type);
    expect(h.frames).toEqual(expected);
    expect(h.frames).toEqual(legacyUpdatedFrames(type));
    expect(h.broadcast).toHaveBeenCalledTimes(expected.length);
    h.notifier.dispose();
  });

  it('未知类型只发 subagents.changed（按要求写明的约定）', () => {
    expect(legacyUpdatedFrames('mystery')).toEqual([{ t: 'subagents.changed' }]);
    expect(engineUpdatedFrames('mystery')).toEqual([{ t: 'subagents.changed' }]);
    const h = setup();
    h.notifier.engineUpdated('mystery');
    expect(h.frames).toEqual([{ t: 'subagents.changed' }]);
    expect(h.broadcast).toHaveBeenCalledTimes(1);
    h.notifier.dispose();
  });

  it('engineUpdated 广播抛错后同组其余帧与后续调用继续', () => {
    const h = setup();
    h.broadcast.mockImplementationOnce(() => { throw new Error('boom'); });
    expect(() => h.notifier.engineUpdated('kirocli')).not.toThrow();
    expect(h.broadcast).toHaveBeenCalledTimes(3);
    expect(h.frames).toEqual([{ t: 'subagents.changed' }, { t: 'account.changed', reload: false }]);
    expect(h.onError).toHaveBeenCalledWith('broadcast', expect.any(Error));
    h.notifier.engineUpdated('claude');
    expect(h.broadcast).toHaveBeenCalledTimes(4);
    expect(h.frames.at(-1)).toEqual({ t: 'subagents.changed' });
    h.notifier.dispose();
  });
});

describe('同步时机', () => {
  it('重复会话在发布器窗口内只发一帧', () => {
    vi.useFakeTimers();
    try {
      const h = setup();
      h.registryChange(sessionChange('/work/a'));
      h.registryChange(sessionChange('/work/a'));
      expect(h.frames).toEqual([]);
      vi.advanceTimersByTime(150);
      expect(h.frames).toMatchObject([{ dirs: ['/work/a'] }]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('只走 registry：适配器触发一次账号变化只发一组帧，不重复', () => {
    let registryCb: RegistryWatch | undefined;
    const registryOff = vi.fn();
    const registry = {
      machine: 'local',
      watch(cb: RegistryWatch) { registryCb = cb; return registryOff; },
    };
    const engineOff = vi.fn();
    const callbacks: AccountWatch[] = [];
    const watchAccounts = vi.fn((cb: AccountWatch) => { callbacks.push(cb); return engineOff; });
    const adapter = { type: 'codex', watchAccounts };
    // 模拟 LocalEngine 注册时订阅适配器并同步转发为 registry accounts 事件。
    watchAccounts(() => { registryCb!(accountsChange('codex')); });
    const frames: ServerMsg[] = [];
    const notifier = createGlobalNotifier({
      registry: registryWithAdapters(registry, [adapter]),
      broadcast: (msg) => frames.push(msg),
    });
    expect(callbacks).toHaveLength(1);
    expect(watchAccounts).toHaveBeenCalledTimes(1);
    callbacks.forEach((cb) => cb());
    expect(frames).toEqual([{ t: 'codex.changed' }, { t: 'subagents.changed' }]);
    expect(engineOff).not.toHaveBeenCalled();
    notifier.dispose();
    expect(registryOff).toHaveBeenCalledTimes(1);
    callbacks.forEach((cb) => cb());
    expect(frames).toHaveLength(2);
  });

  it('适配器缺少 watchAccounts、抛错或返回 Promise：notifier 不直订，registry accounts 仍能映射', () => {
    let registryCb: RegistryWatch | undefined;
    const registry = {
      machine: 'local',
      watch(cb: RegistryWatch) { registryCb = cb; return () => {}; },
    };
    const frames: ServerMsg[] = [];
    const onError = vi.fn();
    const throwing = vi.fn(() => { throw new Error('注册失败'); });
    const returningPromise = vi.fn(() => Promise.resolve(() => {}) as unknown as () => void);
    const notifier = createGlobalNotifier({
      registry: registryWithAdapters(registry, [
        { type: 'codex' },
        { type: 'pi', watchAccounts: throwing },
        { type: 'dsh', watchAccounts: returningPromise },
      ]),
      broadcast: (msg) => frames.push(msg),
      onError,
    });
    expect(throwing).not.toHaveBeenCalled();
    expect(returningPromise).not.toHaveBeenCalled();
    registryCb!(accountsChange('codex'));
    registryCb!(accountsChange('pi'));
    registryCb!(accountsChange('dsh'));
    expect(frames).toEqual([
      { t: 'codex.changed' }, { t: 'subagents.changed' },
      { t: 'pi.changed' }, { t: 'subagents.changed' },
      { t: 'dsh.changed' }, { t: 'subagents.changed' },
    ]);
    expect(onError).not.toHaveBeenCalled();
    notifier.dispose();
  });
});

describe('账号变化只走 registry', () => {
  it('通知器不接受直接订阅适配器的参数', () => {
    expectTypeOf<Parameters<typeof createGlobalNotifier>[0]>().not.toHaveProperty('adapters');
  });

  it('同一类型重新注册后 registry accounts 仍正常发帧（问题 1 的等价断言）', () => {
    const h = setup();
    h.registryChange(accountsChange('codex'));
    expect(h.frames).toEqual([{ t: 'codex.changed' }, { t: 'subagents.changed' }]);
    h.frames.length = 0;
    // 注销后再注册（新 LocalEngine 重新订阅适配器），后续账号变化仍应出帧
    h.registryChange({ kind: 'engines', machine: 'local' });
    h.registryChange({ kind: 'engines', machine: 'local' });
    expect(h.frames).toEqual([{ t: 'subagents.changed' }, { t: 'subagents.changed' }]);
    h.frames.length = 0;
    h.registryChange(accountsChange('codex'));
    expect(h.frames).toEqual([{ t: 'codex.changed' }, { t: 'subagents.changed' }]);
    h.notifier.dispose();
  });

  it('适配器异步注册完成前到达的本机 registry accounts 事件不丢（问题 2 的等价断言）', async () => {
    let registryCb: RegistryWatch | undefined;
    const registry = {
      machine: 'local',
      watch(cb: RegistryWatch) { registryCb = cb; return () => {}; },
    };
    let complete: (() => void) | undefined;
    const registered: AccountWatch[] = [];
    const adapter = {
      type: 'codex',
      // 契约要求同步注册；这里模拟同步返回 off、内部登记异步完成的适配器
      watchAccounts(cb: AccountWatch) {
        complete = () => { registered.push(cb); };
        return () => {};
      },
    };
    const frames: ServerMsg[] = [];
    const notifier = createGlobalNotifier({
      registry: registryWithAdapters(registry, [adapter]),
      broadcast: (msg) => frames.push(msg),
    });
    // 直订若存在会等异步登记完成；notifier 只订阅 registry，事件在完成前到达也不丢
    expect(complete).toBeUndefined();
    registryCb!(accountsChange('codex'));
    expect(frames).toEqual([{ t: 'codex.changed' }, { t: 'subagents.changed' }]);
    await Promise.resolve();
    expect(registered).toEqual([]);
    expect(frames).toHaveLength(2);
    notifier.dispose();
  });
});

describe('dispose', () => {
  it('取消全部订阅且幂等，dispose 后不再发帧', () => {
    const h = setup();
    h.notifier.dispose();
    expect(h.registryOff).toHaveBeenCalledTimes(1);
    expect(h.adapterWatch).not.toHaveBeenCalled();
    for (const off of h.adapterOffs.values()) expect(off).not.toHaveBeenCalled();

    h.registryChange(sessionChange('/work/a'));
    h.notifier.engineUpdated('codex');
    expect(h.frames).toEqual([]);

    h.notifier.dispose();
    expect(h.registryOff).toHaveBeenCalledTimes(1);
    for (const off of h.adapterOffs.values()) expect(off).not.toHaveBeenCalled();
  });

  it('registry 取消函数抛错时仍完成 dispose 并报告，不外抛', () => {
    let registryCb: RegistryWatch | undefined;
    const adapterOff = vi.fn();
    const registry = {
      machine: 'local',
      watch(cb: RegistryWatch) {
        registryCb = cb;
        return () => { throw new Error('registry 取消失败'); };
      },
    };
    const onError = vi.fn();
    const notifier = createGlobalNotifier({
      registry: registryWithAdapters(registry, [{ type: 'codex', watchAccounts: () => adapterOff }]),
      broadcast: () => {},
      onError,
    });
    expect(() => notifier.dispose()).not.toThrow();
    expect(adapterOff).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith('dispose:registry', expect.any(Error));
    expect(() => {
      registryCb!(sessionChange('/work/a'));
    }).not.toThrow();
  });

  it('广播第一帧时重入 dispose：同一组后续帧不再发', () => {
    const h = setup(['codex']);
    h.broadcast.mockImplementation((msg: ServerMsg) => {
      h.frames.push(msg);
      h.notifier.dispose();
    });
    h.registryChange(accountsChange('codex'));
    expect(h.frames).toEqual([{ t: 'codex.changed' }]);
  });
});

describe('异常隔离', () => {
  it('notifier 回调吞掉广播异常，不影响同一 registry.watch 的其他监听器', () => {
    const listeners = new Set<RegistryWatch>();
    const registry = {
      machine: 'local',
      watch(cb: RegistryWatch) {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
    };
    let other = 0;
    const onError = vi.fn();
    const notifier = createGlobalNotifier({
      registry,
      broadcast: () => { throw new Error('广播失败'); },
      onError,
    });
    registry.watch(() => { other++; });
    expect(() => {
      for (const cb of [...listeners]) cb(accountsChange('codex'));
    }).not.toThrow();
    expect(other).toBe(1);
    expect(listeners.size).toBe(2);
    expect(onError).toHaveBeenCalledWith('broadcast', expect.any(Error));
    notifier.dispose();
    expect(listeners.size).toBe(1);
  });

  it('广播抛错后同组其余帧与后续事件继续发', () => {
    const h = setup(['codex']);
    h.broadcast.mockImplementationOnce(() => { throw new Error('boom'); });
    expect(() => h.registryChange(accountsChange('codex'))).not.toThrow();
    expect(h.broadcast).toHaveBeenCalledTimes(2);
    expect(h.frames).toEqual([{ t: 'subagents.changed' }]);
    expect(h.onError).toHaveBeenCalledWith('broadcast', expect.any(Error));
    h.registryChange(accountsChange('codex'));
    expect(h.broadcast).toHaveBeenCalledTimes(4);
    expect(h.frames.length).toBe(3);
    expect(h.frames[0]).toEqual({ t: 'subagents.changed' });
    expect(h.frames.slice(1)).toEqual([{ t: 'codex.changed' }, { t: 'subagents.changed' }]);
    h.notifier.dispose();
  });

  it('适配器 watchAccounts 登记回调后抛错：不直订不双发，dispose 后不再收帧（问题 3 的等价断言）', () => {
    let registryCb: RegistryWatch | undefined;
    const registryOff = vi.fn();
    const registry = {
      machine: 'local',
      watch(cb: RegistryWatch) { registryCb = cb; return registryOff; },
    };
    const registered: AccountWatch[] = [];
    const adapter = {
      type: 'codex',
      watchAccounts(cb: AccountWatch) {
        registered.push(cb);
        throw new Error('登记后抛错');
      },
    };
    const frames: ServerMsg[] = [];
    const onError = vi.fn();
    const notifier = createGlobalNotifier({
      registry: registryWithAdapters(registry, [adapter]),
      broadcast: (msg) => frames.push(msg),
      onError,
    });
    expect(registered).toHaveLength(0);
    expect(onError).not.toHaveBeenCalled();
    registryCb!(accountsChange('codex'));
    expect(frames).toEqual([{ t: 'codex.changed' }, { t: 'subagents.changed' }]);
    registered.forEach((cb) => cb());
    expect(frames).toHaveLength(2);
    notifier.dispose();
    expect(registryOff).toHaveBeenCalledTimes(1);
    registryCb!(accountsChange('codex'));
    expect(frames).toHaveLength(2);
  });

  it('registry.watch 抛错后 engineUpdated 仍可用，畸形变化不抛出', () => {
    const frames: ServerMsg[] = [];
    const onError = vi.fn();
    const n1 = createGlobalNotifier({
      registry: {
        machine: 'local',
        watch() { throw new Error('watch 失败'); },
      },
      broadcast: (msg) => frames.push(msg),
      onError,
    });
    n1.engineUpdated('agy');
    expect(frames).toEqual([{ t: 'subagents.changed' }]);
    expect(onError).toHaveBeenCalledWith('registry.watch', expect.any(Error));

    let registryCb: RegistryWatch | undefined;
    const n2 = createGlobalNotifier({
      registry: {
        machine: 'local',
        watch(cb: RegistryWatch) { registryCb = cb; return () => {}; },
      },
      broadcast: (msg) => frames.push(msg),
      onError,
    });
    const before = frames.length;
    expect(() => registryCb!(null as unknown as RegistryChange)).not.toThrow();
    expect(frames).toHaveLength(before);
    expect(onError).toHaveBeenCalledWith('registry', expect.any(Error));
    registryCb!({ kind: 'engines', machine: 'local' });
    expect(frames.at(-1)).toEqual({ t: 'subagents.changed' });
    n1.dispose();
    n2.dispose();
  });
});

describe('与旧广播并存', () => {
  const kinds: RegistryChange[] = [
    sessionChange('/work/a'), { kind: 'session.removed', machine: 'local', sessionId: 's1' },
    { kind: 'engines', machine: 'local' }, accountsChange('codex'), accountsChange('kirocli'),
  ];
  const group = (change: RegistryChange) => change.kind === 'accounts' ? 'accounts:' + change.type : change.kind;

  // 旧广播逐类移除，移除到第几类都只收到一组帧
  it.each(kinds.map((_, i) => i).concat(kinds.length))('已移除 %i 类旧广播时，每类变化只有一组帧', (moved) => {
    const taken = new Set(kinds.slice(0, moved).map(group));
    const frames: ServerMsg[] = [];
    let changed!: RegistryWatch;
    const notifier = createGlobalNotifier({
      registry: { machine: 'local', watch: (cb: RegistryWatch) => { changed = cb; return () => {}; } },
      broadcast: (msg) => { frames.push(msg); },
      accept: (change) => taken.has(group(change)),
    });
    for (const change of kinds) {
      frames.length = 0;
      if (!taken.has(group(change))) frames.push(...changeFrames(change)); // 尚未移除的旧广播
      changed(change);
      expect(frames).toEqual(changeFrames(change));
    }
    frames.length = 0;
    notifier.engineUpdated('codex');
    expect(frames).toEqual(engineUpdatedFrames('codex'));
    notifier.dispose();
  });

  it('过滤函数出错只记录，不影响后续变化', () => {
    const frames: ServerMsg[] = [], onError = vi.fn();
    let changed!: RegistryWatch, broken = true;
    createGlobalNotifier({
      registry: { machine: 'local', watch: (cb: RegistryWatch) => { changed = cb; return () => {}; } },
      broadcast: (msg) => { frames.push(msg); }, onError,
      session: (id, cwd) => expect([id, cwd]).toEqual(['s1', '/a']),
      accept: () => { if (broken) throw new Error('坏了'); return true; },
    });
    changed(sessionChange('/a'));
    broken = false;
    changed(sessionChange('/a'));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(frames).toEqual([]);
  });
});
