import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { createLoginStates } from './loginState.js';
import type { BrowserCookie } from './manager.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (f: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): void }; close(): void };
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const EPOCH = 11_644_473_600;
/** Unix 秒 → Chrome 时间戳（1601 起、微秒） */
const chrome = (unixSec: number): number => (unixSec + EPOCH) * 1_000_000;

interface Row { host: string; name: string; exp: number; value?: string; enc?: Buffer }

function setup(rows: Row[] | null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-state-'));
  dirs.push(dir);
  const profile = path.join(dir, 'profile');
  if (rows) {
    fs.mkdirSync(path.join(profile, 'Default', 'Network'), { recursive: true });
    const db = new DatabaseSync(path.join(profile, 'Default', 'Network', 'Cookies'));
    db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, expires_utc INTEGER)');
    const ins = db.prepare('INSERT INTO cookies VALUES (?,?,?,?,?)');
    for (const r of rows) ins.run(r.host, r.name, r.value ?? '', r.enc ?? Buffer.alloc(0), r.exp);
    db.close();
  }
  return { dir, profile, cacheFile: path.join(dir, 'login-cache.json') };
}

const ck = (domain: string, name: string): BrowserCookie => ({
  name, value: 'v', domain, path: '/', expires: -1, httpOnly: true, secure: true,
});

const future = Math.floor(Date.now() / 1000) + 86_400;
const past = Math.floor(Date.now() / 1000) - 86_400;
const enc = Buffer.from('v10xxxxxxxx');

describe('createLoginStates', () => {
  it('浏览器在运行：走 CDP，且免登录站点恒为 null', async () => {
    const { profile, cacheFile } = setup(null);
    const fn = createLoginStates({
      profileDir: () => profile,
      session: () => ({ status: () => ({ running: true }), cookies: async () => [ck('.bilibili.com', 'SESSDATA'), ck('.x.com', 'auth_token')] }),
      cacheFile,
      now: () => 1000,
    });
    const r = await fn('default');
    expect(r.source).toBe('cdp');
    expect(r.checkedAt).toBe(1000);
    expect(r.states.bilibili).toBe(true);
    expect(r.states.x).toBe(true);
    expect(r.states.douyin).toBe(false);
    expect(r.states['wechat-mp']).toBeNull();
  });

  it('浏览器未运行：读 Cookie 文件，不调用 cookies()，只看站点域、过期与值长度', async () => {
    const { profile, cacheFile } = setup([
      { host: '.bilibili.com', name: 'SESSDATA', exp: chrome(future), enc },
      { host: '.douyin.com', name: 'sessionid', exp: chrome(past), enc },
      { host: '.xiaohongshu.com', name: 'id_token', exp: chrome(future) },
      { host: 'linux.do', name: '_t', exp: 0, value: 'abc' },
      { host: '.evil-x.com', name: 'auth_token', exp: chrome(future), enc },
      { host: '.youtube.com', name: 'SAPISID', exp: chrome(future), enc },
    ]);
    let called = 0;
    const fn = createLoginStates({
      profileDir: () => profile,
      session: () => ({ status: () => ({ running: false }), cookies: async () => { called++; return []; } }),
      cacheFile,
      now: () => 2000,
    });
    const r = await fn('default');
    expect(called).toBe(0);
    expect(r.source).toBe('file');
    expect(r.checkedAt).toBe(2000);
    expect(r.states.bilibili).toBe(true); // 前导点域 + 未过期
    expect(r.states.douyin).toBe(false); // 已过期
    expect(r.states.xiaohongshu).toBe(false); // 值为空
    expect(r.states.linuxdo).toBe(true); // 会话 Cookie（0）视为有效
    expect(r.states.x).toBe(false); // 域名不匹配
    expect(r.states.youtube).toBe(true);
    expect(r.states['wechat-mp']).toBeNull();
    expect(fs.existsSync(cacheFile)).toBe(true);
  });

  it('Chrome 时间戳换算：刚过期与刚好未过期', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { profile, cacheFile } = setup([
      { host: '.bilibili.com', name: 'SESSDATA', exp: chrome(now + 60), enc },
      { host: '.douyin.com', name: 'sessionid', exp: chrome(now - 60), enc },
    ]);
    const fn = createLoginStates({ profileDir: () => profile, session: () => ({ status: () => ({ running: false }), cookies: async () => [] }), cacheFile });
    const r = await fn('default');
    expect(r.states.bilibili).toBe(true);
    expect(r.states.douyin).toBe(false);
  });

  it('CDP 与文件都失败：返回上次结果（含重启后从磁盘读），没有记录则 none', async () => {
    const { profile, cacheFile } = setup(null);
    let running = true;
    const mk = () => createLoginStates({
      profileDir: () => profile,
      session: () => ({
        status: () => ({ running }),
        cookies: async () => { if (!running) throw new Error('no'); return [ck('.bilibili.com', 'SESSDATA')]; },
      }),
      cacheFile,
      now: () => 3000,
    });
    const first = mk();
    expect((await first('default')).source).toBe('cdp');
    running = false;
    const cached = await first('default');
    expect(cached).toMatchObject({ source: 'cache', checkedAt: 3000 });
    expect(cached.states.bilibili).toBe(true);

    // 模拟服务重启：新实例读磁盘缓存
    const second = await mk()('default');
    expect(second).toMatchObject({ source: 'cache', checkedAt: 3000 });
    expect(second.states.bilibili).toBe(true);

    // 另一个身份没有任何记录
    const none = await mk()('other');
    expect(none.source).toBe('none');
    expect(none.checkedAt).toBeNull();
    expect(Object.values(none.states).every((v) => v === null)).toBe(true);
  });

  it('运行中但 CDP 失败时退到文件', async () => {
    const { profile, cacheFile } = setup([{ host: '.bilibili.com', name: 'SESSDATA', exp: chrome(future), enc }]);
    const fn = createLoginStates({
      profileDir: () => profile,
      session: () => ({ status: () => ({ running: true }), cookies: async () => { throw new Error('cdp down'); } }),
      cacheFile,
    });
    const r = await fn('default');
    expect(r.source).toBe('file');
    expect(r.states.bilibili).toBe(true);
  });
});
