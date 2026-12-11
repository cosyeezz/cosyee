import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BROWSER_CALLER_ENV,
  browserCallerEnv,
  browserCallerInfo,
  browserCallerOf,
  clearBrowserCallers,
  findBrowserCaller,
  isSessionCaller,
  listBrowserCallers,
  listTransferTargets,
  newProcessCaller,
  registerBrowserCaller,
  releaseBrowserCaller,
  sessionCallerOf,
  setBrowserCallerReleaser,
  setBrowserSessionLookup,
  unregisterBrowserCaller,
  USER_BROWSER_CALLER,
} from './caller.js';

afterEach(() => {
  setBrowserCallerReleaser(null);
  setBrowserSessionLookup(null);
  clearBrowserCallers();
});

describe('sessionCallerOf / isSessionCaller', () => {
  it('返回 s + sha1 前 14 位十六进制，同一会话稳定、不同会话不同', () => {
    const a = sessionCallerOf('session-uuid-1');
    const b = sessionCallerOf('session-uuid-2');
    expect(a).toMatch(/^s[0-9a-f]{14}$/);
    expect(a).toBe(sessionCallerOf('session-uuid-1'));
    expect(a).not.toBe(b);
    expect(isSessionCaller(a)).toBe(true);
    expect(isSessionCaller('main')).toBe(false);
    expect(isSessionCaller(newProcessCaller())).toBe(false);
  });
});

describe('browserCallerInfo / registerBrowserCaller / findBrowserCaller', () => {
  it('main 恒返回用户；主会话按需动态取标题不缓存死；支持未显式登记时按会话列表查到', () => {
    expect(browserCallerInfo(USER_BROWSER_CALLER)).toEqual({
      caller: 'main',
      kind: 'user',
      label: '用户',
    });

    const titles = new Map<string, string>([
      ['sess-1', '初始标题'],
      ['sess-2', '另一个会话'],
    ]);
    setBrowserSessionLookup({
      titleOf: (id) => titles.get(id) ?? '',
      sessionIds: () => titles.keys(),
    });

    const c1 = sessionCallerOf('sess-1');
    registerBrowserCaller({ caller: c1, kind: 'session', sessionId: 'sess-1', label: '' });
    expect(browserCallerInfo(c1)).toEqual({
      caller: c1,
      kind: 'session',
      sessionId: 'sess-1',
      label: '初始标题',
    });

    // 标题变更后实时反映，不缓存死
    titles.set('sess-1', '改名后的标题');
    expect(browserCallerInfo(c1)?.label).toBe('改名后的标题');

    // 未显式登记的 sess-2 也能通过注入查询查到
    const c2 = sessionCallerOf('sess-2');
    expect(browserCallerInfo(c2)).toEqual({
      caller: c2,
      kind: 'session',
      sessionId: 'sess-2',
      label: '另一个会话',
    });
    expect(listBrowserCallers().map((x) => x.caller).sort()).toEqual([c1, c2].sort());
  });

  it('反查 findBrowserCaller：支持主会话 id 与委派 conversation_id（池化进程级覆盖登记取最新）', () => {
    const titles = new Map<string, string>([['sess-a', '会话 A']]);
    setBrowserSessionLookup({
      titleOf: (id) => titles.get(id) ?? '',
      sessionIds: () => titles.keys(),
    });

    expect(findBrowserCaller('sess-a')).toBe(sessionCallerOf('sess-a'));
    expect(findBrowserCaller('unknown-id')).toBeNull();

    const parent = sessionCallerOf('sess-a');
    const taskCaller = browserCallerOf('conv-123');
    registerBrowserCaller({
      caller: taskCaller,
      kind: 'delegate',
      conversationId: 'conv-123',
      parentCaller: parent,
      label: '调研任务',
    });
    expect(findBrowserCaller('conv-123')).toBe(taskCaller);
    expect(browserCallerInfo(taskCaller)).toMatchObject({
      kind: 'delegate',
      conversationId: 'conv-123',
      parentCaller: parent,
      label: '调研任务',
    });

    // 池化后端拿到进程级 caller 后登记到同一 conversationId：反查返回进程级 caller
    const procCaller = newProcessCaller();
    registerBrowserCaller({
      caller: procCaller,
      kind: 'delegate',
      conversationId: 'conv-123',
      parentCaller: parent,
      label: '调研任务',
    });
    expect(findBrowserCaller('conv-123')).toBe(procCaller);

    unregisterBrowserCaller(procCaller);
    expect(browserCallerInfo(procCaller)).toBeNull();
    expect(findBrowserCaller('conv-123')).toBe(taskCaller);

    unregisterBrowserCaller(taskCaller);
    expect(findBrowserCaller('conv-123')).toBeNull();
  });

  it('移交目标包含活主会话和活委派，排除历史会话并去重池化委派', () => {
    const parent = sessionCallerOf('running');
    setBrowserSessionLookup({
      titleOf: (id) => id === 'running' ? '活会话' : '历史会话',
      sessionIds: () => ['running', 'history'],
      liveSessionIds: () => ['running'],
    });
    registerBrowserCaller({ caller: sessionCallerOf('history'), kind: 'session', sessionId: 'history', label: '历史会话' });
    registerBrowserCaller({ caller: 'task', kind: 'delegate', label: '委派', parentCaller: parent, conversationId: 'conv' });
    registerBrowserCaller({ caller: 'proc', kind: 'delegate', label: '委派', parentCaller: parent, conversationId: 'conv' });
    expect(listTransferTargets()).toEqual([
      { caller: 'main', kind: 'user', label: '用户' },
      { caller: parent, kind: 'session', sessionId: 'running', label: '活会话' },
      { caller: 'proc', kind: 'delegate', label: '委派', parentCaller: parent, conversationId: 'conv' },
    ]);
  });
});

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
