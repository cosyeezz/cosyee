// 分支沿用来源会话的账号：并行模式下新会话没有绑定就会落到当前账号，
// 换了账号（组织）后消息段的提示词缓存全部失效，分支首轮要把整段历史重写一遍。
import { describe, expect, it, vi } from 'vitest';
import { Manager } from './claude/manager.js';

function make(boundSrc: string) {
  const bound: Record<string, string> = { src: boundSrc };
  const accounts = {
    resolve: (id: string) => ({ id: bound[id] ?? 'active', dir: null }),
    bind: vi.fn((id: string, acc: string) => { bound[id] = acc; }),
    prepare: () => {},
  };
  const sessions = { fork: vi.fn(async () => ({ sessionId: 'branch' })) };
  const m = new Manager({ sessions, accounts } as never);
  return { m, accounts, bound };
}

describe('Manager.fork 账号继承', () => {
  it('没有进程时按来源会话解析出的账号绑定分支', async () => {
    const { m, accounts, bound } = make('work');
    await m.fork('src', 'F:\\ws');
    expect(accounts.bind).toHaveBeenCalledWith('branch', 'work');
    expect(bound.branch).toBe('work');
  });

  it('来源会话有进程时以进程实际使用的账号为准', async () => {
    const { m, bound } = make('work');
    (m as any).runners.set('src', { accountId: 'running-acc' });
    await m.fork('src', 'F:\\ws');
    expect(bound.branch).toBe('running-acc');
  });
});
