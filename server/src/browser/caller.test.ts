import { afterEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_CALLER_ENV, browserCallerEnv, browserCallerOf, releaseBrowserCaller, setBrowserCallerReleaser } from './caller.js';

afterEach(() => setBrowserCallerReleaser(null));

describe('browserCallerOf', () => {
  it('合法的短 id 原样使用，同一个任务续聊得到同一个', () => {
    expect(browserCallerOf('dlg_0123456789abcdef01234567')).toMatch(/^t[0-9a-f]{14}$/); // 27 字符 > 24：哈希
    expect(browserCallerOf('dlg_abc-1')).toBe('dlg_abc-1');
    expect(browserCallerOf('dlg_0123456789abcdef01234567')).toBe(browserCallerOf('dlg_0123456789abcdef01234567'));
  });

  it('含非法字符或过长：哈希成 ≤24 字符的 [A-Za-z0-9_-]，不同任务不同', () => {
    for (const id of ['a'.repeat(100), '../x y', '委派-1', 'a$(rm)']) {
      const c = browserCallerOf(id);
      expect(c).toMatch(/^[A-Za-z0-9_-]{1,24}$/);
    }
    expect(browserCallerOf('a'.repeat(100))).not.toBe(browserCallerOf('a'.repeat(101)));
  });
});

describe('browserCallerEnv / releaseBrowserCaller', () => {
  it('有任务 id 才注入环境变量', () => {
    expect(browserCallerEnv('job-1')).toEqual({ [BROWSER_CALLER_ENV]: 'job-1' });
    expect(browserCallerEnv(undefined)).toEqual({});
    expect(browserCallerEnv('')).toEqual({});
  });

  it('释放：按同一个调用方标识通知浏览器管理器；没接上 / 抛错 / 拒绝都不影响调用方', async () => {
    expect(() => releaseBrowserCaller('job-1')).not.toThrow();
    const fn = vi.fn(async (_caller: string) => {});
    setBrowserCallerReleaser(fn);
    releaseBrowserCaller('job-1');
    releaseBrowserCaller('x'.repeat(50));
    releaseBrowserCaller(undefined);
    expect(fn.mock.calls.map((c) => c[0])).toEqual(['job-1', browserCallerOf('x'.repeat(50))]);
    setBrowserCallerReleaser(() => {
      throw new Error('boom');
    });
    expect(() => releaseBrowserCaller('job-2')).not.toThrow();
    setBrowserCallerReleaser(async () => {
      throw new Error('boom');
    });
    expect(() => releaseBrowserCaller('job-3')).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
  });
});
