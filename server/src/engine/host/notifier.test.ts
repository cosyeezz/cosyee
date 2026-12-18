import { describe, expect, it, vi } from 'vitest';
import type { EngineSessionInfo, ServerMsg } from '@cosyee/shared';
import type { RegistryChange } from '../contract.js';
import { accountFrames, changeFrames, createGlobalNotifier } from './notifier.js';

type RegistryWatch = (change: RegistryChange) => void;
type AccountWatch = () => void;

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
  const adapterCbs = new Map<string, AccountWatch>();
  const adapterOffs = new Map<string, ReturnType<typeof vi.fn>>();
  const adapters = types.map((type) => {
    const off = vi.fn();
    adapterOffs.set(type, off);
    return {
      type,
      watchAccounts(cb: AccountWatch) {
        adapterCbs.set(type, cb);
        return off;
      },
    };
  });
  const frames: ServerMsg[] = [];
  const broadcast = vi.fn((msg: ServerMsg) => { frames.push(msg); });
  const onError = vi.fn();
  const notifier = createGlobalNotifier({ registry, adapters, broadcast, onError });
  const registryChange = (change: RegistryChange) => {
    if (!registryCb) throw new Error('registry.watch 未订阅');
    registryCb(change);
  };
  const account = (type: string) => {
    const cb = adapterCbs.get(type);
    if (!cb) throw new Error('adapter.watchAccounts 未订阅：' + type);
    cb();
  };
  return { notifier, frames, broadcast, onError, registryOff, adapterOffs, registryChange, account };
}

describe('全局帧对照表', () => {
  it('RegistryChange session → sessions.changed { cwd }，只带旧字段', () => {
    const h = setup();
    h.registryChange(sessionChange('/work/a'));
    expect(h.frames).toEqual([{ t: 'sessions.changed', cwd: '/work/a' }]);
    expect(h.broadcast).toHaveBeenCalledTimes(1);
  });

  it('RegistryChange session.removed → sidebar.changed（旧 forgetSession → notifySidebar）', () => {
    const h = setup();
    h.registryChange({ kind: 'session.removed', machine: 'local', sessionId: 's1' });
    expect(h.frames).toEqual([{ t: 'sidebar.changed' }]);
  });

  it('RegistryChange engines → subagents.changed（旧组件装/卸只刷新后端可用性）', () => {
    const h = setup();
    h.registryChange({ kind: 'engines', machine: 'local' });
    expect(h.frames).toEqual([{ t: 'subagents.changed' }]);
  });

  it('RegistryChange accounts → 经由 registry 映射（未直接订阅的适配器类型，本节同时覆盖本地与远端机器）', () => {
    const h = setup([]);
    h.registryChange(accountsChange('codex'));
    expect(h.frames).toEqual([{ t: 'codex.changed' }, { t: 'subagents.changed' }]);

    h.frames.length = 0;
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
  ] as const)('适配器 watchAccounts %s → 旧版帧序列', (type, expected) => {
    const h = setup();
    h.account(type);
    expect(h.frames).toEqual(expected);
  });

  it('未知引擎类型的账号变化不发帧（旧版没有该家族的 watcher 分支）', () => {
    const h = setup(['mystery']);
    h.account('mystery');
    expect(h.frames).toEqual([]);
    expect(h.onError).not.toHaveBeenCalled();

    const r = setup([]);
    r.registryChange(accountsChange('mystery'));
    expect(r.frames).toEqual([]);
    expect(accountFrames('mystery')).toEqual([]);
    expect(changeFrames(accountsChange('mystery'))).toEqual([]);
  });

  it('每次映射生成独立帧对象，广播方修改帧不会污染后续事件', () => {
    const h = setup();
    h.registryChange(sessionChange('/work/a'));
    const first = h.frames[0] as { t: 'sessions.changed'; cwd: string };
    first.cwd = '/mutated';
    h.registryChange(sessionChange('/work/a'));
    expect(h.frames[1]).toEqual({ t: 'sessions.changed', cwd: '/work/a' });
  });
});

describe('同步时机', () => {
  it('旧版无去抖：每次变化立即广播，不创建定时器', () => {
    vi.useFakeTimers();
    try {
      const h = setup();
      h.registryChange(sessionChange('/work/a'));
      h.registryChange(sessionChange('/work/a'));
      expect(h.frames).toEqual([
        { t: 'sessions.changed', cwd: '/work/a' },
        { t: 'sessions.changed', cwd: '/work/a' },
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('本机已直接订阅的适配器：registry 转发的 accounts 事件不重复出帧', () => {
    const h = setup();
    h.account('codex');
    expect(h.frames).toHaveLength(2);
    h.frames.length = 0;
    h.registryChange(accountsChange('codex'));
    expect(h.frames).toEqual([]);
    // 反过来：先收到转发再收到直订回调，也只由直订回调出帧
    h.account('codex');
    expect(h.frames).toHaveLength(2);
  });

  it('适配器没有 watchAccounts 或 watchAccounts 注册失败时，registry accounts 仍能映射', () => {
    let registryCb: RegistryWatch | undefined;
    const registry = {
      machine: 'local',
      watch(cb: RegistryWatch) { registryCb = cb; return () => {}; },
    };
    const frames: ServerMsg[] = [];
    const onError = vi.fn();
    const notifier = createGlobalNotifier({
      registry,
      adapters: [
        { type: 'codex' },
        { type: 'pi', watchAccounts() { throw new Error('注册失败'); } },
      ],
      broadcast: (msg) => frames.push(msg),
      onError,
    });
    registryCb!(accountsChange('codex'));
    registryCb!(accountsChange('pi'));
    expect(frames).toEqual([
      { t: 'codex.changed' }, { t: 'subagents.changed' },
      { t: 'pi.changed' }, { t: 'subagents.changed' },
    ]);
    expect(onError).toHaveBeenCalledWith('watchAccounts:pi', expect.any(Error));
    notifier.dispose();
  });
});

describe('dispose', () => {
  it('取消全部订阅且幂等，dispose 后不再发帧', () => {
    const h = setup();
    h.notifier.dispose();
    expect(h.registryOff).toHaveBeenCalledTimes(1);
    for (const off of h.adapterOffs.values()) expect(off).toHaveBeenCalledTimes(1);

    h.registryChange(sessionChange('/work/a'));
    h.account('codex');
    expect(h.frames).toEqual([]);

    h.notifier.dispose();
    expect(h.registryOff).toHaveBeenCalledTimes(1);
    for (const off of h.adapterOffs.values()) expect(off).toHaveBeenCalledTimes(1);
  });

  it('某个取消函数抛错时继续取消其余订阅并报告', () => {
    let registryCb: RegistryWatch | undefined;
    const adapterOff = vi.fn(() => { throw new Error('取消失败'); });
    const registry = {
      machine: 'local',
      watch(cb: RegistryWatch) {
        registryCb = cb;
        return () => { throw new Error('registry 取消失败'); };
      },
    };
    const onError = vi.fn();
    const notifier = createGlobalNotifier({
      registry,
      adapters: [{ type: 'codex', watchAccounts: () => adapterOff }],
      broadcast: () => {},
      onError,
    });
    expect(() => notifier.dispose()).not.toThrow();
    expect(adapterOff).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('dispose:registry', expect.any(Error));
    expect(onError).toHaveBeenCalledWith('dispose:accounts:codex', expect.any(Error));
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
    h.account('codex');
    expect(h.frames).toEqual([{ t: 'codex.changed' }]);
  });
});

describe('异常隔离', () => {
  it('notifier 回调吞掉广播异常，不影响同一适配器的其他订阅者', () => {
    const callbacks: AccountWatch[] = [];
    const adapter = {
      type: 'codex',
      watchAccounts(cb: AccountWatch) {
        callbacks.push(cb);
        return () => {};
      },
    };
    let other = 0;
    const onError = vi.fn();
    const notifier = createGlobalNotifier({
      registry: { machine: 'local', watch: () => () => {} },
      adapters: [adapter],
      broadcast: () => { throw new Error('广播失败'); },
      onError,
    });
    adapter.watchAccounts(() => { other++; });
    expect(() => callbacks.forEach((cb) => cb())).not.toThrow();
    expect(other).toBe(1);
    expect(callbacks).toHaveLength(2);
    expect(onError).toHaveBeenCalledWith('broadcast', expect.any(Error));
    notifier.dispose();
  });

  it('广播抛错后同组其余帧与后续事件继续发', () => {
    const h = setup(['codex']);
    h.broadcast.mockImplementationOnce(() => { throw new Error('boom'); });
    expect(() => h.account('codex')).not.toThrow();
    expect(h.broadcast).toHaveBeenCalledTimes(2);
    expect(h.frames).toEqual([{ t: 'subagents.changed' }]);
    expect(h.onError).toHaveBeenCalledWith('broadcast', expect.any(Error));
    h.account('codex');
    expect(h.broadcast).toHaveBeenCalledTimes(4);
    expect(h.frames.length).toBe(3);
    expect(h.frames[0]).toEqual({ t: 'subagents.changed' });
    expect(h.frames.slice(1)).toEqual([{ t: 'codex.changed' }, { t: 'subagents.changed' }]);
  });

  it('适配器 watchAccounts 注册抛错不影响其他适配器订阅', () => {
    let registryCb: RegistryWatch | undefined;
    const piCallbacks: AccountWatch[] = [];
    const frames: ServerMsg[] = [];
    const onError = vi.fn();
    const notifier = createGlobalNotifier({
      registry: {
        machine: 'local',
        watch(cb: RegistryWatch) { registryCb = cb; return () => {}; },
      },
      adapters: [
        { type: 'codex', watchAccounts() { throw new Error('坏了'); } },
        { type: 'pi', watchAccounts(cb: AccountWatch) { piCallbacks.push(cb); return () => {}; } },
      ],
      broadcast: (msg) => frames.push(msg),
      onError,
    });
    piCallbacks.forEach((cb) => cb());
    expect(frames).toEqual([{ t: 'pi.changed' }, { t: 'subagents.changed' }]);
    expect(onError).toHaveBeenCalledWith('watchAccounts:codex', expect.any(Error));
    // 注册失败的 codex 退回走 registry 转发
    frames.length = 0;
    registryCb!(accountsChange('codex'));
    expect(frames).toEqual([{ t: 'codex.changed' }, { t: 'subagents.changed' }]);
    notifier.dispose();
  });

  it('registry.watch 抛错不影响适配器订阅，畸形变化不抛出', () => {
    const cbs: AccountWatch[] = [];
    const frames: ServerMsg[] = [];
    const onError = vi.fn();
    const notifier = createGlobalNotifier({
      registry: {
        machine: 'local',
        watch() { throw new Error('watch 失败'); },
      },
      adapters: [{ type: 'agy', watchAccounts(cb: AccountWatch) { cbs.push(cb); return () => {}; } }],
      broadcast: (msg) => frames.push(msg),
      onError,
    });
    cbs.forEach((cb) => cb());
    expect(frames).toEqual([{ t: 'agy.changed' }, { t: 'subagents.changed' }]);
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
    registryCb!(sessionChange('/work/a'));
    expect(frames.at(-1)).toEqual({ t: 'sessions.changed', cwd: '/work/a' });
    notifier.dispose();
    n2.dispose();
  });
});
