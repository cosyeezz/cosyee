import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { Ctx7Login, parseDeviceLogin } from './ctx7Login.js';

const BOX = [
  '\x1b[36m╭──────────────╮\x1b[39m',
  '│   Your one-time code:',
  '│       ABCD-1234',
  '│   Open this link to approve:',
  '│   https://context7.com/oauth/device?user_code=ABCD-1234',
  '│   Or visit https://context7.com/oauth/device and enter the code above.',
].join('\n');

function fakeChild() {
  const c = new EventEmitter() as unknown as ChildProcess & EventEmitter;
  Object.assign(c, { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn() });
  return c;
}

describe('parseDeviceLogin', () => {
  it('从带颜色和边框的输出里取地址与验证码', () => {
    expect(parseDeviceLogin(BOX)).toEqual({ url: 'https://context7.com/oauth/device?user_code=ABCD-1234', code: 'ABCD-1234' });
  });
  it('只有裸地址时用验证码拼出完整地址；什么都没有返回 null', () => {
    expect(parseDeviceLogin('Your one-time code:\n  WXYZ-9876\nvisit https://context7.com/oauth/device and enter')).toEqual({
      url: 'https://context7.com/oauth/device?user_code=WXYZ-9876',
      code: 'WXYZ-9876',
    });
    expect(parseDeviceLogin('Preparing login...')).toBeNull();
  });
});

describe('Ctx7Login', () => {
  it('带 --no-browser 启动，抓到地址后用内置浏览器打开，退出码 0 算成功', async () => {
    const child = fakeChild();
    const spawn = vi.fn(() => child);
    const openUrl = vi.fn(async () => ({}));
    const login = new Ctx7Login({ spawn, openUrl });
    expect(login.start().state).toBe('starting');
    expect(spawn).toHaveBeenCalledWith(['login', '--no-browser'], expect.objectContaining({ NO_COLOR: '1', CTX7_TELEMETRY_DISABLED: '1' }));
    (child.stdout as PassThrough).write(BOX);
    await new Promise((r) => setImmediate(r));
    expect(login.status()).toMatchObject({ state: 'waiting', code: 'ABCD-1234' });
    expect(openUrl).toHaveBeenCalledWith('https://context7.com/oauth/device?user_code=ABCD-1234');
    expect(login.start().state).toBe('waiting');
    expect(spawn).toHaveBeenCalledTimes(1);
    (child.stderr as PassThrough).write('You can now use authenticated Context7 features.\n');
    await new Promise((r) => setImmediate(r));
    child.emit('close', 0);
    expect(login.status().state).toBe('done');
  });

  it('非零退出算失败；取消会结束子进程', async () => {
    const child = fakeChild();
    const login = new Ctx7Login({ spawn: () => child, openUrl: async () => ({}) });
    login.start();
    (child.stderr as PassThrough).write('Error: expired_token\n');
    await new Promise((r) => setImmediate(r));
    child.emit('close', 1);
    expect(login.status()).toMatchObject({ state: 'failed', error: 'Error: expired_token' });

    const c2 = fakeChild();
    const l2 = new Ctx7Login({ spawn: () => c2, openUrl: async () => ({}) });
    l2.start();
    expect(l2.cancel()).toMatchObject({ state: 'failed', error: '已取消' });
    expect(c2.kill).toHaveBeenCalled();
  });
});
