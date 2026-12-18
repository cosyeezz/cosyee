import { describe, expect, it, vi } from 'vitest';
import { startBrowserGuest, validStart } from '../../../engine-host/browser-guest.ts';
import type { Link } from '../engine/contract.ts';
import { waitFor } from './testkit.ts';

describe('browser-guest 启动参数校验', () => {
  const start = { type: 'browser', key: 'abc_-1', uid: 1000, gid: 1000 };
  const check = (value: unknown, uid: number | undefined = 1000) => validStart(value, () => uid);

  it('接受合法浏览器启动参数与 uid 边界', () => {
    expect(check(start)).toBe(true);
    expect(check({ ...start, key: 'A'.repeat(128) })).toBe(true);
    expect(check({ ...start, key: 'a-z_0' })).toBe(true);
    expect(check({ ...start, gid: 2000 })).toBe(true);
    expect(check({ ...start, uid: 1000 }, 1000)).toBe(true);
    expect(check({ ...start, uid: 1254 }, 1254)).toBe(true);
    expect(validStart(start, () => undefined)).toBe(true);
  });

  it('拒绝非 browser 类型和非法 key', () => {
    for (const value of [
      null, undefined, 'browser', 1, [],
      { ...start, type: 'terminal' },
      { ...start, type: undefined },
      { ...start, key: '' },
      { ...start, key: 'a'.repeat(129) },
      { ...start, key: 'a/b' },
      { ...start, key: 'a b' },
      { ...start, key: 'a.b' },
      { ...start, key: '测试' },
      { ...start, key: 'é' },
      { ...start, key: 'ＡＢ' },
      { ...start, key: 'a\nb' },
    ]) expect(check(value), JSON.stringify(value) ?? String(value)).toBe(false);
  });

  it('拒绝非法 uid/gid、保留区间及与进程身份不符的 uid', () => {
    for (const uid of [0, -1, 1.5, NaN, Infinity, '1000', null]) {
      expect(check({ ...start, uid }), String(uid)).toBe(false);
    }
    for (const uid of [1001, 1253]) {
      expect(check({ ...start, uid }, uid), String(uid)).toBe(false);
    }
    for (let uid = 1001; uid <= 1253; uid++) {
      expect(check({ ...start, uid }, uid), String(uid)).toBe(false);
    }
    for (const gid of [0, -1, 1000.5, NaN, '1000', null]) {
      expect(check({ ...start, gid }), String(gid)).toBe(false);
    }
    expect(check(start, 1001)).toBe(false);
    expect(check(start, 0)).toBe(false);
    expect(check(start, 1254)).toBe(false);
  });

  it.runIf(typeof process.getuid !== 'function')('缺少 process.getuid 时默认接受合法参数', () => {
    expect(validStart(start)).toBe(true);
  });
});

describe('browser-guest 生命周期', () => {
  it('链路关闭时解除绑定、关闭 guest 并退出一次', async () => {
    let onState: ((state: Link['state']) => void) | undefined;
    const link = {
      state: 'open',
      onState(cb: (state: Link['state']) => void) {
        onState = cb;
        return () => {};
      },
    } as unknown as Link;
    const unbind = vi.fn();
    const close = vi.fn(async () => {});
    const guest = {
      bind: vi.fn((target: Link) => {
        expect(target).toBe(link);
        return unbind;
      }),
      close,
    };
    const exit = vi.fn((_code: number) => {});
    const keys: string[] = [];
    startBrowserGuest({
      start: { type: 'browser', key: 'abc_-1', uid: 1000, gid: 1000 },
      link,
      createGuest: key => {
        keys.push(key);
        return guest;
      },
      exit,
    });
    expect(keys).toEqual(['abc_-1']);
    expect(guest.bind).toHaveBeenCalledTimes(1);
    expect(unbind).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    onState!('open');
    expect(close).not.toHaveBeenCalled();
    onState!('closed');
    onState!('closed');
    await waitFor(() => exit.mock.calls.length === 1);
    expect(unbind).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
