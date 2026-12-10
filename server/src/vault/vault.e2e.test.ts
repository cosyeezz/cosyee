import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CollabPeer } from '@cosyee/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { CollabDb } from '../collab/db.js';
import { Mailbox, parseMailEnvelope, type MailboxPeers } from '../collab/mailbox.js';
import { computeKid, decryptRemoteEnvelope } from './crypto.js';
import { MemoryVaultKeystore } from './keystore.js';
import type { VaultWhoisVerifier } from './peers.js';
import { VAULT_REPO_NAME } from './remote.js';
import { VaultService } from './service.js';
import { FakeVaultGitHub } from './testHelpers.js';
import { TwoFaDb, TwoFaService } from '../twofa/index.js';
import { MailService, MailStore } from '../mail/index.js';

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('等待条件超时');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

interface TestNode {
  name: string;
  ip: string;
  online: boolean;
  db: CollabDb;
  mailbox: Mailbox;
  vault: VaultService;
  keystore: MemoryVaultKeystore;
  enabledHookCount: number;
}

describe('vault 两实例端到端集成测试', () => {
  it('A 首次设置 → B 自动加入拿到密钥 → 双向写删并发收敛 → B 离线补齐 → 远端回退修复 → whois 不通过被拒', async () => {
    const gh = new FakeVaultGitHub();
    const allowedIps = new Set<string>(['100.64.0.1', '100.64.0.2']);
    const fakeWhois: VaultWhoisVerifier = {
      verify: async (addr) => Boolean(addr && allowedIps.has(addr)),
      clearCache: () => {},
    };

    const nodes = new Map<string, TestNode>();

    /** 模拟真实 HTTP /api/collab/mail 投递（包含来源 IP + vault.* whois 核对） */
    const makeNodeFetch = (senderIp: string): typeof globalThis.fetch => {
      return async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const target = [...nodes.values()].find((n) => n.ip === url.hostname);
        if (!target || !target.online) {
          throw new Error('ECONNREFUSED');
        }
        if (url.pathname === '/api/collab/mail' && (init?.method ?? 'GET').toUpperCase() === 'POST') {
          const raw = JSON.parse(String(init?.body ?? '{}'));
          const env = parseMailEnvelope(raw);
          if (!env) {
            return new Response(JSON.stringify({ error: 'bad envelope' }), { status: 400 });
          }
          if (env.type.startsWith('vault.')) {
            const ok = await target.vault.verifyMailWhois(senderIp);
            if (!ok) {
              return new Response(JSON.stringify({ error: 'whois denied' }), { status: 403 });
            }
          }
          const out = target.mailbox.receive(env);
          return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('not found', { status: 404 });
      };
    };

    const makePeersAdapter = (selfName: string): MailboxPeers & { list(): CollabPeer[] } => ({
      selfName: () => selfName,
      list: () =>
        [...nodes.values()]
          .filter((n) => n.name !== selfName)
          .map((n) => ({
            name: n.name,
            agent: n.name,
            url: `http://${n.ip}:7878`,
            online: n.online,
            vault: 1 as const,
          })),
      resolve: (name) => {
        const n = nodes.get(name);
        if (!n) return undefined;
        return {
          name: n.name,
          agent: n.name,
          url: `http://${n.ip}:7878`,
          online: n.online,
          vault: 1 as const,
        };
      },
      refresh: async () => [],
    });

    const createNode = (name: string, ip: string): TestNode => {
      const dir = makeTmpDir(`cosyee-vault-e2e-${name}-`);
      const collabDb = new CollabDb(path.join(dir, 'collab.db'));
      const peers = makePeersAdapter(name);
      const mailbox = new Mailbox({
        db: collabDb,
        peers,
        fetch: makeNodeFetch(ip),
        backoffMs: [30, 60, 120],
      });
      const keystore = new MemoryVaultKeystore();
      const node: TestNode = {
        name,
        ip,
        online: true,
        db: collabDb,
        mailbox,
        keystore,
        vault: null as unknown as VaultService,
        enabledHookCount: 0,
      };
      node.vault = new VaultService({
        dir: () => path.join(dir, 'vault'),
        keystore,
        fetch: gh.fetch,
        getToken: async () => 'tok',
        mailbox,
        collabPeers: peers,
        whois: fakeWhois,
        debounceMs: 50,
        mailChangeDebounceMs: 30,
        keyRequestIntervalMs: 100,
        intervalMs: 0,
        snapshotIntervalMs: 0,
        deviceId: name,
      });
      node.vault.onEnabled(() => {
        node.enabledHookCount++;
      });
      nodes.set(name, node);
      cleanups.push(() => {
        node.vault.dispose();
        node.mailbox.stop();
        node.db.close();
      });
      return node;
    };

    // 1. 启动 A，执行首次设置
    const nodeA = createNode('devA', '100.64.0.1');
    nodeA.mailbox.start();
    await nodeA.vault.start();
    expect(nodeA.vault.getState()).toBe('disabled');

    const begin = await nodeA.vault.setupBegin();
    expect(begin.recoveryCode.split('-').length).toBe(14);
    const stA = await nodeA.vault.setupConfirm(true);
    expect(stA.state).toBe('enabled');
    expect(nodeA.enabledHookCount).toBe(1);

    // A 写入初始数据并同步到 GitHub
    nodeA.vault.put('2fa.entry', 'e1', {
      issuer: 'GitHub',
      account: 'alice',
      secret: 'JBSWY3DPEHPK3PXP',
      note: 'init',
    });
    await nodeA.vault.syncNow();

    // 2. 启动 B（本地无密钥）：自动进入 awaiting_key -> 广播 vault.key.request -> A 核对 whois 后发 vault.key.grant -> B 自动解锁进入 enabled
    const nodeB = createNode('devB', '100.64.0.2');
    nodeB.mailbox.start();
    await nodeB.vault.start();

    await waitFor(() => nodeB.vault.getState() === 'enabled');
    expect(nodeB.enabledHookCount).toBe(1);
    const keyA = (await nodeA.keystore.load())!;
    const keyB = (await nodeB.keystore.load())!;
    expect(computeKid(keyA)).toBe(computeKid(keyB));
    expect(nodeB.vault.get('2fa.entry', 'e1')?.fields.issuer).toBe('GitHub');

    // 3. 双向写入、删除、并发修改同一字段 -> 两端收敛一致且 GitHub 一致
    nodeA.vault.put('2fa.entry', 'e1', { note: 'edited-by-A' });
    nodeB.vault.put('2fa.entry', 'e1', { note: 'edited-by-B' });
    nodeB.vault.put('2fa.entry', 'e2', {
      issuer: 'Google',
      account: 'alice',
      secret: 'NB2HI4DTHIXS633P',
    });
    nodeA.vault.put('mail.account', 'm1', {
      email: 'alice@example.com',
      password: 'secret-mail-password',
      proxy: 'http://127.0.0.1:7890',
    });

    await waitFor(() => Boolean(nodeA.vault.get('2fa.entry', 'e2') && nodeB.vault.get('mail.account', 'm1')));
    await nodeA.vault.syncNow();
    await nodeB.vault.syncNow();
    await nodeA.vault.syncNow();

    const aNote = nodeA.vault.get('2fa.entry', 'e1')?.fields.note;
    const bNote = nodeB.vault.get('2fa.entry', 'e1')?.fields.note;
    expect(aNote).toBe(bNote);
    // 本机字段 proxy 不同步到 B
    expect(nodeA.vault.get('mail.account', 'm1')?.localFields.proxy).toBe('http://127.0.0.1:7890');
    expect(nodeB.vault.get('mail.account', 'm1')?.localFields.proxy).toBeUndefined();

    // B 删除 e2 -> A 收敛为已删除
    nodeB.vault.delete('2fa.entry', 'e2');
    await waitFor(() => nodeA.vault.get('2fa.entry', 'e2') === null);
    await nodeA.vault.syncNow();
    await nodeB.vault.syncNow();

    // 校验 GitHub 上的密文与两端一致
    const repoName = `alice/${VAULT_REPO_NAME}`;
    const gh2fa = decryptRemoteEnvelope(keyA, '2fa', gh.getFile(repoName, '2fa.json')!.content);
    const ghE1 = gh2fa.cats['2fa.entry']!.find((r) => r.id === 'e1')!;
    expect(ghE1.f.note![0]).toBe(aNote);

    // 4. B 离线期间 A 修改 -> B 上线后经信箱 / GitHub 补齐
    nodeB.online = false;
    nodeA.vault.put('2fa.entry', 'e3', {
      issuer: 'Cloudflare',
      account: 'alice',
      secret: 'MFRGGZDFMZTWQ2LK',
    });
    await nodeA.vault.syncNow();
    expect(nodeB.vault.get('2fa.entry', 'e3')).toBeNull();

    nodeB.online = true;
    await nodeB.vault.syncNow();
    expect(nodeB.vault.get('2fa.entry', 'e3')?.fields.issuer).toBe('Cloudflare');

    // 5. 远端 GitHub 回退 -> 自动修复写回
    const staleBuf = gh.getFile(repoName, '2fa.json')!.content;
    nodeA.vault.put('2fa.entry', 'e4', {
      issuer: 'Stripe',
      account: 'alice',
      secret: 'JBSWY3DPEHPK3PXQ',
    });
    await nodeA.vault.syncNow();
    // 强制回退远端到不含 e4 的旧快照
    gh.setFile(repoName, '2fa.json', staleBuf);
    await nodeA.vault.syncNow();
    const repaired = decryptRemoteEnvelope(keyA, '2fa', gh.getFile(repoName, '2fa.json')!.content);
    expect(repaired.cats['2fa.entry']!.some((r) => r.id === 'e4')).toBe(true);

    // 6. whois 不通过的陌生节点 C 发起加入请求 -> 被 403 拒绝，拿不到密钥
    const nodeC = createNode('strangerC', '100.64.0.99'); // 不在 allowedIps 中
    nodeC.mailbox.start();
    await nodeC.vault.start();
    expect(nodeC.vault.getState()).toBe('awaiting_key');
    // 手动触发一次请求（即使直接发往 A 也会被 A 的 whois 403 拒收）
    const res = await makeNodeFetch('100.64.0.99')('http://100.64.0.1:7878/api/collab/mail', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'req-from-stranger',
        from: 'strangerC',
        type: 'vault.key.request',
        taskId: 'vault:join:test',
        turn: 1,
        payload: { pub: 'fake', kid: computeKid(keyA) },
        createdAt: Date.now(),
      }),
    });
    expect(res.status).toBe(403);
    expect(await nodeC.keystore.load()).toBeNull();
    expect(nodeC.vault.getState()).toBe('awaiting_key');
  });

  it('阶段 B 全链路：A 迁移旧 2FA/邮箱 -> B 跨机加入并迁移去重 -> 双向增删改收敛 -> B 的 proxy 不影响 A', async () => {
    const gh = new FakeVaultGitHub();
    const allowedIps = new Set<string>(['100.64.0.1', '100.64.0.2']);
    const fakeWhois: VaultWhoisVerifier = {
      verify: async (addr) => Boolean(addr && allowedIps.has(addr)),
      clearCache: () => {},
    };

    interface BizNode {
      name: string;
      ip: string;
      dir: string;
      twoFaDir: string;
      mailDir: string;
      db: CollabDb;
      mailbox: Mailbox;
      keystore: MemoryVaultKeystore;
      vault: VaultService;
      twoFa: TwoFaService;
      mail: MailService;
    }
    const nodes = new Map<string, BizNode>();

    const makeNodeFetch = (senderIp: string): typeof globalThis.fetch => {
      return async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const target = [...nodes.values()].find((n) => n.ip === url.hostname);
        if (!target) throw new Error('ECONNREFUSED');
        if (url.pathname === '/api/collab/mail' && (init?.method ?? 'GET').toUpperCase() === 'POST') {
          const raw = JSON.parse(String(init?.body ?? '{}'));
          const env = parseMailEnvelope(raw);
          if (!env) return new Response(JSON.stringify({ error: 'bad envelope' }), { status: 400 });
          if (env.type.startsWith('vault.')) {
            const ok = await target.vault.verifyMailWhois(senderIp);
            if (!ok) return new Response(JSON.stringify({ error: 'whois denied' }), { status: 403 });
          }
          const out = target.mailbox.receive(env);
          return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('not found', { status: 404 });
      };
    };

    const makePeersAdapter = (selfName: string): MailboxPeers & { list(): CollabPeer[] } => ({
      selfName: () => selfName,
      list: () =>
        [...nodes.values()]
          .filter((n) => n.name !== selfName)
          .map((n) => ({
            name: n.name,
            agent: n.name,
            url: `http://${n.ip}:7878`,
            online: true,
            vault: 1 as const,
          })),
      resolve: (name) => {
        const n = nodes.get(name);
        if (!n) return undefined;
        return {
          name: n.name,
          agent: n.name,
          url: `http://${n.ip}:7878`,
          online: true,
          vault: 1 as const,
        };
      },
      refresh: async () => [],
    });

    const createBizNode = (name: string, ip: string, dir: string): BizNode => {
      const twoFaDir = path.join(dir, 'twofa');
      const mailDir = path.join(dir, 'mail');
      const collabDb = new CollabDb(path.join(dir, 'collab.db'));
      const peers = makePeersAdapter(name);
      const mailbox = new Mailbox({
        db: collabDb,
        peers,
        fetch: makeNodeFetch(ip),
        backoffMs: [30, 60, 120],
      });
      const keystore = new MemoryVaultKeystore();
      const vault = new VaultService({
        dir: () => path.join(dir, 'vault'),
        deviceId: name,
        keystore,
        fetch: gh.fetch,
        getToken: async () => 'tok',
        mailbox,
        collabPeers: peers,
        whois: fakeWhois,
        debounceMs: 20,
        mailChangeDebounceMs: 20,
        intervalMs: 0,
        snapshotIntervalMs: 0,
        keyRequestIntervalMs: 80,
      });
      const twoFa = new TwoFaService({ dir: () => twoFaDir, vault });
      const mail = new MailService({
        dataDir: mailDir,
        vault,
        resolveProxy: async () => undefined,
        factory: () => ({
          usable: true,
          capabilities: new Map<string, number | boolean>(),
          mailbox: { uidValidity: 1n },
          connect: async () => {},
          logout: async () => {},
          close: () => {},
          getMailboxLock: async () => ({ release: () => {} }),
          status: async () => ({ unseen: 0 }),
          search: async () => [],
          fetch: async function* () {},
          fetchOne: async () => false,
          messageFlagsAdd: async () => true,
          messageFlagsRemove: async () => true,
        }),
      });
      const node: BizNode = { name, ip, dir, twoFaDir, mailDir, db: collabDb, mailbox, keystore, vault, twoFa, mail };
      nodes.set(name, node);
      cleanups.push(() => {
        twoFa.dispose();
        void mail.stop();
        vault.dispose();
        mailbox.stop();
        collabDb.close();
      });
      return node;
    };

    // 1. 预先在 A 和 B 写入旧 2FA 与旧邮箱数据
    const dirA = makeTmpDir('cosyee-vault-e2e-b-nodeA-');
    const legacyTwoFaA = new TwoFaDb(path.join(dirA, 'twofa', '2fa.db'));
    legacyTwoFaA.createEntry({ issuer: 'GitHub', account: 'alice', secret: 'JBSWY3DPEHPK3PXP', note: 'A-note' });
    legacyTwoFaA.createEntry({ issuer: 'A-Only', account: 'alice', secret: 'MFRGGZDFMZTWQ2LK' });
    legacyTwoFaA.close();
    const legacyMailA = new MailStore(path.join(dirA, 'mail'));
    await legacyMailA.create({
      email: 'alice@example.com',
      label: 'Alice Mail',
      host: 'imap.example.com',
      port: 993,
      secure: true,
      password: 'alice-secret-password',
      proxy: 'http://proxy-a:7890',
    });

    const dirB = makeTmpDir('cosyee-vault-e2e-b-nodeB-');
    const legacyTwoFaB = new TwoFaDb(path.join(dirB, 'twofa', '2fa.db'));
    // 与 A 相同的自然键（不同 id），迁移后应自动去重
    legacyTwoFaB.createEntry({ issuer: 'GitHub', account: 'alice', secret: 'JBSWY3DPEHPK3PXP', note: 'B-dup' });
    legacyTwoFaB.createEntry({ issuer: 'B-Only', account: 'bob', secret: 'JBSWY3DPEHPK3PXQ' });
    legacyTwoFaB.close();

    // 2. 启动 A 并 setup vault -> 迁移旧 2FA 和邮箱
    const nodeA = createBizNode('nodeA', '100.64.0.1', dirA);
    const nodeB = createBizNode('nodeB', '100.64.0.2', dirB);
    nodeA.mailbox.start();
    nodeB.mailbox.start();

    await nodeA.vault.start();
    await nodeA.vault.setupBegin();
    await nodeA.vault.setupConfirm(true);
    await waitFor(() => Boolean(nodeA.vault.getMeta('migrated_2fa')) && Boolean(nodeA.vault.getMeta('migrated_mail')));
    await nodeA.vault.syncNow();

    expect(fs.existsSync(path.join(nodeA.twoFaDir, '2fa.db.pre-vault'))).toBe(true);
    expect(fs.existsSync(path.join(nodeA.mailDir, 'accounts.json.pre-vault'))).toBe(true);
    expect(nodeA.twoFa.getData().entries.map((e) => e.issuer).sort()).toEqual(['A-Only', 'GitHub']);
    expect(nodeA.mail.listAccounts()).toHaveLength(1);
    expect(nodeA.mail.listAccounts()[0]!.proxy).toBe('http://proxy-a:7890');

    // 3. B 启动 -> awaiting_key -> 经 key.grant 加入 -> B 的旧 2FA 迁移并与 A 按自然键去重
    await nodeB.vault.start();
    await waitFor(() => nodeB.vault.getState() === 'enabled');
    await waitFor(() => Boolean(nodeB.vault.getMeta('migrated_2fa')) && Boolean(nodeB.vault.getMeta('migrated_mail')));
    await nodeB.vault.syncNow();
    await nodeA.vault.syncNow();

    expect(nodeA.twoFa.getData().entries.map((e) => e.issuer).sort()).toEqual(['A-Only', 'B-Only', 'GitHub']);
    expect(nodeB.twoFa.getData().entries.map((e) => e.issuer).sort()).toEqual(['A-Only', 'B-Only', 'GitHub']);

    // 4. 双向增删改 2FA 条目收敛
    const addedOnB = nodeB.twoFa.createEntry({ issuer: 'Stripe', account: 'ops', secret: 'JBSWY3DPEHPK3PXR' });
    const aOnly = nodeA.twoFa.getData().entries.find((e) => e.issuer === 'A-Only')!;
    nodeA.twoFa.deleteEntry(aOnly.id, aOnly.version);
    await nodeB.vault.syncNow();
    await nodeA.vault.syncNow();
    await nodeB.vault.syncNow();

    expect(nodeA.twoFa.getData().entries.map((e) => e.issuer).sort()).toEqual(['B-Only', 'GitHub', 'Stripe']);
    expect(nodeB.twoFa.getData().entries.map((e) => e.issuer).sort()).toEqual(['B-Only', 'GitHub', 'Stripe']);
    expect(nodeA.twoFa.getData().entries.find((e) => e.id === addedOnB.id)?.issuer).toBe('Stripe');

    // 5. 邮箱账号收敛，且 B 修改本机 proxy 不影响 A
    const mailOnB = nodeB.mail.listAccounts()[0]!;
    expect(mailOnB.email).toBe('alice@example.com');
    expect(mailOnB.proxy).toBe('auto');

    await nodeB.mail.store.update(mailOnB.id, { label: 'Alice Shared', proxy: 'http://proxy-b:8080' });
    await nodeB.vault.syncNow();
    await nodeA.vault.syncNow();

    const mailOnA = nodeA.mail.listAccounts()[0]!;
    expect(mailOnA.label).toBe('Alice Shared');
    expect(mailOnA.proxy).toBe('http://proxy-a:7890');
    expect(nodeB.mail.listAccounts()[0]!.proxy).toBe('http://proxy-b:8080');
  });
});
