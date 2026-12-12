import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CollabPeer, VaultChangedEvent } from '@cosyee/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { CollabDb } from '../collab/db.js';
import { Mailbox, parseMailEnvelope, type MailboxPeers } from '../collab/mailbox.js';
import { MailService, MailStore } from '../mail/index.js';
import { TwoFaDb, TwoFaService } from '../twofa/index.js';
import { computeKid, decryptRemoteEnvelope, type VaultItemsPlaintext } from './crypto.js';
import { MemoryVaultKeystore } from './keystore.js';
import type { VaultWhoisVerifier } from './peers.js';
import { VAULT_REPO_NAME } from './remote.js';
import { VaultService } from './service.js';
import { FakeVaultGitHub } from './testHelpers.js';
import { DEFAULT_VAULT_SHARDS, computeItemShard, shardFileName } from './types.js';

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

const cleanups: Array<() => void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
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

interface E2eNode {
  name: string;
  ip: string;
  vaultVersion: 1 | 2;
  online: boolean;
  receivedVaultMailTypes: string[];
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

describe('vault 第二版两实例端到端集成测试', () => {
  it('A 设置 → B 自动加入并迁移旧 2FA → 双向修改收敛（同条目一边改密码一边加标签）→ B 离线补齐 → 远端回退修复 → whois 拒绝 → vault:1 对端收不到邮件', async () => {
    const gh = new FakeVaultGitHub();
    const allowedIps = new Set<string>(['100.64.0.1', '100.64.0.2', '100.64.0.4']);
    const fakeWhois: VaultWhoisVerifier = {
      verify: async (addr) => Boolean(addr && allowedIps.has(addr)),
      clearCache: () => {},
    };

    const nodes = new Map<string, E2eNode>();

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
            target.receivedVaultMailTypes.push(env.type);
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
            vault: n.vaultVersion,
          })),
      resolve: (name) => {
        const n = nodes.get(name);
        if (!n) return undefined;
        return {
          name: n.name,
          agent: n.name,
          url: `http://${n.ip}:7878`,
          online: n.online,
          vault: n.vaultVersion,
        };
      },
      refresh: async () => [],
    });

    const createNode = (
      name: string,
      ip: string,
      opts: { vaultVersion?: 1 | 2; seedLegacy?: (twoFaDir: string, mailDir: string) => Promise<void> | void } = {},
    ): Promise<E2eNode> =>
      (async () => {
        const dir = makeTmpDir(`cosyee-vault-e2e-${name}-`);
        const twoFaDir = path.join(dir, '2fa');
        const mailDir = path.join(dir, 'mail');
        fs.mkdirSync(twoFaDir, { recursive: true });
        fs.mkdirSync(mailDir, { recursive: true });
        if (opts.seedLegacy) {
          await opts.seedLegacy(twoFaDir, mailDir);
        }

        const collabDb = new CollabDb(path.join(dir, 'collab.db'));
        const peers = makePeersAdapter(name);
        const mailbox = new Mailbox({
          db: collabDb,
          peers,
          fetch: makeNodeFetch(ip),
          backoffMs: [25, 50, 100],
        });
        const keystore = new MemoryVaultKeystore();
        const vault = new VaultService({
          dir: () => path.join(dir, 'vault'),
          keystore,
          fetch: gh.fetch,
          getToken: async () => 'gho_e2e_token',
          mailbox,
          collabPeers: peers,
          whois: fakeWhois,
          debounceMs: 40,
          mailChangeDebounceMs: 25,
          keyRequestIntervalMs: 80,
          intervalMs: 0,
          snapshotIntervalMs: 0,
          deviceId: name,
        });
        const twoFa = new TwoFaService({ dir: () => twoFaDir, vault });
        const mail = new MailService({ dataDir: mailDir, vault });

        const node: E2eNode = {
          name,
          ip,
          vaultVersion: opts.vaultVersion ?? 2,
          online: true,
          receivedVaultMailTypes: [],
          dir,
          twoFaDir,
          mailDir,
          db: collabDb,
          mailbox,
          keystore,
          vault,
          twoFa,
          mail,
        };
        nodes.set(name, node);
        cleanups.push(async () => {
          await mail.stop();
          twoFa.dispose();
          vault.dispose();
          mailbox.stop();
          collabDb.close();
        });
        return node;
      })();

    // 注册一个旧版 vault:1 的对端 D（模拟尚未升级的设备，应完全收不到任何 vault.* 邮件）
    const nodeV1 = await createNode('legacyV1', '100.64.0.4', { vaultVersion: 1 });
    nodeV1.mailbox.start();

    // 1. 节点 A 带旧 2FA 与旧邮箱数据启动并执行首次设置
    let sharedEntryIdA = '';
    const nodeA = await createNode('devA', '100.64.0.1', {
      seedLegacy: async (twoFaDir, mailDir) => {
        const db = new TwoFaDb(path.join(twoFaDir, '2fa.db'));
        const g = db.createGroup({ name: '工作' });
        const e = db.createEntry({
          issuer: 'GitHub',
          account: 'alice@example.com',
          secret: 'JBSWY3DPEHPK3PXP',
          groupId: g.id,
          note: 'from-A',
        });
        sharedEntryIdA = e.id;
        db.close();

        const ms = new MailStore(mailDir);
        await ms.create({
          email: 'alice@example.com',
          label: '主力邮箱',
          host: 'imap.example.com',
          port: 993,
          secure: true,
          password: 'mail-password-A',
          proxy: 'http://127.0.0.1:7890',
        });
      },
    });
    nodeA.mailbox.start();
    await nodeA.vault.start();
    expect(nodeA.vault.getState()).toBe('disabled');

    const begin = await nodeA.vault.setupBegin();
    expect(begin.recoveryCode.split('-')).toHaveLength(14);
    const stA = await nodeA.vault.setupConfirm(true);
    expect(stA.state).toBe('enabled');

    await waitFor(() => Boolean(nodeA.vault.getMeta('migrated_2fa') && nodeA.vault.getMeta('migrated_mail')));
    await nodeA.vault.syncNow();
    expect(nodeA.twoFa.getData().entries.some((e) => e.issuer === 'GitHub')).toBe(true);

    // 2. 节点 B 带自己的旧 2FA 数据（含与 A 同种子的条目 + B 独有条目），无本地密钥启动 → 自动加入并迁移去重
    const nodeB = await createNode('devB', '100.64.0.2', {
      seedLegacy: (twoFaDir) => {
        const db = new TwoFaDb(path.join(twoFaDir, '2fa.db'));
        // 与 A 同种子（自然键相同，迁移同步后应去重为 1 条）
        db.createEntry({
          issuer: 'GitHub',
          account: 'alice@example.com',
          secret: 'JBSWY3DPEHPK3PXP',
        });
        // B 独有条目
        db.createEntry({
          issuer: 'Cloudflare',
          account: 'ops@example.com',
          secret: 'NB2HI4DTHIXS633P',
        });
        db.close();
      },
    });
    nodeB.mailbox.start();
    await nodeB.vault.start();

    await waitFor(() => nodeB.vault.getState() === 'enabled');
    await waitFor(() => Boolean(nodeB.vault.getMeta('migrated_2fa')));

    const keyA = (await nodeA.keystore.load())!;
    const keyB = (await nodeB.keystore.load())!;
    expect(computeKid(keyA)).toBe(computeKid(keyB));

    await nodeB.vault.syncNow();
    await nodeA.vault.syncNow();
    await nodeB.vault.syncNow();

    // 两端 2FA 去重收敛：GitHub（去重为 1 条）+ Cloudflare = 2 条
    const aIssuers = nodeA.twoFa.getData().entries.map((e) => e.issuer).sort();
    const bIssuers = nodeB.twoFa.getData().entries.map((e) => e.issuer).sort();
    expect(aIssuers).toEqual(['Cloudflare', 'GitHub']);
    expect(bIssuers).toEqual(['Cloudflare', 'GitHub']);

    // 邮箱已同步到 B，但 A 的本机 proxy 不会同步到 B
    const mailItemA = nodeA.vault.listItems({ type: 'mail' })[0]!;
    const mailItemB = nodeB.vault.listItems({ type: 'mail' })[0]!;
    expect(mailItemA.local.proxy).toBe('http://127.0.0.1:7890');
    expect(mailItemB.local.proxy).toBeUndefined();
    expect(nodeB.vault.revealParam(mailItemB.id, 'mail.password')).toBe('mail-password-A');

    // 3. 双向并发修改同一条目：A 改 login.password（🔒），B 给同一条目加标签「重要」→ 两端收敛同时保留密码和标签
    const targetId = nodeA.twoFa.getData().entries.find((e) => e.issuer === 'GitHub')!.id;
    expect(targetId).toBeTruthy();
    expect(sharedEntryIdA).toBeTruthy();
    nodeA.vault.putItem(targetId, {}, { secrets: { 'login.password': 'P@ssFromA!' } });
    nodeB.vault.putItem(targetId, { g: { 重要: 1 } });

    await waitFor(
      () =>
        nodeA.vault.getItem(targetId)?.tags.includes('重要') === true &&
        nodeB.vault.revealParam(targetId, 'login.password') === 'P@ssFromA!',
    );
    expect(nodeA.vault.revealParam(targetId, 'login.password')).toBe('P@ssFromA!');
    expect(nodeB.vault.getItem(targetId)?.tags).toContain('重要');

    const photo = Buffer.alloc(410000, 77);
    nodeA.vault.putItem('memo', { t: { note: 1 } });
    const ref = nodeA.vault.addAttachment('memo', 'image/jpeg', photo);
    await nodeA.vault.flushPeerChanges();
    await waitFor(() => {
      try {
        return nodeB.vault.getAttachment(ref.id)?.data.equals(photo) === true;
      } catch {
        return false;
      }
    });
    await waitFor(() => !!nodeB.vault.getItem('memo')?.ui.photo);
    nodeB.vault.deleteItem('memo');
    await nodeB.vault.flushPeerChanges();
    await waitFor(() => nodeA.vault.getAttachment(ref.id) === null);

    // 4. B 离线期间 A 写入新条目并同步到 GitHub → B 上线后补齐
    nodeB.online = false;
    nodeA.vault.putItem(
      'item-offline-1',
      {
        f: { title: 'Linear', note: 'offline created' },
        t: { login: 1, otp: 1 },
        p: { 'login.username': 'alice', 'otp.algorithm': 'SHA1', 'otp.digits': 6, 'otp.period': 30 },
      },
      { secrets: { 'otp.seed': 'MFRGGZDFMZTWQ2LK' } },
    );
    await nodeA.vault.syncNow();
    expect(nodeB.vault.getItem('item-offline-1')).toBeNull();

    nodeB.online = true;
    await nodeB.vault.syncNow();
    expect(nodeB.vault.getItem('item-offline-1')?.title).toBe('Linear');
    expect(nodeB.vault.revealParam('item-offline-1', 'otp.seed')).toBe('MFRGGZDFMZTWQ2LK');

    // 5. 远端 GitHub 分片文件回退 → 自动修复写回
    const repoName = `alice/${VAULT_REPO_NAME}`;
    const newId = 'item-rollback-repair';
    const shardFile = shardFileName(computeItemShard(newId, DEFAULT_VAULT_SHARDS));
    const shardPath = `${shardFile}.json`;
    const beforeRollbackBuf = gh.getFile(repoName, shardPath)?.content ?? null;

    nodeA.vault.putItem(
      newId,
      {
        f: { title: 'Stripe', note: 'must survive rollback' },
        t: { login: 1 },
        p: { 'login.username': 'billing@example.com' },
      },
      { secrets: { 'login.password': 'stripe-secret' } },
    );
    await nodeA.vault.syncNow();
    expect(gh.getFile(repoName, shardPath)).toBeTruthy();

    // 模拟远端该分片回退到不含 newId 的旧状态（若原本无此分片则写入空分片旧快照）
    if (beforeRollbackBuf) {
      gh.setFile(repoName, shardPath, beforeRollbackBuf);
    } else {
      // 写一个合法的旧空 items 分片信封以触发远端 SHA 变化并回退
      const { encryptRemoteEnvelope } = await import('./crypto.js');
      const emptyEnv = encryptRemoteEnvelope(keyA, shardFile, { schema: 2, items: [] });
      gh.setFile(repoName, shardPath, JSON.stringify(emptyEnv));
    }

    await nodeA.vault.syncNow();
    const repaired = decryptRemoteEnvelope(
      keyA,
      shardFile,
      gh.getFile(repoName, shardPath)!.content,
    ) as VaultItemsPlaintext;
    expect(repaired.items.some((r) => r.id === newId)).toBe(true);

    // 6. whois 不通过的陌生节点 C 发起加入请求 → 403 拒绝，拿不到密钥
    const nodeC = await createNode('strangerC', '100.64.0.99'); // 不在 allowedIps 中
    nodeC.mailbox.start();
    await nodeC.vault.start();
    expect(nodeC.vault.getState()).toBe('awaiting_key');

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

    // 7. vault:1 的对端在整个过程中完全收不到任何 vault.* 邮件
    expect(nodeV1.receivedVaultMailTypes).toEqual([]);
  });

  it('连续同步失败满 24 小时只在首次满足条件时广播一次 notify:true，恢复后清门闩可再次触发', async () => {
    const gh = new FakeVaultGitHub();
    let failRemote = false;
    const flakyFetch: typeof globalThis.fetch = async (input, init) => {
      if (failRemote) {
        return new Response('internal error', { status: 500 });
      }
      return gh.fetch(input, init);
    };

    let nowMs = Date.parse('2026-06-01T00:00:00.000Z');
    const dir = makeTmpDir('cosyee-vault-e2e-24h-');
    const events: VaultChangedEvent[] = [];

    const vault = new VaultService({
      dir: () => path.join(dir, 'vault'),
      keystore: new MemoryVaultKeystore(),
      fetch: flakyFetch,
      getToken: async () => 'gho_24h_test',
      now: () => new Date(nowMs),
      debounceMs: 0,
      intervalMs: 0,
      snapshotIntervalMs: 0,
      deviceId: 'dev24h',
      broadcast: (ev) => {
        events.push(ev);
      },
    });
    cleanups.push(() => vault.dispose());

    await vault.start();
    await vault.setupBegin();
    await vault.setupConfirm(true);
    vault.putItem('item-1', { f: { title: 'Test' }, t: { note: 1 } });
    await vault.syncNow();
    events.length = 0;

    // 触发连续失败：t = 0h
    failRemote = true;
    vault.putItem('item-1', { f: { title: 'Test-dirty' } });
    await vault.syncNow();
    expect(vault.getStatus().alert).toBe(false);
    expect(events.filter((e) => e.notify === true)).toHaveLength(0);

    // t = 23h：未满 24h，不触发 alert/notify
    nowMs += 23 * 60 * 60 * 1000;
    await vault.syncNow();
    expect(vault.getStatus().alert).toBe(false);
    expect(events.filter((e) => e.notify === true)).toHaveLength(0);

    // t = 24h + 1m：首次满 24h，alert=true 且广播一次 notify:true
    nowMs += 61 * 60 * 1000;
    await vault.syncNow();
    expect(vault.getStatus().alert).toBe(true);
    expect(events.filter((e) => e.notify === true)).toHaveLength(1);

    // t = 26h：同一次连续失败继续失败，仍 alert=true，但不再重复发 notify:true
    nowMs += 2 * 60 * 60 * 1000;
    await vault.syncNow();
    expect(vault.getStatus().alert).toBe(true);
    expect(events.filter((e) => e.notify === true)).toHaveLength(1);

    // 恢复成功：清除 alert 与门闩
    failRemote = false;
    nowMs += 5 * 60 * 1000;
    await vault.syncNow();
    expect(vault.getStatus().alert).toBe(false);

    // 新一轮连续失败满 24h：再次触发一次 notify:true
    failRemote = true;
    vault.putItem('item-1', { f: { title: 'Test-dirty-2' } });
    await vault.syncNow();
    nowMs += 24 * 60 * 60 * 1000 + 1000;
    await vault.syncNow();
    expect(vault.getStatus().alert).toBe(true);
    expect(events.filter((e) => e.notify === true)).toHaveLength(2);
  });
});
