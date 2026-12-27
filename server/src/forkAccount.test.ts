// 分支沿用来源会话的账号：并行模式下新会话没有绑定就会落到当前账号，
// 换了账号（组织）后消息段的提示词缓存全部失效，分支首轮要把整段历史重写一遍。
import { describe, expect, it, vi } from 'vitest';
import { Manager, type SessionAccounts } from './claude/manager.js';
import { HttpError } from './workspaces.js';
import { testDual, testSessionStore } from './engine/testing/testDual.js';

function make(boundSrc: string | null, active: string | null = 'active') {
  const sessionStore = testSessionStore();
  if (boundSrc !== null) sessionStore.bind('src', { engine: 'claude', accountId: boundSrc });
  const bindSpy = vi.spyOn(sessionStore, 'bind');
  const resolve = vi.fn((id: string) => {
    const account = sessionStore.boundClaudeAccount(id) ?? active;
    if (!account) throw new HttpError(409, '会话账号不可用，请重新选择账号');
    return { id: account, dir: null };
  });
  const accounts = {
    resolve,
    resolveForFork: vi.fn((id: string) => sessionStore.boundClaudeAccount(id) || active ? resolve(id) : null),
    boundAccount: (id: string) => sessionStore.boundClaudeAccount(id),
    prepare: vi.fn(),
  };
  const sessions = { fork: vi.fn(async () => ({ sessionId: 'branch' })) };
  const m = new Manager({ sessionStore, dual: testDual(), transcriptWrites: sessions, accounts, deferRecover: true } as never);
  return { m, accounts, sessions, sessionStore, bindSpy };
}

describe('Manager.fork 账号继承', () => {
  it('无绑定、无登录账号只复制本地历史，不绑定、不准备账号或启动进程', async () => {
    const { m, accounts, sessions, sessionStore, bindSpy } = make(null, null);
    const result = await m.fork('src', 'F:\\ws', 'target');
    expect(result).toEqual({ sessionId: 'branch' });
    expect(sessions.fork).toHaveBeenCalledWith('src', expect.any(String), 'target');
    expect(accounts.resolveForFork).toHaveBeenCalledWith('src');
    expect(accounts.resolve).not.toHaveBeenCalled();
    expect(bindSpy).not.toHaveBeenCalled();
    expect(accounts.prepare).not.toHaveBeenCalled();
    expect(sessionStore.boundClaudeAccount('branch')).toBeNull();
    expect(m.runnerCount).toBe(0);
  });

  it('无绑定但有可用默认账号时沿用该账号', async () => {
    const { m, sessionStore } = make(null);
    await m.fork('src', 'F:\\ws');
    expect(sessionStore.boundClaudeAccount('branch')).toBe('active');
  });

  it('没有进程时按来源会话解析出的账号绑定分支', async () => {
    const { m, sessionStore, bindSpy } = make('work');
    await m.fork('src', 'F:\\ws');
    expect(bindSpy).toHaveBeenCalledWith('branch', { engine: 'claude', accountId: 'work' });
    expect(sessionStore.boundClaudeAccount('branch')).toBe('work');
  });

  it('来源会话有进程时以进程实际使用的账号为准', async () => {
    const { m, sessionStore } = make('work');
    (m as any).runners.set('src', { accountId: 'running-acc' });
    await m.fork('src', 'F:\\ws');
    expect(sessionStore.boundClaudeAccount('branch')).toBe('running-acc');
  });

  it.each([null, { id: 'other', dir: null }])('显式绑定解析为 %j 时拒绝复制，不改绑', async result => {
    const { m, accounts, sessions, sessionStore, bindSpy } = make('work');
    accounts.resolveForFork.mockReturnValue(result);
    await expect(m.fork('src', 'F:\\ws')).rejects.toMatchObject({ status: 409 });
    expect(sessions.fork).not.toHaveBeenCalled();
    expect(bindSpy).not.toHaveBeenCalled();
    expect(sessionStore.boundClaudeAccount('src')).toBe('work');
    expect(sessionStore.boundClaudeAccount('branch')).toBeNull();
  });

  it.each([false, true])('显式绑定失效不借用其他账号复制（有进程：%s）', async running => {
    const { m, accounts, sessions, bindSpy } = make('removed');
    if (running) m['runners'].set('src', { accountId: 'running-acc' } as never);
    const error = new HttpError(409, '会话账号不可用，请重新选择账号');
    accounts.resolve.mockImplementation(() => { throw error; });
    await expect(m.fork('src', 'F:\\ws')).rejects.toBe(error);
    expect(sessions.fork).not.toHaveBeenCalled();
    expect(bindSpy).not.toHaveBeenCalled();
  });

  it('专用查询抛出的其他错误原样传出，不重选账号', async () => {
    const { m, accounts, sessions, bindSpy } = make(null);
    const error = new Error('storage failed');
    accounts.resolveForFork.mockImplementation(() => { throw error; });
    await expect(m.fork('src', 'F:\\ws')).rejects.toBe(error);
    expect(accounts.resolve).not.toHaveBeenCalled();
    expect(sessions.fork).not.toHaveBeenCalled();
    expect(bindSpy).not.toHaveBeenCalled();
  });

  it.each(['resolveForFork', 'boundAccount'] as const)('缺少 %s 不视为可离线复制', async method => {
    const { m, accounts, sessions, bindSpy } = make(null, null);
    const adapter: SessionAccounts = accounts;
    delete adapter[method];
    await expect(m.fork('src', 'F:\\ws')).rejects.toMatchObject({ status: 409 });
    expect(accounts.resolve).toHaveBeenCalledWith('src');
    expect(sessions.fork).not.toHaveBeenCalled();
    expect(bindSpy).not.toHaveBeenCalled();
  });

  it('旧适配器仍按严格解析继承有效绑定', async () => {
    const { m, accounts, sessionStore } = make('work');
    const adapter: SessionAccounts = accounts;
    delete adapter.resolveForFork;
    await m.fork('src', 'F:\\ws');
    expect(accounts.resolve).toHaveBeenCalledWith('src');
    expect(sessionStore.boundClaudeAccount('branch')).toBe('work');
  });

  it('已有进程却无实际账号时不走离线复制', async () => {
    const { m, accounts, sessions, bindSpy } = make(null, null);
    m['runners'].set('src', { accountId: null } as never);
    await expect(m.fork('src', 'F:\\ws')).rejects.toMatchObject({ status: 409 });
    expect(accounts.resolveForFork).not.toHaveBeenCalled();
    expect(sessions.fork).not.toHaveBeenCalled();
    expect(bindSpy).not.toHaveBeenCalled();
  });
});
