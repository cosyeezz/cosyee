import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VaultChangedEvent } from '@cosyee/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { GitHubClient } from '../twofa/github.js';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decryptAndAssembleBlob, splitAndEncryptBlob } from './attachments.js';
import { encodeRecoveryCode, encryptRemoteEnvelope, generateDataKey } from './crypto.js';
import { VaultDb } from './db.js';
import { MemoryVaultKeystore } from './keystore.js';
import {
  MANIFEST_FILE_PATH,
  VAULT_MAX_FILE_BYTES,
  VAULT_REPO_NAME,
  VaultRemote,
} from './remote.js';
import { VaultService } from './service.js';
import { FakeVaultGitHub } from './testHelpers.js';
import { computeItemShard, shardFileName } from './types.js';

const LOGIN = 'alice';
const FULL_REPO = `${LOGIN}/${VAULT_REPO_NAME}`;

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-vault-remote-'));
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

function makeRemote(gh: FakeVaultGitHub, key: Buffer, dir: string, dev = 'devA') {
  const db = new VaultDb({ dbPath: path.join(dir, 'vault.db'), key, deviceId: dev });
  cleanups.push(() => db.close());
  const client = new GitHubClient({ fetch: gh.fetch, getToken: async () => 'fake-token' });
  const remote = new VaultRemote({ gh: client });
  return { db, remote, client };
}

describe('vault/remote (manifest、分片与同步异常)', () => {
  it('照片分块加密、远端往返、离线还原及墓碑同步', async () => {
    const gh = new FakeVaultGitHub();
    const key = generateDataKey();
    const a = makeRemote(gh, key, makeTmpDir());
    const b = makeRemote(gh, key, makeTmpDir(), 'devB');
    const data = Buffer.alloc(819201, 255);
    expect(() => splitAndEncryptBlob(key, 'pic', Buffer.alloc(8388609))).toThrow(/8 MB/);
    const { chunks, sha256, size } = splitAndEncryptBlob(key, 'pic', data);
    expect(chunks).toHaveLength(3);
    const meta = a.db.putBlob({ id: 'pic', itemId: 'memo', mime: 'image/webp', chunks: 3, sha256, size }, chunks);
    expect(() => decryptAndAssembleBlob(key, meta, [...chunks].reverse())).toThrow();
    const sync = async (node: typeof a) => {
      const result = await node.remote.syncFile(node.db, key, LOGIN, 'blobs');
      expect(result.error).toBeFalsy();
      expect(result.ok).toBe(true);
    };
    await sync(a);
    await sync(b);
    expect(decryptAndAssembleBlob(key, b.db.getBlobMeta('pic')!, b.db.getBlobChunks('pic', 3)!).equals(data)).toBe(true);
    const dir = makeTmpDir();
    for (const [name, file] of gh.repos.get(FULL_REPO)!.files) {
      if (!name.startsWith('blobs/pic/')) continue;
      expect(file.content.length).toBeLessThanOrEqual(VAULT_MAX_FILE_BYTES);
      fs.writeFileSync(path.join(dir, path.basename(name)), file.content);
    }
    const output = path.join(dir, 'photo.webp');
    execFileSync(process.execPath, [
      fileURLToPath(new URL('../../../scripts/cosyee-vault-decrypt.mjs', import.meta.url)),
      path.join(dir, 'meta.json'), '--code', encodeRecoveryCode(key), '--out', output,
    ]);
    expect(fs.readFileSync(output).equals(data)).toBe(true);
    b.db.tombstoneBlob('pic');
    await sync(b);
    await sync(a);
    expect(a.db.getBlobMeta('pic')?.deleted).toBeTruthy();
    expect(a.db.getBlobChunk('pic', 0)).toBeNull();
    expect(gh.deletes).toHaveLength(3);
  });

  it('分片号稳定、manifest 读取、空分片不建文件、先 listContents 只拉 SHA 变化的文件、提交信息 sync <file>', async () => {
    const gh = new FakeVaultGitHub();
    const key = generateDataKey();
    const dirA = makeTmpDir();
    const { db: dbA, remote: remoteA } = makeRemote(gh, key, dirA, 'devA');

    // 分片号对同一个 id 稳定
    const s1 = computeItemShard('item-alpha', 16);
    const s2 = computeItemShard('item-alpha', 16);
    expect(s1).toBe(s2);
    expect(s1).toBeGreaterThanOrEqual(0);
    expect(s1).toBeLessThan(16);

    dbA.putItem('item-alpha', { f: { title: 'Alpha' }, t: { note: true } });
    const expectedShard = shardFileName(s1);
    const expectedShardFile = `${expectedShard}.json`;

    const res1 = await remoteA.syncAll(dbA, key, LOGIN);
    expect(res1.every((r) => r.ok)).toBe(true);

    // 检查远端仓库文件：只有 manifest.json、types.json、该非空分片、README.md（+ 可选 decrypt.mjs），其余 15 个空分片不存在
    const repo = gh.repos.get(FULL_REPO)!;
    expect(repo.files.has(MANIFEST_FILE_PATH)).toBe(true);
    expect(JSON.parse(repo.files.get(MANIFEST_FILE_PATH)!.content.toString('utf8'))).toEqual({
      format: 'cosyee-vault',
      schema: 2,
      shards: 16,
    });
    expect(repo.files.has('types.json')).toBe(true);
    expect(repo.files.has(expectedShardFile)).toBe(true);
    const itemFiles = [...repo.files.keys()].filter((k) => /^items-\d\d\.json$/.test(k));
    expect(itemFiles).toEqual([expectedShardFile]);

    // 提交信息格式为 sync <file>
    expect(gh.commits.some((c) => c.path === 'types.json' && c.message === 'sync types')).toBe(true);
    expect(gh.commits.some((c) => c.path === expectedShardFile && c.message === `sync ${expectedShard}`)).toBe(true);

    // 再次 syncAll 且远端 SHA 未变、本地不脏：不应再次 GET 这些文件
    gh.getContentsCalls.length = 0;
    const res2 = await remoteA.syncAll(dbA, key, LOGIN);
    expect(res2.every((r) => r.ok)).toBe(true);
    expect(gh.getContentsCalls.filter((p) => p === 'types.json' || p === expectedShardFile)).toEqual([]);

    // 另一台设备加入并先对齐 types.json
    const dirB = makeTmpDir();
    const { db: dbB, remote: remoteB } = makeRemote(gh, key, dirB, 'devB');
    await remoteB.syncAll(dbB, key, LOGIN);
    expect(dbB.getItem('item-alpha')?.title).toBe('Alpha');
    await remoteA.syncAll(dbA, key, LOGIN);

    // 找一个落在不同分片的 id，B 只改这个分片并推送
    let betaId = 'item-beta';
    let idx = 0;
    while (computeItemShard(betaId, 16) === s1) {
      betaId = `item-beta-${++idx}`;
    }
    const betaShardFile = `${shardFileName(computeItemShard(betaId, 16))}.json`;
    dbB.putItem(betaId, { f: { title: 'Beta' }, t: { note: true } });
    await remoteB.syncAll(dbB, key, LOGIN);

    gh.getContentsCalls.length = 0;
    await remoteA.syncAll(dbA, key, LOGIN);
    expect(dbA.getItem(betaId)?.title).toBe('Beta');
    // 未变的 types.json 和 alpha 分片没有被 GET，只拉取了新的 beta 分片
    expect(gh.getContentsCalls).toContain(betaShardFile);
    expect(gh.getContentsCalls).not.toContain('types.json');
    expect(gh.getContentsCalls).not.toContain(expectedShardFile);
  });

  it('远端自定义分片数（manifest.shards）生效', async () => {
    const gh = new FakeVaultGitHub();
    const key = generateDataKey();
    gh.addRepo(FULL_REPO, true);
    gh.setFile(
      FULL_REPO,
      MANIFEST_FILE_PATH,
      JSON.stringify({ format: 'cosyee-vault', schema: 2, shards: 4 }),
    );
    const dir = makeTmpDir();
    const { db, remote } = makeRemote(gh, key, dir);
    db.putItem('x1', { f: { title: 'X1' }, t: { note: true } });

    const res = await remote.syncAll(db, key, LOGIN);
    expect(res.every((r) => r.ok)).toBe(true);
    expect(db.getShards()).toBe(4);
    const expectedFile = `${shardFileName(computeItemShard('x1', 4))}.json`;
    expect(gh.repos.get(FULL_REPO)!.files.has(expectedFile)).toBe(true);
  });

  it('SHA 冲突自动重试成功；连续超过 3 次冲突记错', async () => {
    const gh = new FakeVaultGitHub();
    const key = generateDataKey();
    const dir = makeTmpDir();
    const { db, remote } = makeRemote(gh, key, dir);

    db.putItem('c1', { f: { title: 'v1' }, t: { note: true } });
    await remote.syncAll(db, key, LOGIN);

    const shard = shardFileName(computeItemShard('c1', 16));
    const shardPath = `${shard}.json`;
    db.putItem('c1', { f: { title: 'v2' } });
    gh.failNextPutsWithConflict.push({ repo: FULL_REPO, path: shardPath }, { repo: FULL_REPO, path: shardPath });
    const okRes = await remote.syncAll(db, key, LOGIN);
    expect(okRes.every((r) => r.ok)).toBe(true);

    db.putItem('c1', { f: { title: 'v3' } });
    for (let i = 0; i < 4; i++) {
      gh.failNextPutsWithConflict.push({ repo: FULL_REPO, path: shardPath });
    }
    const failRes = await remote.syncAll(db, key, LOGIN);
    const shardRes = failRes.find((r) => r.file === shard);
    expect(shardRes?.ok).toBe(false);
  });

  it('远端文件损坏覆盖修复、远端丢失或回退自动修复、kid 不同报错且不覆盖远端', async () => {
    const gh = new FakeVaultGitHub();
    const k1 = generateDataKey();
    const k2 = generateDataKey();
    const dir = makeTmpDir();
    const { db, remote } = makeRemote(gh, k1, dir);

    db.putItem('r1', { f: { title: 'V1' }, t: { note: true } });
    await remote.syncAll(db, k1, LOGIN);

    const shard = shardFileName(computeItemShard('r1', 16));
    const shardPath = `${shard}.json`;
    const repo = gh.repos.get(FULL_REPO)!;
    const oldSnapshot = Buffer.from(repo.files.get(shardPath)!.content);

    // 1. 远端文件损坏 → 本地用当前数据覆盖修复
    gh.setFile(FULL_REPO, shardPath, '{corrupt json!!!');
    const rCorrupt = await remote.syncAll(db, k1, LOGIN);
    expect(rCorrupt.every((r) => r.ok)).toBe(true);
    expect(() => JSON.parse(repo.files.get(shardPath)!.content.toString('utf8'))).not.toThrow();

    // 2. 远端回退到旧快照 → 本地新版本合并并推回
    db.putItem('r1', { f: { title: 'V2' } });
    await remote.syncAll(db, k1, LOGIN);
    gh.setFile(FULL_REPO, shardPath, oldSnapshot);
    const rRollback = await remote.syncAll(db, k1, LOGIN);
    expect(rRollback.every((r) => r.ok)).toBe(true);
    expect(db.getItem('r1')?.title).toBe('V2');

    // 3. 远端文件丢失 → 自动重新创建
    gh.deleteFile(FULL_REPO, shardPath);
    const rMissing = await remote.syncAll(db, k1, LOGIN);
    expect(rMissing.every((r) => r.ok)).toBe(true);
    expect(repo.files.has(shardPath)).toBe(true);

    // 4. 远端换成另一把密钥加密的文件 → 报 kid 不一致且绝不覆盖远端
    const foreignEnv = encryptRemoteEnvelope(k2, shard, { schema: 2, items: [] });
    const foreignRaw = JSON.stringify(foreignEnv);
    gh.setFile(FULL_REPO, shardPath, foreignRaw);
    const rKid = await remote.syncAll(db, k1, LOGIN);
    const shardKid = rKid.find((r) => r.file === shard);
    expect(shardKid?.ok).toBe(false);
    expect(shardKid?.error).toMatch(/密钥|不一致/);
    expect(repo.files.get(shardPath)!.content.toString('utf8')).toBe(foreignRaw);
  });

  it('仓库被删后自动重建；仓库为公开仓库时立即中止；单文件超 900KB 拒绝推送', async () => {
    const gh = new FakeVaultGitHub();
    const key = generateDataKey();
    const dir = makeTmpDir();
    const { db, remote } = makeRemote(gh, key, dir);

    db.putItem('x1', { f: { title: 'Init' }, t: { note: true } });
    await remote.syncAll(db, key, LOGIN);
    expect(gh.repos.has(FULL_REPO)).toBe(true);

    // 仓库被删 → 同步时自动重建私有仓库并推回全量数据
    gh.deleteRepo(FULL_REPO);
    const rRebuilt = await remote.syncAll(db, key, LOGIN);
    expect(rRebuilt.every((r) => r.ok)).toBe(true);
    expect(gh.repos.get(FULL_REPO)?.private).toBe(true);

    // 仓库变成公开 → 拒绝同步
    gh.repos.get(FULL_REPO)!.private = false;
    await expect(remote.syncAll(db, key, LOGIN)).rejects.toThrow(/公开/);
    gh.repos.get(FULL_REPO)!.private = true;

    // 单个分片超过 900KB → 拒绝推送该分片
    const hugeNote = 'A'.repeat(VAULT_MAX_FILE_BYTES + 10_000);
    db.putItem('x1', { f: { note: hugeNote } });
    const rBig = await remote.syncAll(db, key, LOGIN);
    const bigFail = rBig.find((r) => !r.ok);
    expect(bigFail?.error).toMatch(/900 KB|限制/);
  });

  it('连续同步失败满 24 小时：notify:true 仅在首次满足时广播一次，恢复后清门闩可再次触发', async () => {
    const gh = new FakeVaultGitHub();
    const dir = makeTmpDir();
    const keystore = new MemoryVaultKeystore();
    let nowMs = Date.parse('2026-12-01T00:00:00Z');
    const events: VaultChangedEvent[] = [];

    let failGitHub = false;
    const wrappedFetch: typeof globalThis.fetch = async (input, init) => {
      if (failGitHub) {
        throw new Error('network down');
      }
      return gh.fetch(input, init);
    };

    const svc = new VaultService({
      dir: () => dir,
      keystore,
      fetch: wrappedFetch,
      getToken: async () => 'fake-token',
      now: () => new Date(nowMs),
      broadcast: (e) => events.push(e),
      debounceMs: 60_000,
      intervalMs: 60 * 60 * 1000,
      snapshotIntervalMs: 60 * 60 * 1000,
      autoDiscover: false,
    });
    cleanups.push(() => svc.dispose());

    await svc.setupBegin();
    await svc.setupConfirm(true);

    // 开始连续失败
    failGitHub = true;
    events.length = 0;
    await svc.syncNow();
    expect(events.some((e) => e.notify)).toBe(false);

    // 过 23 小时：未满 24h，不告警
    nowMs += 23 * 60 * 60 * 1000;
    events.length = 0;
    await svc.syncNow();
    expect(events.some((e) => e.alert)).toBe(false);
    expect(events.some((e) => e.notify)).toBe(false);

    // 过 25 小时：首次满足 24h，广播 alert:true + notify:true
    nowMs += 2 * 60 * 60 * 1000;
    events.length = 0;
    await svc.syncNow();
    expect(events.filter((e) => e.notify === true).length).toBe(1);
    expect(events.find((e) => e.notify === true)?.alert).toBe(true);

    // 同一次连续失败再次同步：alert 仍为 true，但不再带 notify
    nowMs += 60 * 60 * 1000;
    events.length = 0;
    await svc.syncNow();
    expect(events.some((e) => e.alert === true)).toBe(true);
    expect(events.some((e) => e.notify === true)).toBe(false);

    // 恢复成功：清门闩
    failGitHub = false;
    nowMs += 60 * 60 * 1000;
    events.length = 0;
    await svc.syncNow();
    expect(svc.getStatus().alert).toBe(false);

    // 新一轮连续失败满 24h：再次只触发一次 notify:true
    failGitHub = true;
    await svc.syncNow();
    nowMs += 25 * 60 * 60 * 1000;
    events.length = 0;
    await svc.syncNow();
    expect(events.filter((e) => e.notify === true).length).toBe(1);
  });
});
