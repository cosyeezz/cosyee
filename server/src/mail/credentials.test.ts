import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { TwoFaService } from '../twofa/index.js';
import { MemoryVaultKeystore } from '../vault/keystore.js';
import { VaultService } from '../vault/service.js';
import { FakeVaultGitHub } from '../vault/testHelpers.js';
import { isParamKeySensitive } from '../vault/types.js';
import { HttpError, StateStore, Workspaces } from '../workspaces.js';
import { TestStores } from '../../test-setup/state-stores.js';
import {
  MailService,
  MailStore,
  MAIL_PRESETS,
  VaultMailStore,
  VAULT_TYPE_MAIL,
  type ImapClientLike,
  type MailAccountStore,
} from './index.js';

const stores = new TestStores();
const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(prefix = 'cosyee-mail-cred-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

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

async function makeVault(dir: string): Promise<VaultService> {
  const gh = new FakeVaultGitHub();
  const vault = new VaultService({
    dir: () => path.join(dir, 'vault'),
    keystore: new MemoryVaultKeystore(),
    fetch: gh.fetch,
    getToken: async () => 'fake-token',
    autoDiscover: false,
    debounceMs: 60_000,
    intervalMs: 60 * 60 * 1000,
    snapshotIntervalMs: 60 * 60 * 1000,
  });
  cleanups.push(() => vault.dispose());
  await vault.setupBegin();
  await vault.setupConfirm(true);
  return vault;
}

function makeFakeImapFactory(onConnect?: () => void) {
  return (): ImapClientLike => ({
    usable: true,
    mailbox: false,
    async connect() {
      onConnect?.();
    },
    async logout() {},
    close() {},
    async getMailboxLock() {
      return { release() {} };
    },
    async status() {
      return { messages: 0, unseen: 0, uidValidity: 1n };
    },
    async *fetch() {},
    async fetchOne() {
      return null;
    },
    async search() {
      return [];
    },
    async messageFlagsAdd() {
      return true;
    },
    async messageFlagsRemove() {
      return true;
    },
  });
}

describe('邮箱凭据保管：预设与 vault 类型定义', () => {
  it('浏览器身份创建和更新去空白，缺省保留，空串解绑', async () => {
    const vault = await makeVault(makeTmpDir());
    const store = new VaultMailStore(vault);
    const { id } = await store.create({
      email: 'me@outlook.com', host: 'outlook.office365.com', port: 993, secure: true,
      password: 'imap-test', profile: ' work ',
    });
    expect(store.get(id)?.profile).toBe('work');
    await store.update(id, { profile: ' home ' });
    await store.update(id, { label: '邮箱' });
    expect(vault.getItem(id)?.params['mail.profile']).toBe('home');
    expect(store.get(id)?.profile).toBe('home');
    await store.update(id, { profile: '' });
    expect(store.get(id)?.profile).toBeUndefined();
  });

  it('MAIL_PRESETS 包含常见服务商的默认 webLoginUrl', () => {
    const byId = new Map(MAIL_PRESETS.map((p) => [p.id, p]));
    expect(byId.get('icloud')).toMatchObject({
      host: 'imap.mail.me.com', port: 993, secure: true,
      domains: ['icloud.com', 'me.com', 'mac.com'],
      webLoginUrl: 'https://www.icloud.com/mail/',
    });
    expect(byId.get('gmail')?.webLoginUrl).toBe('https://mail.google.com/');
    expect(byId.get('outlook')?.webLoginUrl).toBe('https://outlook.live.com/mail/');
    expect(byId.get('qq')?.webLoginUrl).toBe('https://mail.qq.com/');
    expect(byId.get('163')?.webLoginUrl).toBe('https://mail.163.com/');
  });

  it('vault 内置 mail 类型将 webPassword 与 recoveryCodes 标为敏感，拒绝明文写入 p', async () => {
    expect(isParamKeySensitive('mail.webPassword')).toBe(true);
    expect(isParamKeySensitive('mail.recoveryCodes')).toBe(true);
    expect(isParamKeySensitive('mail.webUsername')).toBe(false);
    expect(isParamKeySensitive('mail.webLoginUrl')).toBe(false);
    expect(isParamKeySensitive('mail.otpItemId')).toBe(false);
    expect(isParamKeySensitive('mail.auxEmails')).toBe(false);
    expect(isParamKeySensitive('mail.recoveryEmail')).toBe(false);
    expect(isParamKeySensitive('mail.keepLogin')).toBe(false);

    const vault = await makeVault(makeTmpDir());
    expect(() =>
      vault.putItem('m1', {
        f: { title: 'x' },
        t: { mail: 1 },
        p: { 'mail.webPassword': 'plain-secret' },
      }),
    ).toThrow(/secrets/);
    expect(() =>
      vault.putItem('m2', {
        f: { title: 'x' },
        t: { mail: 1 },
        p: { 'mail.recoveryCodes': 'plain-codes' },
      }),
    ).toThrow(/secrets/);
  });
});

describe.each<'local' | 'vault'>(['local', 'vault'])('邮箱凭据存储 (%s)', (kind) => {
  async function createStore(): Promise<{ store: MailAccountStore; vault?: VaultService; dir: string }> {
    const dir = makeTmpDir();
    if (kind === 'local') {
      return { store: new MailStore(path.join(dir, 'mail')), dir };
    }
    const vault = await makeVault(dir);
    return { store: new VaultMailStore(vault), vault, dir };
  }

  it('网页登录用户名可更新和清除，刷新令牌与修改授权状态时保留', async () => {
    const { store } = await createStore();
    const { id } = await store.create({
      email: 'me@outlook.com', host: 'outlook.office365.com', port: 993, secure: true,
      password: 'imap-test', webUsername: '  alias  ',
    });
    expect(store.get(id)?.webUsername).toBe('alias');
    await store.update(id, { webUsername: 'other' });
    await store.setRefreshToken(id, 'test-refresh');
    expect(store.get(id)?.webUsername).toBe('other');
    await store.setNeedsReauth(id, true);
    expect(store.get(id)?.webUsername).toBe('other');
    for (const value of ['', null]) {
      await store.update(id, { webUsername: 'alias' });
      await store.update(id, { webUsername: value });
      expect(store.get(id)).not.toBeNull();
      expect(store.get(id)?.webUsername).toBeUndefined();
    }
  });

  it('新字段写入 / 空串不改 / null 清除，对外视图绝不泄露明文与密文', async () => {
    const { store, vault } = await createStore();
    const created = await store.create({
      label: '工作 Gmail',
      email: 'work@gmail.com',
      host: 'imap.gmail.com',
      port: 993,
      secure: true,
      password: 'imap-app-password',
      webPassword: 'web-login-pass-1',
      recoveryCodes: 'CODE-1111\nCODE-2222',
      webLoginUrl: 'https://mail.google.com/',
      otpItemId: 'otp-item-42',
      auxEmails: ['alias1@gmail.com', '  ', 'alias2@gmail.com', 'ALIAS1@gmail.com'],
      recoveryEmail: 'backup@example.com',
      keepLogin: true,
    });

    expect(created.hasWebPassword).toBe(true);
    expect(created.hasRecoveryCodes).toBe(true);
    expect(created.webLoginUrl).toBe('https://mail.google.com/');
    expect(created.otpItemId).toBe('otp-item-42');
    expect(created.auxEmails).toEqual(['alias1@gmail.com', 'alias2@gmail.com']);
    expect(created.recoveryEmail).toBe('backup@example.com');
    expect(created.keepLogin).toBe(true);

    // 对外序列化绝不含敏感原文与密文键
    const serialized = JSON.stringify([created, store.list(), store.get(created.id)]);
    expect(serialized).not.toContain('imap-app-password');
    expect(serialized).not.toContain('web-login-pass-1');
    expect(serialized).not.toContain('CODE-1111');
    expect(serialized).not.toContain('webSecret');
    expect(serialized).not.toContain('"secret"');

    // vault 条目不能叠加 login / otp 类型
    if (vault) {
      const item = vault.getItem(created.id);
      expect(item?.types).toEqual([VAULT_TYPE_MAIL]);
    }

    // revealField 能取出正确明文
    expect(await store.revealField(created.id, 'webPassword')).toBe('web-login-pass-1');
    expect(await store.revealField(created.id, 'recoveryCodes')).toBe('CODE-1111\nCODE-2222');

    // 空串 / undefined 不修改已有 secret
    const kept = await store.update(created.id, {
      label: '改名不改密码',
      webPassword: '',
      recoveryCodes: '',
    });
    expect(kept.hasWebPassword).toBe(true);
    expect(kept.hasRecoveryCodes).toBe(true);
    expect(await store.revealField(created.id, 'webPassword')).toBe('web-login-pass-1');
    expect(await store.revealField(created.id, 'recoveryCodes')).toBe('CODE-1111\nCODE-2222');

    // 更新为新值
    const rotated = await store.update(created.id, {
      webPassword: 'web-login-pass-2',
      keepLogin: false,
      auxEmails: ['only@gmail.com'],
    });
    expect(rotated.hasWebPassword).toBe(true);
    expect(rotated.keepLogin).toBe(false);
    expect(rotated.auxEmails).toEqual(['only@gmail.com']);
    expect(await store.revealField(created.id, 'webPassword')).toBe('web-login-pass-2');
    expect(await store.revealField(created.id, 'recoveryCodes')).toBe('CODE-1111\nCODE-2222');

    // null 清除 secret，空串/null/空数组清除元数据
    const cleared = await store.update(created.id, {
      webPassword: null,
      recoveryCodes: null,
      webLoginUrl: '',
      otpItemId: null,
      auxEmails: [],
      recoveryEmail: '',
    });
    expect(cleared.hasWebPassword).toBe(false);
    expect(cleared.hasRecoveryCodes).toBe(false);
    expect(cleared.webLoginUrl).toBeUndefined();
    expect(cleared.otpItemId).toBeUndefined();
    expect(cleared.auxEmails).toBeUndefined();
    expect(cleared.recoveryEmail).toBeUndefined();
    expect(await store.revealField(created.id, 'webPassword')).toBeNull();
    expect(await store.revealField(created.id, 'recoveryCodes')).toBeNull();
  });
});

describe('MailService：更新不重测 IMAP 与 vault 迁移', () => {
  it('updateAccount 只改新字段时不重测 IMAP 连接', async () => {
    const dir = makeTmpDir();
    let connectCount = 0;
    const svc = new MailService({
      dataDir: path.join(dir, 'mail'),
      factory: makeFakeImapFactory(() => {
        connectCount++;
      }),
    });
    cleanups.push(() => svc.stop());

    const acc = await svc.createAccount({
      email: 'u@gmail.com',
      host: 'imap.gmail.com',
      port: 993,
      secure: true,
      password: 'imap-pw',
    });
    expect(connectCount).toBe(1);

    await svc.updateAccount(acc.id, { webUsername: 'alias' });
    expect(connectCount).toBe(1);

    const updated = await svc.updateAccount(acc.id, {
      webPassword: 'web-pw',
      recoveryCodes: 'rec-1',
      webLoginUrl: 'https://mail.google.com/',
      otpItemId: 'otp-1',
      auxEmails: ['aux@gmail.com'],
      recoveryEmail: 'rec@example.com',
      keepLogin: true,
    });
    expect(connectCount).toBe(1);
    expect(updated.webUsername).toBe('alias');
    expect(updated.hasWebPassword).toBe(true);
    expect(updated.hasRecoveryCodes).toBe(true);
    expect(updated.keepLogin).toBe(true);
  });

  it('migrateAndSwitchToVault 完整迁移新字段、网页凭据与 OAuth refreshToken', async () => {
    const dir = makeTmpDir();
    const mailDir = path.join(dir, 'mail');

    // 先用本地 MailStore 写入含新字段和 refreshToken 的账号
    const legacy = new MailStore(mailDir);
    const acc1 = await legacy.create(
      {
        label: 'Outlook 主号',
        email: 'me@outlook.com',
        host: 'outlook.office365.com',
        port: 993,
        secure: true,
        authType: 'oauth-ms',
        webUsername: 'alias',
        webPassword: 'outlook-web-password',
        recoveryCodes: 'REC-AAAA\nREC-BBBB',
        webLoginUrl: 'https://outlook.live.com/mail/',
        otpItemId: 'otp-ms-1',
        auxEmails: ['me.aux@outlook.com'],
        recoveryEmail: 'backup@gmail.com',
        keepLogin: true,
      },
      { refreshToken: 'ms-refresh-token-xyz' },
    );

    const vault = await makeVault(dir);
    const svc = new MailService({
      dataDir: mailDir,
      vault,
      factory: makeFakeImapFactory(),
    });
    cleanups.push(() => svc.stop());
    for (let i = 0; i < 50 && !vault.getMeta('migrated_mail'); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const migrated = svc.getAccount(acc1.id);
    expect(migrated).not.toBeNull();
    expect(migrated?.authType).toBe('oauth-ms');
    expect(migrated?.hasWebPassword).toBe(true);
    expect(migrated?.hasRecoveryCodes).toBe(true);
    expect(migrated?.webUsername).toBe('alias');
    expect(migrated?.webLoginUrl).toBe('https://outlook.live.com/mail/');
    expect(migrated?.otpItemId).toBe('otp-ms-1');
    expect(migrated?.auxEmails).toEqual(['me.aux@outlook.com']);
    expect(migrated?.recoveryEmail).toBe('backup@gmail.com');
    expect(migrated?.keepLogin).toBe(true);

    expect(await svc.revealAccountField(acc1.id, 'webPassword')).toBe('outlook-web-password');
    expect(await svc.revealAccountField(acc1.id, 'recoveryCodes')).toBe('REC-AAAA\nREC-BBBB');

    // refreshToken 也迁进了 vault
    expect(vault.revealParam(acc1.id, 'mail.refreshToken')).toBe('ms-refresh-token-xyz');
    // 类型不叠加 login / otp
    expect(vault.getItem(acc1.id)?.types).toEqual([VAULT_TYPE_MAIL]);
  });
});

describe('HTTP 路由：reveal / fill / 2fa code 鉴权与 agent accounts 脱敏', () => {
  async function startTestServer(factory = makeFakeImapFactory()) {
    const dir = makeTmpDir('cosyee-mail-http-');
    const mail = new MailService({
      dataDir: path.join(dir, 'mail'),
      factory,
    });
    cleanups.push(() => mail.stop());

    const twoFa = new TwoFaService({
      dir: () => path.join(dir, 'twofa'),
    });
    cleanups.push(() => twoFa.dispose());

    const entry = twoFa.createEntry({
      issuer: 'Google',
      account: 'work@gmail.com',
      secret: 'JBSWY3DPEHPK3PXP',
    });

    const acc = await mail.createAccount({
      label: 'Gmail',
      email: 'work@gmail.com',
      host: 'imap.gmail.com',
      port: 993,
      secure: true,
      password: 'imap-secret-password',
      webPassword: 'web-secret-password',
      recoveryCodes: 'RC-1111-2222',
      webLoginUrl: 'https://mail.google.com/',
      otpItemId: entry.id,
      auxEmails: ['alias@gmail.com'],
      recoveryEmail: 'rec@example.com',
      keepLogin: true,
    });

    const insertMock = vi.fn(async (_text: string, _profile?: string) => ({ host: 'accounts.google.com' }));
    const fakeBrowser = {
      insertTextAtFocus: insertMock,
    } as unknown as HttpDeps['browser'];

    const sessionToken = 'session-tok-mail-cred';
    const agentToken = 'agent-tok-mail-cred';
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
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
      authToken: sessionToken,
      agentToken,
      mail,
      twoFa,
      browser: fakeBrowser,
    } as HttpDeps);

    const srv = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    port = (srv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));

    const call = async (
      method: string,
      urlPath: string,
      opts: { body?: unknown; headers?: Record<string, string>; auth?: 'session' | 'agent' | 'both' } = {},
    ) => {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      const auth = opts.auth ?? 'session';
      if (auth === 'session' || auth === 'both') {
        headers['x-cosyee-token'] = sessionToken;
      }
      if (auth === 'agent' || auth === 'both') {
        headers['x-cosyee-agent-token'] = agentToken;
      }
      if (opts.body !== undefined) {
        headers['content-type'] = 'application/json';
      }
      const r = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const text = await r.text();
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
      return { status: r.status, json, text };
    };

    return { call, acc, entry, insertMock, mail, twoFa };
  }

  it('仅 IMAP 正文命中的本地验证码在全部和验证码列表都有标记，重复命中只计一次', async () => {
    const fetchOne = vi.fn(async () => null);
    const queries: Record<string, unknown>[] = [];
    const { mail, acc } = await startTestServer(() => ({
      ...makeFakeImapFactory()(),
      mailbox: { exists: 1, uidValidity: 1n },
      async search() { return [1, 1]; },
      async *fetch(_range, query) {
        queries.push(query);
        yield { uid: 1 };
        yield { uid: 1 };
      },
      fetchOne,
    }));
    const cache = mail.cache!;
    const id = `${acc.id}:1:1`;
    cache.upsertMessages([{
      id, accountId: acc.id, uid: 1, uidValidity: '1', subject: '本地主题', from: null,
      date: 1, seen: false, flagged: false, size: 1, hasAttachments: false,
    }]);
    cache.saveLocalCodes(id, [{ value: 'test' }]);
    const local = cache.listMessages({ accountIds: [acc.id], category: 'code', limit: 1 }).items[0]!;
    for (const category of ['code', 'all'] as const) {
      for (const q of ['仅正文命中', '本地主题']) {
        const result = await mail.listMessages({ category, q });
        expect(result.errors).toEqual([]);
        expect(result.items.map(m => m.id)).toEqual([id]);
        expect(result.items[0]?.ai).toEqual(local.ai);
        expect(result.counts).toMatchObject({ all: 1, code: 1 });
      }
    }
    expect(cache.getMessage(id)?.ai).toBeUndefined();
    expect(fetchOne).not.toHaveBeenCalled();
    expect(queries).toHaveLength(4);
    for (const query of queries) {
      expect(query).toEqual({ uid: true, envelope: true, flags: true, internalDate: true, size: true, bodyStructure: true });
    }
  });

  it('关键词仅命中 IMAP 正文时，验证码筛选与缓存一致并排除垃圾和推广', async () => {
    const categories = [null, 'notification', 'code', 'spam', 'promo', 'bill'] as const;
    const uids = categories.map((_, i) => i + 1);
    const { mail, acc } = await startTestServer(() => ({
      ...makeFakeImapFactory()(),
      mailbox: { exists: uids.length + 1, uidValidity: 1n },
      async search() { return [...uids, 99]; },
      async *fetch() {
        for (const uid of [...uids, 99]) yield { uid };
      },
    }));
    const cache = mail.cache!;
    const rows = uids.map(uid => ({
      id: `${acc.id}:1:${uid}`, accountId: acc.id, uid, uidValidity: '1',
      subject: '本地主题', from: null, date: uid, seen: false, flagged: false, size: 1, hasAttachments: false,
    }));
    cache.upsertMessages(rows);
    rows.forEach(({ id }, i) => {
      const category = categories[i];
      const codes = category === 'code' || category === 'bill' ? [] : [{ value: 'test' }];
      if (!category) cache.saveLocalCodes(id, codes);
      else cache.updateAiResult(id, {
        category, codes, summary: '', importance: 1, facts: [], notify: false, aiAt: Date.now(),
      });
    });
    const local = cache.listMessages({ accountIds: [acc.id], category: 'code', q: '本地主题', limit: 20, offset: 0 });
    const merged = await mail.listMessages({ category: 'code', q: '仅正文命中' });
    expect(merged.errors).toEqual([]);
    expect(local.items.map(m => m.id)).toEqual(rows.slice(0, 3).reverse().map(m => m.id));
    expect(merged.items.map(m => m.id)).toEqual(local.items.map(m => m.id));
    expect(merged.items.map(m => m.ai)).toEqual(local.items.map(m => m.ai));
    expect(merged.counts).toEqual({ all: 3, code: 3, important: 0, bill: 0, subscription: 0, filtered: 0 });
    const page = await mail.listMessages({ category: 'code', q: '仅正文命中', limit: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.counts?.code).toBe(3);
    const overlap = await mail.listMessages({ category: 'bill', q: '本地主题' });
    expect(overlap.items.map(m => m.id)).toEqual([rows[5]!.id]);
    // 未缓存的 UID 99 只补入全部列表，不参与任何分类计数。
    expect(overlap.counts).toEqual({ all: 4, code: 3, important: 0, bill: 1, subscription: 0, filtered: 2 });
  });

  it('手动收信返回各账号结果，旧请求保留即时应答', async () => {
    const { call, mail, acc } = await startTestServer();
    const sync = vi.spyOn(mail.sync!, 'syncNow');
    const results = [{ accountId: acc.id, added: 0, error: '连接失败' }];
    let finish!: () => void;
    sync.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(results); }));
    const legacy = await call('POST', '/api/mail/sync', { body: { accountId: acc.id } });
    expect(legacy.json).toEqual({ ok: true });
    expect(sync).toHaveBeenCalledWith(acc.id);
    finish();
    sync.mockResolvedValueOnce(results);
    const single = await call('POST', '/api/mail/sync', { body: { account: acc.id, wait: true } });
    expect(single.json).toEqual({ ok: true, results });
    expect(sync).toHaveBeenLastCalledWith(acc.id);
    const all = [...results, { accountId: 'b', added: 2 }];
    sync.mockResolvedValueOnce(all);
    const aggregate = await call('POST', '/api/mail/sync', { body: { wait: true } });
    expect(aggregate.json).toEqual({ ok: true, results: all });
    expect(sync).toHaveBeenLastCalledWith(undefined);
  });

  it('reveal / fill / 2fa code 对带 x-cosyee-agent-token 或非同源返回 403', async () => {
    const { call, acc, entry } = await startTestServer();
    const cases: Array<{ method: string; url: string; body?: unknown }> = [
      { method: 'POST', url: `/api/mail/accounts/${acc.id}/reveal`, body: { field: 'webPassword' } },
      { method: 'POST', url: `/api/mail/accounts/${acc.id}/fill`, body: { field: 'webPassword' } },
      { method: 'GET', url: `/api/2fa/entries/${entry.id}/code` },
    ];

    for (const c of cases) {
      // agent token 被拒（401 或 403；不在 AGENT_ROUTE_PREFIXES 里，且同时带 session + agent token 时 assertVaultSessionOnly 明确 403）
      const rAgentOnly = await call(c.method, c.url, {
        body: c.body,
        auth: 'agent',
        headers: { 'sec-fetch-site': 'same-origin' },
      });
      expect([401, 403]).toContain(rAgentOnly.status);

      const rBoth = await call(c.method, c.url, {
        body: c.body,
        auth: 'both',
        headers: { 'sec-fetch-site': 'same-origin' },
      });
      expect(rBoth.status).toBe(403);

      // 缺少 Sec-Fetch-Site
      const rNoSite = await call(c.method, c.url, { body: c.body, auth: 'session' });
      expect(rNoSite.status).toBe(403);

      // 非同源 Sec-Fetch-Site: cross-site
      const rCross = await call(c.method, c.url, {
        body: c.body,
        auth: 'session',
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      expect(rCross.status).toBe(403);
    }
  });

  it('reveal 正常返回明文、白名单外 400、无值 404', async () => {
    const { call, acc, mail } = await startTestServer();
    const sameOrigin = { 'sec-fetch-site': 'same-origin' };

    const r1 = await call('POST', `/api/mail/accounts/${acc.id}/reveal`, {
      body: { field: 'webPassword' },
      headers: sameOrigin,
    });
    expect(r1.status).toBe(200);
    expect(r1.json).toEqual({ value: 'web-secret-password' });

    const r2 = await call('POST', `/api/mail/accounts/${acc.id}/reveal`, {
      body: { field: 'recoveryCodes' },
      headers: sameOrigin,
    });
    expect(r2.status).toBe(200);
    expect(r2.json).toEqual({ value: 'RC-1111-2222' });

    // 白名单外（如 IMAP password）返回 400
    const rBad = await call('POST', `/api/mail/accounts/${acc.id}/reveal`, {
      body: { field: 'password' },
      headers: sameOrigin,
    });
    expect(rBad.status).toBe(400);

    // 清除后返回 404
    await mail.updateAccount(acc.id, { webPassword: null });
    const rMissing = await call('POST', `/api/mail/accounts/${acc.id}/reveal`, {
      body: { field: 'webPassword' },
      headers: sameOrigin,
    });
    expect(rMissing.status).toBe(404);
  });

  it('fill 支持填入 webPassword 与 otp，并透传 409', async () => {
    const { call, acc, insertMock } = await startTestServer();
    const sameOrigin = { 'sec-fetch-site': 'same-origin' };

    const rPw = await call('POST', `/api/mail/accounts/${acc.id}/fill`, {
      body: { field: 'webPassword' },
      headers: sameOrigin,
    });
    expect(rPw.status).toBe(200);
    expect(rPw.json).toEqual({ ok: true, host: 'accounts.google.com' });
    expect(insertMock).toHaveBeenLastCalledWith('web-secret-password', undefined);

    const rOtp = await call('POST', `/api/mail/accounts/${acc.id}/fill`, {
      body: { field: 'otp', profile: 'default' },
      headers: sameOrigin,
    });
    expect(rOtp.status).toBe(200);
    expect(rOtp.json).toEqual({ ok: true, host: 'accounts.google.com' });
    const otpArg = insertMock.mock.calls.at(-1)?.[0];
    expect(otpArg).toMatch(/^\d{6}$/);

    // 浏览器未运行时透传 409
    insertMock.mockRejectedValueOnce(new HttpError(409, '先打开内置浏览器并点中输入框'));
    const r409 = await call('POST', `/api/mail/accounts/${acc.id}/fill`, {
      body: { field: 'webPassword' },
      headers: sameOrigin,
    });
    expect(r409.status).toBe(409);

    // 白名单外返回 400
    const rBad = await call('POST', `/api/mail/accounts/${acc.id}/fill`, {
      body: { field: 'recoveryCodes' },
      headers: sameOrigin,
    });
    expect(rBad.status).toBe(400);
  });

  it('GET /api/2fa/entries/:id/code 返回当前动态码且不增加使用次数', async () => {
    const { call, entry, twoFa } = await startTestServer();
    const r = await call('GET', `/api/2fa/entries/${entry.id}/code`, {
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    expect(r.status).toBe(200);
    const data = r.json as { code: string; remaining: number; period: number };
    expect(data.code).toMatch(/^\d{6}$/);
    expect(data.period).toBe(30);
    expect(data.remaining).toBeGreaterThan(0);
    expect(data.remaining).toBeLessThanOrEqual(30);
    expect(twoFa.getData().usage[entry.id]).toBeUndefined();
  });

  it('GET /api/mail/agent/accounts 不含任何敏感字段或密文', async () => {
    const { call } = await startTestServer();
    const r = await call('GET', '/api/mail/agent/accounts', { auth: 'agent' });
    expect(r.status).toBe(200);
    expect(r.text).not.toContain('imap-secret-password');
    expect(r.text).not.toContain('web-secret-password');
    expect(r.text).not.toContain('RC-1111-2222');
    expect(r.text).not.toContain('webSecret');
    expect(r.text).not.toContain('"secret":');
    expect(r.text).not.toContain('"password":');
    expect(r.text).not.toContain('"webPassword":');
    expect(r.text).not.toContain('"recoveryCodes":');
    expect(r.text).not.toContain('"refreshToken":');
  });
});
