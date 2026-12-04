// 网关凭据：读 CLI 凭据文件、距过期 5 分钟内加锁刷新并原子写回。临时目录 + 注入 refresh，不发网络请求。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CODEBUDDY_CRED_FILE, credFileIn } from '../accounts/codebuddy-env.js';
import { REFRESH_AHEAD_MS, ensureFresh, lockDirFor, readGatewayCredential, withDirLock, type RefreshFn } from './credentials.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-cred-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeCred(over: { auth?: Record<string, unknown>; account?: Record<string, unknown>; extra?: Record<string, unknown> } = {}) {
  const file = credFileIn(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      account: { uid: 'u-1', nickname: 'N', ...over.account },
      auth: { accessToken: 'access-old', refreshToken: 'refresh-old', expiresAt: NOW + 60 * MIN, domain: 'www.codebuddy.cn', ...over.auth },
      keepMe: { nested: true },
      ...over.extra,
    }),
  );
  return file;
}
const readJson = () => JSON.parse(fs.readFileSync(credFileIn(dir), 'utf8'));
const ac = () => new AbortController().signal;

describe('readGatewayCredential', () => {
  it('读出 token、uid、域名与过期时间', () => {
    writeCred();
    expect(readGatewayCredential(dir, NOW)).toEqual({
      kind: 'ok',
      access: 'access-old',
      refresh: 'refresh-old',
      expiresAt: NOW + 60 * MIN,
      uid: 'u-1',
      domain: 'www.codebuddy.cn',
    });
  });
  it('没有文件 / 坏 JSON / 缺 token 或 uid 都是 unavailable', () => {
    expect(readGatewayCredential(dir, NOW)).toEqual({ kind: 'unavailable' });
    const file = writeCred();
    fs.writeFileSync(file, '{not json');
    expect(readGatewayCredential(dir, NOW)).toEqual({ kind: 'unavailable' });
    writeCred({ account: { uid: '' } });
    expect(readGatewayCredential(dir, NOW).kind).toBe('unavailable');
    writeCred({ auth: { accessToken: '' } });
    expect(readGatewayCredential(dir, NOW).kind).toBe('unavailable');
  });
  it('.logged-out 标记存在视为不可用', () => {
    const file = writeCred();
    fs.writeFileSync(path.join(path.dirname(file), `${CODEBUDDY_CRED_FILE}.logged-out`), '');
    expect(readGatewayCredential(dir, NOW)).toEqual({ kind: 'unavailable' });
  });
  it('refreshExpiresAt 已过返回 expired；access 过期但 refresh 有效仍是 ok', () => {
    writeCred({ auth: { refreshExpiresAt: NOW - 1 } });
    expect(readGatewayCredential(dir, NOW)).toEqual({ kind: 'expired' });
    writeCred({ auth: { expiresAt: NOW - 1, refreshExpiresAt: NOW + 10 * MIN } });
    expect(readGatewayCredential(dir, NOW).kind).toBe('ok');
    writeCred({ auth: { expiresAt: NOW - 1, refreshToken: '' } });
    expect(readGatewayCredential(dir, NOW)).toEqual({ kind: 'expired' });
  });
  it('非国内版域名返回 unsupported-domain', () => {
    writeCred({ auth: { domain: 'www.codebuddy.ai' } });
    expect(readGatewayCredential(dir, NOW)).toEqual({ kind: 'unsupported-domain' });
    writeCred({ auth: { domain: 'Copilot.Tencent.com' } });
    expect(readGatewayCredential(dir, NOW).kind).toBe('ok');
  });
  it('软链接凭据文件被拒绝', () => {
    const real = path.join(dir, 'real.json');
    fs.writeFileSync(real, JSON.stringify({ account: { uid: 'u' }, auth: { accessToken: 'a' } }));
    const file = credFileIn(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.symlinkSync(real, file);
    } catch {
      return; // 没有创建软链接的权限（Windows 非管理员）：跳过
    }
    expect(readGatewayCredential(dir, NOW)).toEqual({ kind: 'unavailable' });
  });
});

describe('ensureFresh', () => {
  const refreshed = (over: Partial<Awaited<ReturnType<RefreshFn>>> = {}): RefreshFn =>
    vi.fn(async () => ({ accessToken: 'access-new', refreshToken: 'refresh-new', expiresAt: NOW + 120 * MIN, ...over }));

  it('距过期超过 5 分钟不刷新', async () => {
    writeCred({ auth: { expiresAt: NOW + REFRESH_AHEAD_MS + MIN } });
    const refresh = refreshed();
    const c = await ensureFresh(dir, ac(), { refresh, now: () => NOW });
    expect(c).toMatchObject({ kind: 'ok', access: 'access-old' });
    expect(refresh).not.toHaveBeenCalled();
    expect(fs.existsSync(lockDirFor(dir))).toBe(false);
  });

  it('没有过期时间的凭据不刷新', async () => {
    writeCred({ auth: { expiresAt: undefined } });
    const refresh = refreshed();
    expect((await ensureFresh(dir, ac(), { refresh, now: () => NOW })).kind).toBe('ok');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('不足 5 分钟时调用 refresh 并原子写回：保留其它字段，换掉 token，写入 lastRefreshTime', async () => {
    writeCred({ auth: { expiresAt: NOW + 2 * MIN, tokenType: 'Bearer', customAuthField: 'keep' } });
    const refresh = refreshed({ refreshExpiresAt: NOW + 999 * MIN });
    const before = Date.now();
    const c = await ensureFresh(dir, ac(), { refresh, now: () => NOW });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith('access-old', 'refresh-old', expect.any(AbortSignal));
    expect(c).toMatchObject({ kind: 'ok', access: 'access-new', refresh: 'refresh-new', expiresAt: NOW + 120 * MIN, uid: 'u-1' });
    const j = readJson();
    expect(j.auth).toMatchObject({
      accessToken: 'access-new',
      refreshToken: 'refresh-new',
      expiresAt: NOW + 120 * MIN,
      refreshExpiresAt: NOW + 999 * MIN,
      tokenType: 'Bearer',
      customAuthField: 'keep',
      domain: 'www.codebuddy.cn',
    });
    expect(j.auth.lastRefreshTime).toBeGreaterThanOrEqual(before);
    expect(j.account).toEqual({ uid: 'u-1', nickname: 'N' });
    expect(j.keepMe).toEqual({ nested: true });
    // 没有遗留的 tmp 文件和锁目录
    expect(fs.readdirSync(path.dirname(credFileIn(dir)))).toEqual([CODEBUDDY_CRED_FILE]);
    // 再读一次拿到新 token
    expect(readGatewayCredential(dir, NOW)).toMatchObject({ kind: 'ok', access: 'access-new' });
  });

  it('access 已过期但 refresh 有效时照样刷新', async () => {
    writeCred({ auth: { expiresAt: NOW - MIN } });
    const refresh = refreshed();
    expect(await ensureFresh(dir, ac(), { refresh, now: () => NOW })).toMatchObject({ kind: 'ok', access: 'access-new' });
  });

  it('快过期但没有 refresh token：未过期继续用旧的，已过期返回 expired', async () => {
    const refresh = refreshed();
    writeCred({ auth: { expiresAt: NOW + 2 * MIN, refreshToken: '' } });
    expect(await ensureFresh(dir, ac(), { refresh, now: () => NOW })).toMatchObject({ kind: 'ok', access: 'access-old' });
    writeCred({ auth: { expiresAt: NOW - 1, refreshToken: '' } });
    expect(await ensureFresh(dir, ac(), { refresh, now: () => NOW })).toEqual({ kind: 'expired' });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refresh 失败时错误向上抛，凭据文件不变，锁已释放', async () => {
    const file = writeCred({ auth: { expiresAt: NOW + MIN } });
    const raw = fs.readFileSync(file, 'utf8');
    const refresh: RefreshFn = vi.fn(async () => {
      throw new Error('refresh denied');
    });
    await expect(ensureFresh(dir, ac(), { refresh, now: () => NOW })).rejects.toThrow('refresh denied');
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    expect(fs.existsSync(lockDirFor(dir))).toBe(false);
  });

  it('锁内重读发现别人已经刷新过就不再调用 refresh', async () => {
    writeCred({ auth: { expiresAt: NOW + MIN } });
    const lock = lockDirFor(dir);
    fs.mkdirSync(lock); // 假装 CLI 正持有锁
    const refresh = refreshed();
    const p = ensureFresh(dir, ac(), { refresh, now: () => NOW, lock: { waitMs: 5000 } });
    setTimeout(() => {
      writeCred({ auth: { accessToken: 'access-by-cli', refreshToken: 'refresh-by-cli', expiresAt: NOW + 90 * MIN } });
      fs.rmdirSync(lock);
    }, 50);
    const c = await p;
    expect(c).toMatchObject({ kind: 'ok', access: 'access-by-cli', refresh: 'refresh-by-cli' });
    expect(refresh).not.toHaveBeenCalled();
    expect(readJson().auth.accessToken).toBe('access-by-cli');
  });

  it('遗留锁（mtime 很旧）被清掉后正常刷新', async () => {
    writeCred({ auth: { expiresAt: NOW + MIN } });
    const lock = lockDirFor(dir);
    fs.mkdirSync(lock);
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(lock, old, old);
    const refresh = refreshed();
    const c = await ensureFresh(dir, ac(), { refresh, now: () => NOW, lock: { staleMs: 10_000, waitMs: 2000 } });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(c).toMatchObject({ kind: 'ok', access: 'access-new' });
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('锁被别人长时间占着（没过期）：等到 waitMs 后报错，不调用 refresh', async () => {
    writeCred({ auth: { expiresAt: NOW + MIN } });
    const lock = lockDirFor(dir);
    fs.mkdirSync(lock);
    const refresh = refreshed();
    await expect(ensureFresh(dir, ac(), { refresh, now: () => NOW, lock: { staleMs: 60_000, waitMs: 250 } })).rejects.toThrow(/正被其它程序刷新/);
    expect(refresh).not.toHaveBeenCalled();
    expect(fs.existsSync(lock)).toBe(true); // 别人的锁不动
  });

  it('不可用 / 已登出的账号直接返回，不碰锁', async () => {
    const refresh = refreshed();
    expect(await ensureFresh(dir, ac(), { refresh, now: () => NOW })).toEqual({ kind: 'unavailable' });
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('withDirLock', () => {
  it('持有期间锁目录存在，结束后删除；返回 fn 的结果', async () => {
    const lock = path.join(dir, 'x.lock');
    const r = await withDirLock(lock, async () => fs.existsSync(lock), ac());
    expect(r).toBe(true);
    expect(fs.existsSync(lock)).toBe(false);
  });
  it('fn 抛错也释放锁', async () => {
    const lock = path.join(dir, 'y.lock');
    await expect(
      withDirLock(
        lock,
        async () => {
          throw new Error('x');
        },
        ac(),
      ),
    ).rejects.toThrow('x');
    expect(fs.existsSync(lock)).toBe(false);
  });
  it('已中止的 signal 直接抛出，不加锁', async () => {
    const c = new AbortController();
    c.abort();
    const lock = path.join(dir, 'z.lock');
    await expect(withDirLock(lock, async () => 1, c.signal)).rejects.toThrow();
    expect(fs.existsSync(lock)).toBe(false);
  });
});

describe('lockDirFor', () => {
  it('与 CLI 兼容：凭据文件同目录下的 .<文件名>.workbuddy.lock', () => {
    const file = credFileIn(dir);
    expect(lockDirFor(dir)).toBe(path.join(path.dirname(file), `.${CODEBUDDY_CRED_FILE}.workbuddy.lock`));
  });
});
