import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_VAULT_SETTINGS, type MailNotice } from '@cosyee/shared';
import { generateTotp } from '../twofa/totp.js';
import { MailService } from '../mail/service.js';
import { createHandler, type HttpDeps } from '../http.js';
import { sanitizeVaultSettings, StateStore, Workspaces } from '../workspaces.js';
import { TestStores } from '../../test-setup/state-stores.js';
import { MemoryVaultKeystore } from './keystore.js';
import { mergeItem } from './merge.js';
import { VaultService } from './service.js';
import { FakeVaultGitHub } from './testHelpers.js';

const stores = new TestStores();
const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-vault-routes-'));
  tmpDirs.push(d);
  return d;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      // ignore
    }
  }
  await stores.close();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function startServer(noToken = false) {
  const dir = makeTmpDir();
  const gh = new FakeVaultGitHub();
  const keystore = new MemoryVaultKeystore();
  const store = stores.track(new StateStore(path.join(dir, 'state.json')));
  const onLockChange = vi.fn();
  let now = Date.now();
  const vault = new VaultService({
    now: () => new Date(now),
    onLockChange,
    getSettings: () => store.getVaultSettings(),
    setSettings: patch => store.setVaultSettings(patch),
    dir: () => path.join(dir, 'vault'),
    keystore,
    fetch: gh.fetch,
    getToken: async () => 'fake-token',
    autoDiscover: false,
    debounceMs: 60_000,
    intervalMs: 60 * 60 * 1000,
    snapshotIntervalMs: 60 * 60 * 1000,
  });
  cleanups.push(() => vault.dispose());

  const { recoveryCode } = await vault.setupBegin();
  await vault.setupConfirm(true);

  const sessionToken = 'session-tok-vault-test';
  const agentToken = 'agent-tok-vault-test';
  let port = 0;

  const handler = createHandler({
    port: () => port,
    version: '0.0.0',
    webDist: null,
    workspaces: new Workspaces(store),
    store,
    sessions: {} as HttpDeps['sessions'],
    manager: { runningCount: () => 0 } as unknown as HttpDeps['manager'],
    account: { get: async () => null },
    usage: { get: async () => null },
    previews: {} as HttpDeps['previews'],
    pins: {} as HttpDeps['pins'],
    trash: {} as HttpDeps['trash'],
    pricing: { table: () => ({ source: 'builtin', updatedAt: '', fetchedAt: 0, models: [] }) },
    authToken: noToken ? undefined : sessionToken,
    agentToken,
    browser: { allTabs: () => [] } as unknown as HttpDeps['browser'],
    keepLogin: { listView: async () => [] } as unknown as HttpDeps['keepLogin'],
    mail: { listAccounts: () => [], listMessages: async () => [] } as unknown as HttpDeps['mail'],
    twoFa: { agentList: () => [] } as unknown as HttpDeps['twoFa'],
    vault,
  } as HttpDeps);

  const srv = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  port = (srv.address() as AddressInfo).port;
  cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));

  const call = async (
    method: string,
    urlPath: string,
    opts: { body?: unknown; headers?: Record<string, string>; useAgent?: boolean; noAuth?: boolean } = {},
  ) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (!opts.noAuth) {
      if (opts.useAgent) {
        headers['x-cosyee-agent-token'] = agentToken;
      } else {
        headers['x-cosyee-token'] = sessionToken;
      }
    }
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const r = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await r.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { raw: text };
    }
    return { status: r.status, json, raw: text };
  };

  return { base: `http://127.0.0.1:${port}`, call, vault, store, onLockChange, now, sessionToken, agentToken, recoveryCode, advance(ms: number) { now += ms; } };
}

describe('vault/routes (真实 HTTP 鉴权与接口)', () => {
  it('复制计数校验增量和身份，本机与远端都不产生编辑版本', async () => {
    const { call, vault, agentToken } = await startServer();
    vault.putItem('memo', { f: { title: '测试' }, t: { note: true } });
    const db = vault['db']!;
    const before = db.getItem('memo')!;
    const path = '/api/vault/items/memo/use';
    for (const delta of [0, -1, 51, 1.5, '1', null]) {
      expect((await call('POST', path, { body: { delta } })).status).toBe(400);
    }
    expect((await call('POST', path, { body: {}, headers: { 'x-cosyee-agent-token': agentToken } })).status).toBe(403);
    for (const body of [{}, { delta: 50 }]) {
      expect((await call('POST', path, { body })).status).toBe(200);
    }
    const stable = { rev: before.rev, updatedHlc: before.updatedHlc };
    expect(db.getItem('memo')).toMatchObject({ ...stable, uses: 51, ui: { lastUsedAt: expect.any(Number) } });
    const remote = db.exportItemsByIds(['memo'])[0]!;
    remote.c!.uses!.other = 3;
    remote.u!.lastUsedAt = [123, '2000000000000-0000-other'];
    db.applyRemoteItems([remote]);
    expect(db.getItem('memo')).toMatchObject({ ...stable, uses: 54, ui: { lastUsedAt: 123 } });
    expect(db.getHistory('memo')).toHaveLength(0);
    remote.f.title = ['新标题', '2000000000001-0000-other'];
    remote.c!.uses!.other = 4;
    db.applyRemoteItems([remote]);
    expect(db.getItem('memo')!.rev).toBe(before.rev + 1);
    expect(db.getHistory('memo').map(h => h.fields)).toEqual([['title']]);
    vault.putItem('memo', { u: { pinnedAt: Date.now() } });
    expect(db.getHistory('memo')[0]?.fields).toEqual(['ui:pinnedAt']);
  });

  it('PATCH 校验固定片段，删除墓碑合并到其他设备后仍生效', async () => {
    const { call, vault } = await startServer();
    vault.putItem('memo', { f: { title: '测试' }, t: { note: true } });
    const patch = (value: unknown) => call('PATCH', '/api/vault/items/memo', {
      body: { u: { 'pins.a': value } },
    });
    const pin = { label: '命令', text: 'ssh seoul', at: 1 };
    for (const bad of [false, { ...pin, at: '1' }, { ...pin, label: 'a'.repeat(81) }, { ...pin, text: 'a'.repeat(8193) }]) {
      expect((await patch(bad)).raw).toContain('固定片段格式无效');
    }
    expect((await patch(pin)).json).toMatchObject({ item: { ui: { 'pins.a': pin } } });
    const wire = () => vault['db']!.exportItemsByIds(['memo'])[0]!;
    const before = wire();
    expect((await patch(null)).json).toMatchObject({ item: { ui: { 'pins.a': null } } });
    const after = wire();
    for (const merged of [mergeItem(before, after), mergeItem(after, before)]) {
      expect(merged.u?.['pins.a']?.[0]).toBeNull();
    }
  });


  it('照片走二进制流，限制会话、类型、原图大小，替换与删除立即清理', async () => {
    const { base, vault, sessionToken, call } = await startServer();
    vault.putItem('memo', { t: { note: 1 } });
    const route = '/api/vault/items/memo/attachments';
    const headers = { 'x-cosyee-token': sessionToken, 'sec-fetch-site': 'same-origin' };
    const upload = (body: Buffer, mime = 'image/png') => fetch(base + route, {
      method: 'POST', headers: { ...headers, 'content-type': mime }, body: new Uint8Array(body),
    });
    expect((await call('POST', route, { useAgent: true })).status).toBe(403);
    expect((await upload(Buffer.alloc(1), 'image/svg+xml')).status).toBe(415);
    expect((await upload(Buffer.alloc(8388609))).status).toBe(413);
    const bytes = Buffer.from([137, 0, 255, 1]);
    const ref = await (await upload(bytes)).json() as { id: string };
    expect(ref).toEqual({ id: expect.any(String), mime: 'image/png', size: bytes.length });
    expect(vault.getItem('memo')?.ui.photo).toEqual(ref);
    const url = '/api/vault/attachments/' + ref.id;
    expect((await call('GET', url, { useAgent: true })).status).toBe(403);
    await vault.setMaster('one', { current: undefined });
    expect((await upload(bytes)).status).toBe(403);
    expect((await fetch(base + url, { headers })).status).toBe(403);
    const { token } = await vault.unlock('one');
    const res = await fetch(base + url, { headers: { ...headers, 'x-cosyee-vault-unlock': token } });
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
    const next = vault.addAttachment('memo', 'image/heic', bytes);
    expect(vault.getAttachment(ref.id)).toBeNull();
    vault.deleteItem('memo');
    expect(vault.getAttachment(next.id)).toBeNull();
  });

  it('未配置会话令牌时，同源头不能绕过主密码，过期或锁定后拒绝读写', async () => {
    const { call, vault, advance } = await startServer(true);
    vault.putItem('n', { t: { login: true } }, { secrets: { 'login.password': 'saved' } });
    const headers = { 'sec-fetch-site': 'same-origin' };
    const post = (path: string, body = {}, token = '') => call('POST', '/api/vault/' + path, {
      noAuth: true, body, headers: { ...headers, 'x-cosyee-vault-unlock': token },
    });
    const reveal = (token?: string) => post('items/n/reveal', { key: 'login.password' }, token);
    expect((await reveal()).json.value).toBe('saved');
    expect((await post('master/set', { password: 'one' })).status).toBe(200);
    expect(await reveal()).toMatchObject({ status: 403, json: { code: 'vault_locked' } });
    expect((await post('items', { secrets: { 'login.password': 'blocked' } })).status).toBe(403);
    expect((await post('master/set', { password: 'two' })).status).toBe(403);
    const { token, expiresAt } = (await post('unlock', { password: 'one' })).json;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await reveal(String(token))).toMatchObject({ status: 200, json: { value: 'saved' } });
    const status = await call('GET', '/api/vault/unlock/status', {
      noAuth: true, headers: { ...headers, 'x-cosyee-vault-unlock': String(token) },
    });
    expect(status.json).toEqual({ masterSet: true, unlocked: true, expiresAt, autoLock: DEFAULT_VAULT_SETTINGS.autoLock });
    advance(900_000);
    expect((await reveal(String(token))).status).toBe(403);
    const next = (await post('unlock', { password: 'one' })).json.token;
    await post('lock');
    expect((await reveal(String(next))).status).toBe(403);
  });

  it('仅在验证主密码成功后保存有效的自动锁定时长', async () => {
    const { call, vault, store, now } = await startServer();
    const autoLock = { value: 2, unit: 'hour' };
    for (const invalid of [undefined, null, { ...autoLock, value: 25 }, { ...autoLock, value: 0 },
      { ...autoLock, value: 1.5 }, { value: 1441, unit: 'minute' }, { value: 1, unit: 'day' }]) {
      expect(sanitizeVaultSettings({ autoLock: invalid }).autoLock).toEqual({ value: 15, unit: 'minute' });
    }
    await vault.setMaster('one', { current: null });
    const unlock = (password: string) => call('POST', '/api/vault/unlock', {
      headers: { 'sec-fetch-site': 'same-origin' }, body: { password, autoLock },
    });
    expect((await unlock('wrong')).status).toBe(403);
    expect(store.getVaultSettings().autoLock).toEqual(DEFAULT_VAULT_SETTINGS.autoLock);
    expect((await unlock('one')).json.expiresAt).toBe(now + 7_200_000);
    await call('POST', '/api/vault/settings', { body: { autoLock: DEFAULT_VAULT_SETTINGS.autoLock } });
    expect(store.getVaultSettings().autoLock).toEqual(autoLock);
    expect((await vault.unlock('one')).expiresAt).toBe(now + 7_200_000);
  });

  it('跨窗口交接码限同源、单次、30 秒，共享截止时间与锁定状态', async () => {
    const { call, vault, advance, onLockChange } = await startServer();
    await vault.setMaster('one', { current: null });
    const { token, expiresAt } = await vault.unlock('one');
    const headers = { 'sec-fetch-site': 'same-origin' };
    const issue = () => call('POST', '/api/vault/unlock/handoff', {
      headers: { ...headers, 'x-cosyee-vault-unlock': token },
    });
    const redeem = (code: unknown) => call('POST', '/api/vault/unlock/redeem', { headers, body: { code } });
    expect((await call('POST', '/api/vault/unlock/handoff', { headers })).status).toBe(403);
    const { code } = (await issue()).json;
    expect((await call('POST', '/api/vault/unlock/redeem', { body: { code } })).status).toBe(403);
    advance(29_999);
    const other = (await redeem(code)).json;
    expect(other.expiresAt).toBe(expiresAt);
    expect(other.token).not.toBe(token);
    expect(vault.unlockStatus(other.token).unlocked).toBe(true);
    expect((await redeem(code)).status).toBe(403);
    const expired = (await issue()).json.code;
    advance(30_000);
    expect((await redeem(expired)).status).toBe(403);
    const pending = (await issue()).json.code;
    vault.lock();
    expect(onLockChange).toHaveBeenLastCalledWith({ t: 'vault.lock', state: 'locked' });
    expect((await redeem(pending)).status).toBe(403);
    for (const t of [token, other.token]) expect(vault.unlockStatus(t).unlocked).toBe(false);
  });

  it('默认 15 分钟到期主动广播，读取不续期', async () => {
    const { vault, advance, onLockChange, now } = await startServer();
    await vault.setMaster('one', { current: null });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { token, expiresAt } = await vault.unlock('one');
      expect(expiresAt).toBe(now + 900_000);
      advance(899_999);
      vi.advanceTimersByTime(899_999);
      expect(vault.unlockStatus(token).unlocked).toBe(true);
      expect(onLockChange).toHaveBeenLastCalledWith({ t: 'vault.lock', state: 'unlocked', expiresAt });
      advance(1);
      vi.advanceTimersByTime(1);
      expect(onLockChange).toHaveBeenLastCalledWith({ t: 'vault.lock', state: 'locked' });
      expect(vault.unlockStatus(token).unlocked).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('未建库时免解锁，已有库未打开时不能当作未设置主密码', () => {
    const dir = makeTmpDir();
    const vault = new VaultService({ dir: () => dir, keystore: new MemoryVaultKeystore(), autoDiscover: false });
    cleanups.push(() => vault.dispose());
    expect(vault.isLocked()).toBe(false);
    fs.writeFileSync(path.join(dir, 'vault.db'), '');
    expect(vault.isLocked()).toBe(true);
    expect(vault.unlockStatus(null)).toMatchObject({ unavailable: true, unlocked: false });
  });

  it('锁定保护界面与通知，保留代理访问，数据库不可用时拒绝读取', async () => {
    const { call, vault } = await startServer();
    const views = ['/api/mail/accounts', '/api/mail/messages', '/api/browser/keep-login', '/api/browser/profile-tabs', '/api/vault/items'];
    expect((await call('GET', '/api/browser/profile-tabs')).json).toEqual({ profiles: [] });
    expect((await call('GET', '/api/browser/profile-tabs', { useAgent: true })).status).toBe(403);
    const notice = { from: 'private', title: 'secret', code: '123456' } as MailNotice;
    const notify = () => MailService.notifyEvent(notice, vault.isLocked());
    for (const path of views) expect((await call('GET', path)).status).toBe(200);
    await vault.setMaster('one', { current: null });
    expect(notify()).toEqual({ t: 'mail.notify', count: 1 });
    for (const path of views) expect((await call('GET', path)).status).toBe(403);
    for (const path of ['/api/mail/agent/accounts', '/api/2fa/agent/list']) {
      expect((await call('GET', path, { useAgent: true })).status).toBe(200);
      expect((await call('GET', path)).status).toBe(403);
    }
    const { token } = await vault.unlock('one');
    expect(notify()).toEqual({ t: 'mail.notify', notice });
    const headers = { 'x-cosyee-vault-unlock': token };
    for (const path of views) expect((await call('GET', path, { headers })).status).toBe(200);
    vault['db']!.close();
    expect((await call('GET', views[0]!, { headers })).status).toBe(403);
    expect(notify()).toEqual({ t: 'mail.notify', count: 1 });
  });

  it('错误五次后限流一分钟，恢复码重置撤销令牌', async () => {
    const { vault, recoveryCode, advance } = await startServer();
    await vault.setMaster('one', { current: undefined });
    for (let i = 0; i < 5; i++) await expect(vault.unlock('wrong')).rejects.toMatchObject({ status: 403 });
    await expect(vault.unlock('one')).rejects.toMatchObject({ status: 429 });
    advance(60_000);
    const { token } = await vault.unlock('one');
    await expect(vault.setMaster('two', { recoveryCode: 'invalid' })).rejects.toMatchObject({ status: 403 });
    await vault.setMaster('two', { recoveryCode });
    expect(vault.unlockStatus(token).unlocked).toBe(false);
    await expect(vault.unlock('two')).resolves.toHaveProperty('token');
  }, 15000);

  it('设置保存并重新加载后保留路由，清空路由恢复自动选择', async () => {
    const file = path.join(makeTmpDir(), 'settings.json');
    const store = stores.track(new StateStore(file));
    const route = { backend: 'claude', group: 'claude', model: null, effort: null } as const;
    const settings = store.setVaultSettings({ ai: { organize: { route } } });
    settings.ai.organize.route = null;
    const imageRoute = { backend: 'pi', group: 'pi', model: null, effort: null } as const;
    store.setVaultSettings({ ai: { organize: { enabled: false } } });
    store.setVaultSettings({ ai: { organize: { imageRoute } } });
    await store.idle();
    const loaded = stores.track(new StateStore(file));
    expect(loaded.getVaultSettings().ai.organize).toEqual({ enabled: false, route, imageRoute });
    expect(loaded.setVaultSettings({ ai: { organize: { imageRoute: route } } }).ai.organize.imageRoute).toBeNull();
    expect(loaded.setVaultSettings({ ai: { organize: { route: null } } }).ai.organize.route).toBeNull();
    await loaded.idle();
  });

  it('设置按功能局部更新', async () => {
    const { call } = await startServer();
    const ai = { organize: { enabled: false, route: null, imageRoute: null }, search: { enabled: true, route: null } };
    const res = await call('POST', '/api/vault/settings', { body: { ai: { organize: { enabled: false } } } });
    expect(res.json).toEqual({ ...DEFAULT_VAULT_SETTINGS, ai });
    expect((await call('GET', '/api/vault/settings')).json).toEqual({ ...DEFAULT_VAULT_SETTINGS, ai });
  });

  it('reveal 与写入 🔒 敏感值拒绝 agent 令牌及非 same-origin 请求，仅 session + same-origin 放行', async () => {
    const { call, sessionToken, agentToken } = await startServer();

    // 1. 写入 🔒 值不带 Sec-Fetch-Site → 403
    const noOrigin = await call('POST', '/api/vault/items', {
      body: {
        id: 'sec-1',
        f: { title: 'GitHub' },
        t: { login: true, otp: true },
        p: { 'login.username': 'alice' },
        secrets: { 'login.password': 'P@ss123', 'otp.secret': 'JBSWY3DPEHPK3PXP' },
      },
    });
    expect(noOrigin.status).toBe(403);

    // 2. 写入 🔒 值带 cross-site → 403
    const crossSite = await call('POST', '/api/vault/items', {
      headers: { 'sec-fetch-site': 'cross-site' },
      body: {
        id: 'sec-1',
        f: { title: 'GitHub' },
        t: { login: true },
        secrets: { 'login.password': 'P@ss123' },
      },
    });
    expect(crossSite.status).toBe(403);

    // 3. 写入 🔒 值带 session + same-origin → 200
    const created = await call('POST', '/api/vault/items', {
      headers: { 'sec-fetch-site': 'same-origin' },
      body: {
        id: 'sec-1',
        f: { title: 'GitHub' },
        t: { login: true, otp: true },
        p: { 'login.username': 'alice' },
        secrets: { 'login.password': 'P@ss123', 'otp.secret': 'JBSWY3DPEHPK3PXP' },
      },
    });
    expect(created.status).toBe(201);
    expect(created.raw).not.toContain('P@ss123');
    expect(created.raw).not.toContain('JBSWY3DPEHPK3PXP');
    expect(created.raw).not.toContain('vf1:');

    // 4. 列表与详情接口绝不返回 🔒 明文，仅返回 { has: true }
    const listRes = await call('GET', '/api/vault/items?q=2FA');
    expect(listRes.status).toBe(200);
    expect(listRes.raw).not.toContain('P@ss123');
    expect(listRes.raw).not.toContain('JBSWY3DPEHPK3PXP');
    const items = listRes.json.items as Array<{ id: string; params: Record<string, unknown> }>;
    expect(items.map((i) => i.id)).toEqual(['sec-1']);
    expect(items[0]?.params['otp.secret']).toEqual({ has: true });

    // 5. reveal 带单独 agent token → 被 HTTP 闸门拒绝（/api/vault 不在 AGENT_ROUTE_PREFIXES，401 或 403）
    const revAgentOnly = await call('POST', '/api/vault/items/sec-1/reveal', {
      useAgent: true,
      headers: { 'sec-fetch-site': 'same-origin' },
      body: { key: 'otp.secret' },
    });
    expect([401, 403]).toContain(revAgentOnly.status);

    // 6. reveal 同时带 session token 与合法 agent token → authKind 被标为 'agent'，必须 403
    const revBoth = await call('POST', '/api/vault/items/sec-1/reveal', {
      headers: {
        'x-cosyee-token': sessionToken,
        'x-cosyee-agent-token': agentToken,
        'sec-fetch-site': 'same-origin',
      },
      body: { key: 'otp.secret' },
    });
    expect(revBoth.status).toBe(403);

    // 7. reveal 带 session token 但无 Sec-Fetch-Site → 403
    const revNoFetchSite = await call('POST', '/api/vault/items/sec-1/reveal', {
      body: { key: 'otp.secret' },
    });
    expect(revNoFetchSite.status).toBe(403);

    // 8. reveal 带 session token + Sec-Fetch-Site: same-origin → 200 返回明文
    const revOk = await call('POST', '/api/vault/items/sec-1/reveal', {
      headers: { 'sec-fetch-site': 'same-origin' },
      body: { key: 'otp.secret' },
    });
    expect(revOk.status).toBe(200);
    expect(revOk.json.value).toBe('JBSWY3DPEHPK3PXP');
  });

  it('items 乐观锁 409、types 增改、tags 增删、trash 恢复、history 与 /api/collab/info vault:2', async () => {
    const { call } = await startServer();

    // /api/collab/info 返回 vault: 2
    const info = await call('GET', '/api/collab/info');
    expect(info.status).toBe(200);
    expect(info.json.vault).toBe(2);

    // types 列表与自定义类型增改
    const typesRes = await call('GET', '/api/vault/types');
    expect(typesRes.status).toBe(200);
    expect((typesRes.json.types as Array<{ key: string }>).length).toBe(6);

    const newType = await call('POST', '/api/vault/types', {
      body: {
        key: 'license',
        label: '软件许可',
        params: [{ key: 'product', label: '产品', kind: 'text' }],
      },
    });
    expect(newType.status).toBe(201);

    const patchType = await call('PATCH', '/api/vault/types/license', {
      body: { addParams: [{ key: 'serial', label: '序列号', kind: 'secret' }] },
    });
    expect(patchType.status).toBe(200);

    // tags 增删
    const putTag = await call('PUT', `/api/vault/tags/${encodeURIComponent('工作')}`, {
      body: { kind: 'group', label: '工作', sort: 1 },
    });
    expect(putTag.status).toBe(200);
    const listTags = await call('GET', '/api/vault/tags');
    expect((listTags.json.tags as Array<{ name: string }>).map((t) => t.name)).toContain('工作');

    // 创建条目并测试乐观锁 409
    const createItem = await call('POST', '/api/vault/items', {
      body: { id: 'it-1', f: { title: 'V1' }, t: { note: true } },
    });
    expect(createItem.status).toBe(201);

    const conflictPatch = await call('PATCH', '/api/vault/items/it-1', {
      body: { f: { title: 'V2' }, rev: 99 },
    });
    expect(conflictPatch.status).toBe(409);

    const okPatch = await call('PATCH', '/api/vault/items/it-1', {
      body: { f: { title: 'V2' }, rev: 1 },
    });
    expect(okPatch.status).toBe(200);

    // history
    const histRes = await call('GET', '/api/vault/history/it-1');
    expect(histRes.status).toBe(200);
    expect((histRes.json.items as unknown[]).length).toBeGreaterThanOrEqual(1);

    // 删除 → 回收站 → 恢复
    const delConflict = await call('DELETE', '/api/vault/items/it-1?rev=1');
    expect(delConflict.status).toBe(409);

    const delOk = await call('DELETE', '/api/vault/items/it-1?rev=2');
    expect(delOk.status).toBe(200);

    const trashRes = await call('GET', '/api/vault/trash');
    expect((trashRes.json.items as Array<{ id: string }>).map((x) => x.id)).toEqual(['it-1']);

    const restoreRes = await call('POST', '/api/vault/trash/it-1/restore');
    expect(restoreRes.status).toBe(200);

    const getAgain = await call('GET', '/api/vault/items/it-1');
    expect(getAgain.status).toBe(200);
    expect((getAgain.json.item as { title: string }).title).toBe('V2');

    // 删除 tag
    const delTag = await call('DELETE', `/api/vault/tags/${encodeURIComponent('工作')}`);
    expect(delTag.status).toBe(200);
  });

  it('备忘固定项 OTP 路由：鉴权解锁保护、生成验证码、同步列表、切换清理与无泄漏', async () => {
    const { call, vault, now } = await startServer();
    vault.putItem('memo-otp', {
      f: { title: '跳板机备忘', note: '正文' },
      t: { note: true },
      u: { 'pins.plain': { label: '命令', text: 'ssh jump', at: 1 } },
    });

    const base32 = 'JBSWY3DPEHPK3PXP';
    const uriSecret = 'GEZDGNBVGY3TQOJQ';
    const otpUri = `otpauth://totp/Ops?secret=${uriSecret}&algorithm=SHA256&digits=8&period=60`;
    const sameOrigin = { 'sec-fetch-site': 'same-origin' };

    // 写入含 otp.input 必须带同源界面头，拒绝无同源头或 agent 令牌
    const noOrigin = await call('PATCH', '/api/vault/items/memo-otp/pin-otp', {
      body: { u: { 'pins.o1': { label: '主动态码', text: '', at: 2, otp: { sync: true, input: base32 } } } },
    });
    expect(noOrigin.status).toBe(403);
    const agentPatch = await call('PATCH', '/api/vault/items/memo-otp', {
      useAgent: true,
      headers: sameOrigin,
      body: { u: { 'pins.o1': { label: '主动态码', text: '', at: 2, otp: { sync: true, input: base32 } } } },
    });
    expect(agentPatch.status).toBe(403);

    // 合法写入两个固定项 OTP（o1 sync:true, o2 sync:false）
    const createO1 = await call('PATCH', '/api/vault/items/memo-otp/pin-otp', {
      headers: sameOrigin,
      body: {
        u: {
          'pins.o1': { label: '主动态码', text: '', at: 2, otp: { sync: true, input: base32 } },
          'pins.o2': { label: '仅备忘码', text: '', at: 3, otp: { sync: false, input: otpUri } },
        },
      },
    });
    expect(createO1.status).toBe(200);
    expect(createO1.raw).not.toContain(base32);
    expect(createO1.raw).not.toContain(uriSecret);
    expect(createO1.raw).not.toContain('__pin_otp.');
    expect(createO1.json).toMatchObject({
      item: {
        ui: {
          'pins.plain': { label: '命令', text: 'ssh jump', at: 1 },
          'pins.o1': { label: '主动态码', text: '', at: 2, otp: { sync: true, period: 30 } },
          'pins.o2': { label: '仅备忘码', text: '', at: 3, otp: { sync: false, period: 60 } },
        },
      },
    });
    // reveal 不能解封保留固定项 OTP 键
    const revealReserved = await call('POST', '/api/vault/items/memo-otp/reveal', {
      headers: sameOrigin,
      body: { key: '__pin_otp.o1' },
    });
    expect(revealReserved.status).toBe(200);
    expect(revealReserved.json).toEqual({ id: 'memo-otp', key: '__pin_otp.o1', value: null });

    // 查询验证码与同步列表（不回传种子）
    const code1 = await call('GET', '/api/vault/items/memo-otp/pins/o1/code');
    expect(code1.status).toBe(200);
    expect(code1.json).toEqual({
      code: generateTotp({ secret: base32, algorithm: 'SHA1', digits: 6, period: 30 }, now).code,
      period: 30,
    });
    expect(code1.raw).not.toContain(base32);

    const code2 = await call('GET', '/api/vault/items/memo-otp/pins/o2/code');
    expect(code2.status).toBe(200);
    expect(code2.json).toEqual({
      code: generateTotp({ secret: uriSecret, algorithm: 'SHA256', digits: 8, period: 60 }, now).code,
      period: 60,
    });

    // 普通文本固定项查 code 返回 404
    expect((await call('GET', '/api/vault/items/memo-otp/pins/plain/code')).status).toBe(404);

    // pin-otps 只列有效未删除且 sync:true
    const list1 = await call('GET', '/api/vault/pin-otps');
    expect(list1.status).toBe(200);
    expect(list1.json).toEqual({
      pins: [{ itemId: 'memo-otp', id: 'o1', label: '主动态码', period: 30, title: '跳板机备忘' }],
    });
    expect(list1.raw).not.toContain(base32);

    // agent 令牌访问两接口均被拒绝
    expect((await call('GET', '/api/vault/items/memo-otp/pins/o1/code', { useAgent: true })).status).toBe(403);
    expect((await call('GET', '/api/vault/pin-otps', { useAgent: true })).status).toBe(403);

    // 设主密码后锁定：两新接口均受 vault 解锁保护
    await vault.setMaster('secret-pass', { current: undefined });
    expect(await call('GET', '/api/vault/items/memo-otp/pins/o1/code')).toMatchObject({
      status: 403,
      json: { code: 'vault_locked' },
    });
    expect(await call('GET', '/api/vault/pin-otps')).toMatchObject({
      status: 403,
      json: { code: 'vault_locked' },
    });

    // 解锁后恢复可访问
    const { token } = await vault.unlock('secret-pass');
    const unlocked = { 'x-cosyee-vault-unlock': token };
    expect((await call('GET', '/api/vault/items/memo-otp/pins/o1/code', { headers: unlocked })).status).toBe(200);
    expect((await call('GET', '/api/vault/pin-otps', { headers: unlocked })).status).toBe(200);

    // 省略 input 切换 sync（无需 same-origin 头，只需解锁）
    const toggleSync = await call('PATCH', '/api/vault/items/memo-otp', {
      headers: unlocked,
      body: {
        u: {
          'pins.o1': { label: '主动态码', text: '', at: 2, otp: { sync: false } },
          'pins.o2': { label: '仅备忘码', text: '', at: 3, otp: { sync: true } },
        },
      },
    });
    expect(toggleSync.status).toBe(200);
    expect((await call('GET', '/api/vault/pin-otps', { headers: unlocked })).json).toEqual({
      pins: [{ itemId: 'memo-otp', id: 'o2', label: '仅备忘码', period: 60, title: '跳板机备忘' }],
    });

    // 切回文本与取消固定后立即清理
    const cleanup = await call('PATCH', '/api/vault/items/memo-otp', {
      headers: unlocked,
      body: {
        u: {
          'pins.o1': { label: '改为文本', text: 'abc', at: 2 },
          'pins.o2': null,
        },
      },
    });
    expect(cleanup.status).toBe(200);
    expect((await call('GET', '/api/vault/items/memo-otp/pins/o1/code', { headers: unlocked })).status).toBe(404);
    expect((await call('GET', '/api/vault/items/memo-otp/pins/o2/code', { headers: unlocked })).status).toBe(404);
    expect((await call('GET', '/api/vault/pin-otps', { headers: unlocked })).json).toEqual({ pins: [] });
  });

  it('账号分组多条目路由：敏感写入需同源会话鉴权，支持算码、解锁保护且不泄露明文', async () => {
    const { call, vault, now } = await startServer();
    const sameOrigin = { 'sec-fetch-site': 'same-origin' };
    const base32 = 'JBSWY3DPEHPK3PXP';

    expect(
      (
        await call('POST', '/api/vault/items', {
          headers: sameOrigin,
          body: {
            id: 'acct-route',
            title: 'Cloud',
            types: ['login'],
            params: { 'login.url': 'https://cloud.example.com', 'login.username': 'root', 'login.profile': 'work' },
            secrets: { 'login.password': 'legacy-root-pw' },
            u: { 'pins.old': { label: '说明', text: '保留原文', at: 1 } },
          },
        })
      ).status,
    ).toBe(201);

    // 跨站或代理写入账号敏感值均返回 403
    expect(
      (
        await call('PATCH', '/api/vault/items/acct-route/account-group', {
          body: {
            u: {
              'accounts.r1': { alias: '主号', account: 'root', url: '', profile: 'work', fields: [], order: 0, password: 'p1' },
            },
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('PATCH', '/api/vault/items/acct-route/account-group', {
          useAgent: true,
          headers: sameOrigin,
          body: {
            u: {
              'accounts.r1': { alias: '主号', account: 'root', url: '', profile: 'work', fields: [], order: 0, otp: base32 },
            },
          },
        })
      ).status,
    ).toBe(403);

    // 同源会话写入两行（含继承旧密码与新 OTP）
    const saved = await call('PATCH', '/api/vault/items/acct-route/account-group', {
      headers: sameOrigin,
      body: {
        params: { 'login.url': 'https://cloud.example.com', 'login.username': 'root', 'login.profile': 'work' },
        u: {
          'accounts.primary': {
            alias: '主号',
            account: 'root',
            url: '',
            profile: 'work',
            fields: [{ key: '区域', value: 'ap-east-1' }],
            order: 0,
            inheritLegacyPassword: true,
          },
          'accounts.r2': {
            alias: '测试号',
            account: 'dev',
            url: '',
            profile: 'dev',
            fields: [],
            order: 1,
            password: 'dev-secret-password',
            otp: base32,
          },
        },
      },
    });
    expect(saved.status).toBe(200);
    expect(saved.raw).not.toContain('legacy-root-pw');
    expect(saved.raw).not.toContain('dev-secret-password');
    expect(saved.raw).not.toContain(base32);
    expect(saved.raw).not.toContain('__account_pw.');
    expect(saved.raw).not.toContain('__account_otp.');
    expect(saved.json).toMatchObject({
      item: {
        ui: {
          'pins.old': { label: '说明', text: '保留原文', at: 1 },
          'accounts.primary': { alias: '主号', account: 'root', hasPassword: true, hasOtp: false },
          'accounts.r2': { alias: '测试号', account: 'dev', hasPassword: true, hasOtp: true, otpPeriod: 30 },
        },
      },
    });

    // reveal 拒绝保留账号密文字段
    expect(
      (
        await call('POST', '/api/vault/items/acct-route/reveal', {
          headers: sameOrigin,
          body: { key: '__account_pw.r2' },
        })
      ).json,
    ).toEqual({ id: 'acct-route', key: '__account_pw.r2', value: null });
    expect(
      (
        await call('POST', '/api/vault/items/acct-route/reveal', {
          headers: sameOrigin,
          body: { key: '__account_otp.r2' },
        })
      ).json,
    ).toEqual({ id: 'acct-route', key: '__account_otp.r2', value: null });

    // 专用账号行密码解封接口：仅同源已解锁界面会话可访问
    expect(
      (await call('POST', '/api/vault/items/acct-route/accounts/r2/reveal')).status,
    ).toBe(403);
    expect(
      (await call('POST', '/api/vault/items/acct-route/accounts/r2/reveal', { useAgent: true, headers: sameOrigin })).status,
    ).toBe(403);
    expect(
      (await call('POST', '/api/vault/items/acct-route/accounts/r2/reveal', { headers: sameOrigin })).json,
    ).toEqual({ id: 'acct-route', rowId: 'r2', value: 'dev-secret-password' });
    expect(
      (await call('POST', '/api/vault/items/acct-route/accounts/primary/reveal', { headers: sameOrigin })).json,
    ).toEqual({ id: 'acct-route', rowId: 'primary', value: 'legacy-root-pw' });

    // 获取账号行动态码（不返回种子）
    const codeRes = await call('GET', '/api/vault/items/acct-route/accounts/r2/code');
    expect(codeRes.status).toBe(200);
    expect(codeRes.json).toEqual({
      code: generateTotp({ secret: base32, algorithm: 'SHA1', digits: 6, period: 30 }, now).code,
      period: 30,
    });
    expect(codeRes.raw).not.toContain(base32);
    expect((await call('GET', '/api/vault/items/acct-route/accounts/primary/code')).status).toBe(404);
    expect((await call('GET', '/api/vault/items/acct-route/accounts/r2/code', { useAgent: true })).status).toBe(403);

    // 锁定后拒绝访问，解锁后恢复
    await vault.setMaster('master-123', { current: undefined });
    expect(await call('GET', '/api/vault/items/acct-route/accounts/r2/code')).toMatchObject({
      status: 403,
      json: { code: 'vault_locked' },
    });
    const { token } = await vault.unlock('master-123');
    expect(
      (await call('GET', '/api/vault/items/acct-route/accounts/r2/code', { headers: { 'x-cosyee-vault-unlock': token } })).status,
    ).toBe(200);
  });
});
