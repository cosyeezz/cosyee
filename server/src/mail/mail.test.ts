import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MailService,
  MailStore,
  MAIL_COLOR_PALETTE,
  VaultMailStore,
  VAULT_TYPE_MAIL,
  decodeMessageId,
  decryptString,
  encodeMessageId,
  encryptString,
  formatImapError,
  generateKey,
  hasAttachments,
  inlineCidImages,
  resolveMailProxy,
  type ImapClientLike,
} from './index.js';
import { VaultService } from '../vault/service.js';
import { MemoryVaultKeystore } from '../vault/keystore.js';
import { FakeVaultGitHub } from '../vault/testHelpers.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mail-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface FakeMessage {
  uid: number;
  subject: string;
  from: { name: string; address: string };
  date: Date;
  flags: Set<string>;
  size: number;
  bodyStructure?: Record<string, unknown>;
  source?: Buffer;
}

class FakeImapClient implements ImapClientLike {
  usable = true;
  capabilities = new Map<string, boolean | number>();
  mailbox: { exists: number; uidValidity: bigint } | false = false;
  connectError: Error | null = null;
  statusError: Error | null = null;
  uidValidity: bigint;
  messages: FakeMessage[];
  lastSearchQuery: Record<string, unknown> | null = null;
  fetchCount = 0;
  connectCount = 0;
  logoutCount = 0;
  flagAddCalls: Array<{ range: string | number; flags: string[] }> = [];
  flagRemoveCalls: Array<{ range: string | number; flags: string[] }> = [];

  constructor(opts: {
    uidValidity?: bigint;
    messages?: FakeMessage[];
    capabilities?: string[];
    connectError?: Error | null;
    statusError?: Error | null;
  } = {}) {
    this.uidValidity = opts.uidValidity ?? 1001n;
    this.messages = opts.messages ?? [];
    for (const c of opts.capabilities ?? []) this.capabilities.set(c, true);
    this.connectError = opts.connectError ?? null;
    this.statusError = opts.statusError ?? null;
  }

  async connect(): Promise<void> {
    this.connectCount++;
    if (this.connectError) throw this.connectError;
    this.usable = true;
  }

  async logout(): Promise<void> {
    this.logoutCount++;
    this.usable = false;
  }

  close(): void {
    this.usable = false;
  }

  async getMailboxLock(_path: string): Promise<{ release(): void }> {
    this.mailbox = { exists: this.messages.length, uidValidity: this.uidValidity };
    return { release: () => {} };
  }

  async status(_path: string): Promise<{ messages: number; unseen: number; uidValidity: bigint }> {
    if (this.statusError) throw this.statusError;
    const unseen = this.messages.filter((m) => !m.flags.has('\\Seen')).length;
    return { messages: this.messages.length, unseen, uidValidity: this.uidValidity };
  }

  async *fetch(range: string | number[], _query: Record<string, unknown>, options?: { uid?: boolean }): AsyncIterable<any> {
    this.fetchCount++;
    let selected: FakeMessage[] = [];
    if (Array.isArray(range)) {
      const set = new Set(range);
      selected = this.messages.filter((m) => set.has(m.uid));
    } else if (typeof range === 'string') {
      const [s, e] = range.split(':').map(Number);
      if (options?.uid) {
        selected = this.messages.filter((m) => m.uid >= s! && m.uid <= e!);
      } else {
        selected = this.messages.slice(Math.max(0, s! - 1), e!);
      }
    }
    for (const m of selected) {
      yield {
        uid: m.uid,
        envelope: {
          subject: m.subject,
          from: [m.from],
          date: m.date,
        },
        flags: new Set(m.flags),
        internalDate: m.date,
        size: m.size,
        bodyStructure: m.bodyStructure ?? { type: 'text/plain' },
      };
    }
  }

  async fetchOne(seq: string | number, _query: Record<string, unknown>, options?: { uid?: boolean }): Promise<any> {
    const n = Number(seq);
    const m = options?.uid ? this.messages.find((x) => x.uid === n) : this.messages[n - 1];
    if (!m) return false;
    return {
      uid: m.uid,
      flags: new Set(m.flags),
      internalDate: m.date,
      source:
        m.source ??
        Buffer.from(
          [
            `From: ${m.from.name} <${m.from.address}>`,
            'To: Receiver <me@example.com>',
            `Subject: ${m.subject}`,
            `Date: ${m.date.toUTCString()}`,
            'Content-Type: text/plain; charset=utf-8',
            '',
            `Body of ${m.subject}`,
          ].join('\r\n'),
          'utf8',
        ),
    };
  }

  async search(query: Record<string, unknown>): Promise<number[]> {
    this.lastSearchQuery = query;
    return this.messages.map((m) => m.uid);
  }

  async messageFlagsAdd(range: string | number, flags: string[]): Promise<boolean> {
    this.flagAddCalls.push({ range, flags });
    const m = this.messages.find((x) => x.uid === Number(range));
    if (m) for (const f of flags) m.flags.add(f);
    return true;
  }

  async messageFlagsRemove(range: string | number, flags: string[]): Promise<boolean> {
    this.flagRemoveCalls.push({ range, flags });
    const m = this.messages.find((x) => x.uid === Number(range));
    if (m) for (const f of flags) m.flags.delete(f);
    return true;
  }
}

describe('mail crypto', () => {
  it('AES-256-GCM 加密与解密往返一致', () => {
    const key = generateKey();
    const secret = encryptString('app-pass-1234-中文', key);
    expect(secret.iv).toBeTruthy();
    expect(secret.tag).toBeTruthy();
    expect(secret.data).not.toContain('app-pass');
    expect(decryptString(secret, key)).toBe('app-pass-1234-中文');
  });

  it('空字符串往返与错误密钥/篡改密文报错', () => {
    const key1 = generateKey();
    const key2 = generateKey();
    const emptySec = encryptString('', key1);
    expect(decryptString(emptySec, key1)).toBe('');

    const sec = encryptString('secret-password', key1);
    expect(() => decryptString(sec, key2)).toThrow('解密失败');
    const tampered = { ...sec, tag: Buffer.alloc(16, 1).toString('base64') };
    expect(() => decryptString(tampered, key1)).toThrow('解密失败');
  });
});

describe('mail id & helpers', () => {
  it('消息 id 编解码正确并拒绝非法格式', () => {
    const id = encodeMessageId('acc_1', 9876543210n, 42);
    expect(id).toBe('acc_1:9876543210:42');
    expect(decodeMessageId(id)).toEqual({ accountId: 'acc_1', uidValidity: '9876543210', uid: 42 });

    expect(decodeMessageId('bad')).toBeNull();
    expect(decodeMessageId('a:b:1')).toBeNull();
    expect(decodeMessageId('a:1:0')).toBeNull();
    expect(decodeMessageId(':1:2')).toBeNull();
  });

  it('hasAttachments / inlineCidImages / resolveMailProxy / formatImapError', async () => {
    expect(hasAttachments({ type: 'text/plain' })).toBe(false);
    expect(
      hasAttachments({
        type: 'multipart/mixed',
        childNodes: [
          { type: 'text/plain' },
          { type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'a.pdf' } },
        ],
      }),
    ).toBe(true);

    const html = '<p>Hi <img src="cid:img1@example.com"></p>';
    const inlined = inlineCidImages(html, [
      {
        cid: 'img1@example.com',
        contentType: 'image/png',
        content: Buffer.from('PNGDATA'),
      } as any,
    ]);
    expect(inlined).toContain('data:image/png;base64,UE5HREFUQQ==');

    expect(await resolveMailProxy('none')).toBeUndefined();
    expect(await resolveMailProxy('socks5://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080');
    expect(
      await resolveMailProxy('auto', {
        env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
        readSystemProxy: async () => null,
      }),
    ).toBe('http://127.0.0.1:7890');
    expect(
      await resolveMailProxy('auto', {
        env: {},
        readSystemProxy: async () => 'http://127.0.0.1:8888',
      }),
    ).toBe('http://127.0.0.1:8888');

    const err = Object.assign(new Error('Command failed'), {
      responseText: 'Invalid credentials (Failure)',
    });
    expect(formatImapError(err)).toBe('Command failed — Invalid credentials (Failure)');
  });
});

describe('MailStore', () => {
  it('持久化落盘且对外永不返回密码，更新留空密码保持原密码', async () => {
    const store = new MailStore(tmpDir);
    const a1 = await store.create({
      email: 'alice@gmail.com',
      host: 'imap.gmail.com',
      port: 993,
      secure: true,
      password: 'pw-1',
    });
    const a2 = await store.create({
      email: 'bob@qq.com',
      host: 'imap.qq.com',
      port: 993,
      secure: true,
      password: 'pw-2',
    });

    expect(a1.color).toBe(MAIL_COLOR_PALETTE[0]);
    expect(a2.color).toBe(MAIL_COLOR_PALETTE[1]);
    expect((a1 as any).password).toBeUndefined();
    expect((a1 as any).secret).toBeUndefined();

    // 磁盘上不含明文密码
    const rawJson = fs.readFileSync(path.join(tmpDir, 'accounts.json'), 'utf8');
    expect(rawJson).not.toContain('pw-1');
    expect(rawJson).not.toContain('pw-2');

    // 重新构造 store 读盘验证
    const store2 = new MailStore(tmpDir);
    expect(store2.list()).toHaveLength(2);
    expect(store2.getResolved(a1.id)?.password).toBe('pw-1');

    // 更新 label 且 password 留空不改密码
    await store2.update(a1.id, { label: '主 Gmail', password: '' });
    expect(store2.get(a1.id)?.label).toBe('主 Gmail');
    expect(store2.getResolved(a1.id)?.password).toBe('pw-1');

    // 删除账号
    expect(await store2.remove(a2.id)).toBe(true);
    expect(store2.list()).toHaveLength(1);
  });
});

describe('MailService (假 IMAP 客户端)', () => {
  it('新增账号先测连接，失败带回错误原文且不保存', async () => {
    const failClient = new FakeImapClient({
      connectError: Object.assign(new Error('Authentication failed'), { responseText: 'Bad credentials' }),
    });
    const svc = new MailService({
      dataDir: tmpDir,
      factory: () => failClient,
      resolveProxy: async () => undefined,
    });

    await expect(
      svc.createAccount({
        email: 'a@gmail.com',
        host: 'imap.gmail.com',
        port: 993,
        secure: true,
        password: 'wrong',
      }),
    ).rejects.toThrow('Bad credentials');
    expect(svc.listAccounts()).toHaveLength(0);
    await svc.stop();
  });

  it('聚合排序、分页、错误隔离、缓存与刷新', async () => {
    const clientA = new FakeImapClient({
      uidValidity: 10n,
      messages: [
        { uid: 1, subject: 'Old A', from: { name: 'A', address: 'a@x.com' }, date: new Date('2026-01-01T10:00:00Z'), flags: new Set(), size: 100 },
        { uid: 2, subject: 'New A', from: { name: 'A', address: 'a@x.com' }, date: new Date('2026-01-03T10:00:00Z'), flags: new Set(['\\Seen']), size: 200 },
      ],
    });
    let failB = false;
    const clientB = new FakeImapClient({
      uidValidity: 20n,
      messages: [
        { uid: 5, subject: 'Mid B', from: { name: 'B', address: 'b@x.com' }, date: new Date('2026-01-02T10:00:00Z'), flags: new Set(), size: 150 },
      ],
    });

    let nowMs = 1_000_000;
    const svc = new MailService({
      dataDir: tmpDir,
      now: () => nowMs,
      resolveProxy: async () => undefined,
      factory: (opts) => {
        if (opts.host === 'imap.a.test') return clientA;
        if (failB) {
          return new FakeImapClient({ connectError: new Error('ETIMEDOUT') });
        }
        return clientB;
      },
    });

    const accA = await svc.createAccount({ email: 'a@a.test', host: 'imap.a.test', port: 993, secure: true, password: 'p1' });
    const accB = await svc.createAccount({ email: 'b@b.test', host: 'imap.b.test', port: 993, secure: true, password: 'p2' });

    // 首次拉取：按日期倒序聚合
    const res1 = await svc.listMessages({ limit: 2, offset: 0 });
    expect(res1.total).toBe(3);
    expect(res1.items.map((i) => i.subject)).toEqual(['New A', 'Mid B']);
    expect(res1.hasMore).toBe(true);
    expect(res1.unread[accA.id]).toBe(1);
    expect(res1.unread[accB.id]).toBe(1);
    expect(res1.errors).toEqual([]);

    // 60 秒内命中缓存，不重复 fetch
    const fetchBefore = clientA.fetchCount;
    const resPage2 = await svc.listMessages({ limit: 2, offset: 2 });
    expect(resPage2.items.map((i) => i.subject)).toEqual(['Old A']);
    expect(resPage2.hasMore).toBe(false);
    expect(clientA.fetchCount).toBe(fetchBefore);

    // 模拟 B 账号故障 + refresh=1，A 正常返回，B 保留本地已缓存邮件并进入 errors
    failB = true;
    await svc.stop(); // 断开旧连接以触发重连
    try {
      const resErr = await svc.listMessages({ refresh: true });
      expect(resErr.items.map((i) => i.subject)).toEqual(['New A', 'Mid B', 'Old A']);
      expect(resErr.errors).toHaveLength(1);
      expect(resErr.errors[0]!.accountId).toBe(accB.id);
      expect(resErr.errors[0]!.message).toContain('ETIMEDOUT');
    } finally {
      await svc.stop();
    }
  });

  it('搜索：Gmail 用 gmraw，其他用 or；正文解析含 cid 内嵌图并同步更新已读与未读数', async () => {
    const cidMime = Buffer.from(
      [
        'From: Sender <sender@example.com>',
        'To: Me <me@gmail.com>',
        'Subject: Inline Pic',
        'Date: Wed, 07 Jan 2026 12:00:00 +0000',
        'MIME-Version: 1.0',
        'Content-Type: multipart/related; boundary="B1"',
        '',
        '--B1',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>Hello <img src="cid:logo1"></p>',
        '--B1',
        'Content-Type: image/png; name="logo.png"',
        'Content-Transfer-Encoding: base64',
        'Content-ID: <logo1>',
        'Content-Disposition: inline; filename="logo.png"',
        '',
        Buffer.from('FAKEPNG').toString('base64'),
        '--B1--',
      ].join('\r\n'),
      'utf8',
    );

    const gmailClient = new FakeImapClient({
      uidValidity: 77n,
      capabilities: ['X-GM-EXT-1'],
      messages: [
        {
          uid: 101,
          subject: 'Inline Pic',
          from: { name: 'Sender', address: 'sender@example.com' },
          date: new Date('2026-01-07T12:00:00Z'),
          flags: new Set(),
          size: cidMime.length,
          source: cidMime,
        },
      ],
    });
    const qqClient = new FakeImapClient({
      uidValidity: 88n,
      messages: [
        {
          uid: 201,
          subject: 'QQ Notice',
          from: { name: 'QQ', address: 'no-reply@qq.com' },
          date: new Date('2026-01-06T12:00:00Z'),
          flags: new Set(),
          size: 80,
        },
      ],
    });

    const svc = new MailService({
      dataDir: tmpDir,
      resolveProxy: async () => undefined,
      factory: (opts) => (opts.host === 'imap.gmail.com' ? gmailClient : qqClient),
    });

    const gAcc = await svc.createAccount({ email: 'me@gmail.com', host: 'imap.gmail.com', port: 993, secure: true, password: 'gp' });
    await svc.createAccount({ email: 'me@qq.com', host: 'imap.qq.com', port: 993, secure: true, password: 'qp' });

    // 先拉一次列表建立缓存
    const init = await svc.listMessages();
    expect(init.unread[gAcc.id]).toBe(1);

    // 搜索验证两种查询语法
    await svc.listMessages({ q: 'invoice' });
    expect(gmailClient.lastSearchQuery).toEqual({ gmraw: 'invoice' });
    expect(qqClient.lastSearchQuery).toEqual({
      or: [{ subject: 'invoice' }, { from: 'invoice' }, { body: 'invoice' }],
    });

    // 读取正文：cid 转 data URI，自动加 \Seen，缓存 unread 减 1
    const msgId = encodeMessageId(gAcc.id, 77n, 101);
    const full = await svc.readMessage(msgId);
    expect(full.seen).toBe(true);
    expect(full.html).toContain('data:image/png;base64,');
    expect(gmailClient.flagAddCalls).toContainEqual({ range: 101, flags: ['\\Seen'] });

    const afterRead = await svc.listMessages({ account: gAcc.id });
    expect(afterRead.items[0]!.seen).toBe(true);
    expect(afterRead.unread[gAcc.id]).toBe(0);

    // 手动标未读：同步更新缓存
    await svc.setSeen(msgId, false);
    expect(gmailClient.flagRemoveCalls).toContainEqual({ range: 101, flags: ['\\Seen'] });
    const afterUnread = await svc.listMessages({ account: gAcc.id });
    expect(afterUnread.items[0]!.seen).toBe(false);
    expect(afterUnread.unread[gAcc.id]).toBe(1);

    // uidValidity 不符返回 404
    const staleId = encodeMessageId(gAcc.id, 999n, 101);
    await expect(svc.readMessage(staleId)).rejects.toMatchObject({ status: 404 });

    // testAccount 带 id 且 password 留空时使用已存密码
    const testSpy = vi.fn(async () => ({ ok: true }));
    expect((await svc.testAccount({ id: gAcc.id, email: gAcc.email, host: gAcc.host, port: gAcc.port, secure: true })).ok).toBe(true);
    expect(testSpy).not.toHaveBeenCalled();

    await svc.stop();
  });
});

describe('VaultMailStore & MailService vault 迁移', () => {
  async function createEnabledVault(dir: string, gh: FakeVaultGitHub, deviceId = 'devA'): Promise<VaultService> {
    const vault = new VaultService({
      dir: () => path.join(dir, 'vault'),
      deviceId,
      keystore: new MemoryVaultKeystore(),
      fetch: gh.fetch,
      getToken: async () => 'gho_test_mail_vault',
      intervalMs: 0,
      debounceMs: 10,
      snapshotIntervalMs: 0,
    });
    await vault.start();
    await vault.setupBegin();
    await vault.setupConfirm(true);
    return vault;
  }

  it('VaultMailStore CRUD、留空密码保持原值、proxy 存 localFields', async () => {
    const gh = new FakeVaultGitHub();
    const vault = await createEnabledVault(tmpDir, gh);
    try {
      const store = new VaultMailStore(vault);
      const a1 = await store.create({
        email: 'alice@gmail.com',
        host: 'imap.gmail.com',
        port: 993,
        secure: true,
        password: 'secret-pw-1',
        proxy: 'http://127.0.0.1:7890',
      });
      expect(a1.color).toBe(MAIL_COLOR_PALETTE[0]);
      expect(a1.proxy).toBe('http://127.0.0.1:7890');
      expect((a1 as any).password).toBeUndefined();

      // 验证 proxy 存在 localFields，而不是同步字段里；密码通过字段级加密密封，list/get 不含明文
      const raw = vault.getItem(a1.id)!;
      expect(raw.local.proxy).toBe('http://127.0.0.1:7890');
      expect(raw.params.proxy).toBeUndefined();
      expect(raw.params['mail.password']).toEqual({ has: true });
      expect(vault.revealParam(a1.id, 'mail.password')).toBe('secret-pw-1');

      // 读出明文密码
      expect(store.getResolved(a1.id)?.password).toBe('secret-pw-1');

      // 更新 label 且密码留空，保留旧密码；修改 proxy
      await store.update(a1.id, { label: '工作邮箱', password: '', proxy: 'none' });
      expect(store.get(a1.id)?.label).toBe('工作邮箱');
      expect(store.get(a1.id)?.proxy).toBe('none');
      expect(store.getResolved(a1.id)?.password).toBe('secret-pw-1');

      // 删除
      expect(await store.remove(a1.id)).toBe(true);
      expect(store.list()).toHaveLength(0);
    } finally {
      vault.dispose();
    }
  });

  it('MailService 在 vault 启用时备份 accounts.json、迁移明文到 vault、幂等且响应远端变更清缓存关连接', async () => {
    const gh = new FakeVaultGitHub();
    const mailDir = path.join(tmpDir, 'mail');

    // 先用旧 MailStore 写入加密账号
    const legacy = new MailStore(mailDir);
    const oldAcc = await legacy.create({
      email: 'legacy@qq.com',
      label: '旧QQ',
      host: 'imap.qq.com',
      port: 993,
      secure: true,
      password: 'legacy-auth-code',
      proxy: 'http://127.0.0.1:1080',
    });

    const keystoreA = new MemoryVaultKeystore();
    const vault = new VaultService({
      dir: () => path.join(tmpDir, 'vault'),
      deviceId: 'devA',
      keystore: keystoreA,
      fetch: gh.fetch,
      getToken: async () => 'gho_test_mail_migrate',
      intervalMs: 0,
      debounceMs: 10,
      snapshotIntervalMs: 0,
    });
    await vault.start();

    let createdClients = 0;
    const svc = new MailService({
      dataDir: mailDir,
      vault,
      resolveProxy: async () => undefined,
      factory: () => {
        createdClients++;
        return new FakeImapClient({
          uidValidity: 30n,
          messages: [
            { uid: 1, subject: 'Hello', from: { name: 'X', address: 'x@x.com' }, date: new Date('2026-01-01T00:00:00Z'), flags: new Set(), size: 100 },
          ],
        });
      },
    });

    try {
      // 启用 vault 触发迁移
      await vault.setupBegin();
      await vault.setupConfirm(true);
      // 等待 onEnabled 异步回调完成迁移
      for (let i = 0; i < 50 && !vault.getMeta('migrated_mail'); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // 备份文件存在，原文件未删
      expect(fs.existsSync(path.join(mailDir, 'accounts.json.pre-vault'))).toBe(true);
      expect(fs.existsSync(path.join(mailDir, 'accounts.json'))).toBe(true);
      expect(vault.getMeta('migrated_mail')).toBeTruthy();

      // 数据已迁入 vault，密码经字段级加密密封，只能通过 revealParam 读取
      const rec = vault.getItem(oldAcc.id);
      expect(rec).not.toBeNull();
      expect(rec!.types).toContain(VAULT_TYPE_MAIL);
      expect(rec!.params['mail.address']).toBe('legacy@qq.com');
      expect(rec!.params['mail.password']).toEqual({ has: true });
      expect(vault.revealParam(oldAcc.id, 'mail.password')).toBe('legacy-auth-code');
      expect(rec!.local.proxy).toBe('http://127.0.0.1:1080');

      // 列表走 vault 后端，且建立缓存与连接
      expect(svc.listAccounts()).toHaveLength(1);
      const list1 = await svc.listMessages();
      expect(list1.items).toHaveLength(1);
      expect(createdClients).toBe(1);

      // 模拟远端推送更新同一账号 -> 触发 onChange(origin='remote') 清缓存并关闭旧连接
      const wire = vault.listItems({ type: VAULT_TYPE_MAIL });
      expect(wire).toHaveLength(1);
      // 构造一条更新的远端记录通过 vault 合并进去（通过第二个设备 B 或直接同步）
      const keyBuf = (await keystoreA.load())!;
      const keystoreB = new MemoryVaultKeystore();
      await keystoreB.save(keyBuf);
      const vaultB = new VaultService({
        dir: () => path.join(tmpDir, 'vault-b'),
        deviceId: 'devB',
        keystore: keystoreB,
        fetch: gh.fetch,
        getToken: async () => 'gho_test_mail_migrate',
        intervalMs: 0,
        debounceMs: 10,
        snapshotIntervalMs: 0,
      });
      await vault.syncNow();
      await vaultB.start();
      await vaultB.syncNow();
      vaultB.putItem(oldAcc.id, { f: { title: '远端改名' } });
      await vaultB.syncNow();
      vaultB.dispose();

      // A 拉取远端更新 -> 触发 onChange(origin='remote') -> 缓存失效 + 连接关闭
      await vault.syncNow();
      expect(svc.listAccounts()[0]!.label).toBe('远端改名');

      // 再次拉取列表，因为缓存被清空且连接被关闭，会重新建立 IMAP 客户端
      await svc.listMessages();
      expect(createdClients).toBe(2);

      // 幂等性：重新构造 MailService，不重复导入
      const svc2 = new MailService({
        dataDir: mailDir,
        vault,
        resolveProxy: async () => undefined,
        factory: () => new FakeImapClient({ uidValidity: 30n, messages: [] }),
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(svc2.listAccounts()).toHaveLength(1);
      await svc2.stop();
    } finally {
      await svc.stop();
      vault.dispose();
    }
  });
});
