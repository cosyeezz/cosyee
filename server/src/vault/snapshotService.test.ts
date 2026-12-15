import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  SnapshotCreateResult,
  SnapshotDestinationCheck,
  SnapshotDrillResult,
  SnapshotRecord,
  SnapshotRestoreCompleteResult,
  SnapshotRestorePreview,
  SnapshotRestoreResult,
  SnapshotRestoreRollbackResult,
  SnapshotStatusResponse,
} from '../../../shared/src/snapshot.js';
import { computeKid, encodeRecoveryCode, generateDataKey } from './crypto.js';
import { VaultDb } from './db.js';
import { MemoryVaultKeystore } from './keystore.js';
import { VaultService } from './service.js';
import type { SnapshotVaultLike, VaultRestorePauseOptions, VaultRestoreReopenOptions } from './snapshotContract.js';
import { deriveSnapshotBackupKey, encryptSnapshotFile, parseSnapshotManifest, sha256Hex } from './snapshotCrypto.js';
import {
  DirectorySnapshotStore,
  selectSnapshotsToPrune,
  type SnapshotRemoteStore,
} from './snapshotRemote.js';
import { createSnapshotService, verifySqliteSnapshot } from './snapshotService.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cosyee-snap-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  }
});

/** 内存型假远端，支持故障注入（断传、回读篡改、缺块、容量限制） */
class FakeRemoteStore implements SnapshotRemoteStore {
  readonly kind = 'custom' as const;
  readonly location = 'fake-remote://snapshots';
  readonly chunks = new Map<string, Buffer>();
  readonly manifests = new Map<string, Buffer>();
  readonly completes = new Map<string, Buffer>();
  indexRaw: Buffer | null = null;

  failNextPutChunk = false;
  corruptReadBackChunkIndex: number | null = null;
  destinationOk = true;
  destinationError?: string;

  private chunkKey(deviceId: string, snapshotId: string, index: number): string {
    return `${deviceId}/${snapshotId}/${index}`;
  }

  private snapKey(deviceId: string, snapshotId: string): string {
    return `${deviceId}/${snapshotId}`;
  }

  async verifyDestination(): Promise<SnapshotDestinationCheck> {
    return {
      ok: this.destinationOk,
      kind: 'custom',
      target: this.location,
      writable: this.destinationOk,
      supportsRetention: this.destinationOk,
      ...(this.destinationError ? { error: this.destinationError } : {}),
    };
  }

  async putChunk(deviceId: string, snapshotId: string, index: number, data: Buffer): Promise<void> {
    if (this.failNextPutChunk) {
      this.failNextPutChunk = false;
      throw new Error('模拟远端分块上传中断');
    }
    this.chunks.set(this.chunkKey(deviceId, snapshotId, index), Buffer.from(data));
  }

  async getChunk(deviceId: string, snapshotId: string, index: number): Promise<Buffer | null> {
    const buf = this.chunks.get(this.chunkKey(deviceId, snapshotId, index));
    if (!buf) return null;
    if (this.corruptReadBackChunkIndex === index) {
      const bad = Buffer.from(buf);
      bad[bad.length - 1] = bad[bad.length - 1]! ^ 0xff;
      return bad;
    }
    return Buffer.from(buf);
  }

  async putManifest(deviceId: string, snapshotId: string, raw: Buffer): Promise<void> {
    this.manifests.set(this.snapKey(deviceId, snapshotId), Buffer.from(raw));
  }

  async getManifest(deviceId: string, snapshotId: string): Promise<Buffer | null> {
    const buf = this.manifests.get(this.snapKey(deviceId, snapshotId));
    return buf ? Buffer.from(buf) : null;
  }

  async putComplete(deviceId: string, snapshotId: string, raw: Buffer): Promise<void> {
    this.completes.set(this.snapKey(deviceId, snapshotId), Buffer.from(raw));
  }

  async getComplete(deviceId: string, snapshotId: string): Promise<Buffer | null> {
    const buf = this.completes.get(this.snapKey(deviceId, snapshotId));
    return buf ? Buffer.from(buf) : null;
  }

  async listDevices(): Promise<string[]> {
    const devs = new Set<string>();
    for (const k of this.manifests.keys()) devs.add(k.split('/')[0]!);
    for (const k of this.chunks.keys()) devs.add(k.split('/')[0]!);
    return [...devs].sort();
  }

  async listSnapshotIds(deviceId: string): Promise<string[]> {
    const ids = new Set<string>();
    const prefix = `${deviceId}/`;
    for (const k of this.manifests.keys()) {
      if (k.startsWith(prefix)) ids.add(k.slice(prefix.length));
    }
    for (const k of this.chunks.keys()) {
      if (k.startsWith(prefix)) ids.add(k.slice(prefix.length).split('/')[0]!);
    }
    return [...ids].sort();
  }

  async deleteSnapshot(deviceId: string, snapshotId: string): Promise<void> {
    const sk = this.snapKey(deviceId, snapshotId);
    this.manifests.delete(sk);
    this.completes.delete(sk);
    const prefix = `${sk}/`;
    for (const k of [...this.chunks.keys()]) {
      if (k.startsWith(prefix)) this.chunks.delete(k);
    }
  }

  async putIndex(raw: Buffer): Promise<void> {
    this.indexRaw = Buffer.from(raw);
  }

  async getIndex(): Promise<Buffer | null> {
    return this.indexRaw ? Buffer.from(this.indexRaw) : null;
  }
}

/** 模拟实现了 VaultRestoreHost 契约的测试宿主 */
function createTestVaultHost(opts: {
  vaultDir: string;
  key: Buffer;
  deviceId: string;
  now?: () => Date;
  failReopen?: boolean;
}) {
  const dbPath = path.join(opts.vaultDir, 'vault.db');
  const nowFn = opts.now ?? (() => new Date('2026-12-15T08:00:00.000Z'));
  let db: VaultDb | null = new VaultDb({
    dbPath,
    key: opts.key,
    deviceId: opts.deviceId,
    now: nowFn,
  });
  let currentKey = Buffer.from(opts.key);
  let locked = false;
  let syncPaused = false;
  let failReopen = Boolean(opts.failReopen);

  const events: string[] = [];
  let lastReopenOpts: VaultRestoreReopenOptions | null = null;
  let lastResolution: { mode: string; itemIds?: string[] } | null = null;

  const host: SnapshotVaultLike = {
    get databaseForSnapshot() {
      return db && !db.isClosed ? db : null;
    },
    isEnabled: () => db !== null && !db.isClosed,
    isLocked: () => locked,
    getDeviceId: () => db?.deviceId ?? opts.deviceId,
    getStatus: () => ({ lastSyncAt: '2026-12-15T07:30:00.000Z' }),
    getSnapshotContext: () => ({
      vaultDir: opts.vaultDir,
      dbPath,
      deviceId: db?.deviceId ?? opts.deviceId,
      dataKey: Buffer.from(currentKey),
      kid: computeKid(currentKey),
      lastSyncAt: '2026-12-15T07:30:00.000Z',
    }),
    pauseForRestore: async (p: VaultRestorePauseOptions) => {
      events.push(`pause:${p.reason}`);
      syncPaused = true;
      db?.close();
      db = null;
    },
    reopenAfterRestore: async (r: VaultRestoreReopenOptions) => {
      events.push(`reopen:${r.targetDeviceId}`);
      lastReopenOpts = r;
      if (failReopen) {
        throw new Error('模拟恢复重开失败');
      }
      if (r.key) currentKey = Buffer.from(r.key);
      db = new VaultDb({
        dbPath,
        key: currentKey,
        deviceId: r.targetDeviceId,
        now: nowFn,
      });
      syncPaused = Boolean(r.keepSyncPaused);
    },
    resumeAfterRestore: async (r) => {
      events.push(`resume:sync=${Boolean(r?.triggerSync)}`);
      syncPaused = false;
    },
    abortRestore: async (abortOpts) => {
      events.push('abort');
      if (abortOpts?.restoreKey) {
        currentKey = Buffer.from(abortOpts.restoreKey);
      }
      db?.close();
      db = new VaultDb({
        dbPath,
        key: currentKey,
        deviceId: opts.deviceId,
        now: nowFn,
      });
      syncPaused = false;
    },
    previewRemoteDiff: async () => ({
      localOnlyItems: 1,
      remoteOnlyItems: 2,
      modifiedItems: 1,
      checkedAt: nowFn().toISOString(),
    }),
    applyRestoreResolution: async (res) => {
      lastResolution = res;
      return { promotedCount: res.mode === 'promote_selected' ? (res.itemIds?.length ?? 0) : 0 };
    },
  };

  return {
    host,
    dbPath,
    getDb: () => db,
    setLocked: (v: boolean) => {
      locked = v;
    },
    setFailReopen: (v: boolean) => {
      failReopen = v;
    },
    isSyncPaused: () => syncPaused,
    events,
    getLastReopenOpts: () => lastReopenOpts,
    getLastResolution: () => lastResolution,
    close: () => {
      db?.close();
      db = null;
    },
  };
}

describe('整库加密快照与灾难恢复', () => {
  it('默认仅本地模式；启用远端前必须确认本机字段说明且核验目标位置', async () => {
    const dir = makeTempDir('config');
    const key = generateDataKey();
    const { host, close } = createTestVaultHost({ vaultDir: dir, key, deviceId: 'deva0001' });
    const fakeRemote = new FakeRemoteStore();

    try {
      const svc = createSnapshotService(host, {
        scheduleIntervalMs: 0,
        createRemoteStore: (cfg) => (cfg.kind === 'custom' ? fakeRemote : null),
      });

      const status = (await svc.request({ action: 'status' })) as SnapshotStatusResponse;
      expect(status.mode).toBe('local_only');
      expect(status.modeLabel).toBe('仅本地');
      expect(status.config.remote.enabled).toBe(false);
      expect(status.lastShardSyncAt).toBe('2026-12-15T07:30:00.000Z');
      expect(status.scopeNotice).toContain('本机字段');

      // 未确认本机字段随密文上传 -> 拒绝
      await expect(
        svc.request({
          action: 'config.update',
          config: { remote: { enabled: true, kind: 'custom', target: 'fake-remote://snapshots' } },
        }),
      ).rejects.toThrow(/本机字段/);

      // 目标核验失败 -> 拒绝
      fakeRemote.destinationOk = false;
      fakeRemote.destinationError = '目标无写入权限';
      await expect(
        svc.request({
          action: 'config.update',
          config: {
            remote: {
              enabled: true,
              kind: 'custom',
              target: 'fake-remote://snapshots',
              acknowledgedLocalFieldsUpload: true,
            },
          },
        }),
      ).rejects.toThrow(/目标无写入权限/);

      // 核验通过后允许启用
      fakeRemote.destinationOk = true;
      fakeRemote.destinationError = undefined;
      const updated = (await svc.request({
        action: 'config.update',
        config: {
          remote: {
            enabled: true,
            kind: 'custom',
            target: 'fake-remote://snapshots',
            acknowledgedLocalFieldsUpload: true,
          },
        },
      })) as { config: SnapshotStatusResponse['config']; notice?: string };

      expect(updated.config.remote.enabled).toBe(true);
      expect(updated.notice).toContain('本机字段');

      const statusAfter = (await svc.request({ action: 'status' })) as SnapshotStatusResponse;
      expect(statusAfter.mode).toBe('remote_enabled');
      expect(statusAfter.modeLabel).not.toBe('仅本地');
    } finally {
      close();
    }
  });

  it('按用途派生独立备份密钥、分块加密回读校验，远端失败不阻断本地快照且中断版本不列为可恢复', async () => {
    const dir = makeTempDir('create');
    const key = generateDataKey();
    const { host, getDb, close } = createTestVaultHost({ vaultDir: dir, key, deviceId: 'deva0001' });
    const fakeRemote = new FakeRemoteStore();

    try {
      const db = getDb()!;
      db.putItem(
        'acc-1',
        {
          t: { account: 1 },
          f: { title: 'GitHub Main' },
          p: { url: 'https://github.com', username: 'alice@example.com' },
        },
        {
          secrets: { password: 'super-secret-password-999' },
          local: { status: 'in', profile: 'Profile 1', confirmedAt: 1700000000000 },
        },
      );

      const derived = deriveSnapshotBackupKey(key, 'snap-test-1');
      expect(derived.equals(key)).toBe(false);
      expect(derived.equals(deriveSnapshotBackupKey(key, 'snap-test-2'))).toBe(false);

      const svc = createSnapshotService(host, {
        scheduleIntervalMs: 0,
        chunkSize: 4096,
        createRemoteStore: (cfg) => (cfg.kind === 'custom' ? fakeRemote : null),
      });

      await svc.request({
        action: 'config.update',
        config: {
          remote: {
            enabled: true,
            kind: 'custom',
            target: 'fake-remote://snapshots',
            acknowledgedLocalFieldsUpload: true,
          },
        },
      });

      // 注入远端上传中断：本地快照仍成功，远端记录失败，且远端未发布完成标记
      fakeRemote.failNextPutChunk = true;
      const failRes = (await svc.request({ action: 'create', label: 'interrupted' })) as SnapshotCreateResult;
      expect(failRes.ok).toBe(true);
      expect(failRes.local.chunkCount).toBeGreaterThan(1);
      expect(failRes.remote).toBeUndefined();
      expect(failRes.remoteError).toContain('中断');

      // 注入远端回读损坏：同样不发布完成标记
      fakeRemote.corruptReadBackChunkIndex = 0;
      const corruptUpload = (await svc.request({ action: 'create', label: 'corrupt-readback' })) as SnapshotCreateResult;
      expect(corruptUpload.remote).toBeUndefined();
      expect(corruptUpload.remoteError).toContain('回读校验失败');
      fakeRemote.corruptReadBackChunkIndex = null;

      // 中断版本不列为远端可恢复快照
      const remoteListBefore = (await svc.request({ action: 'list', source: 'remote' })) as {
        snapshots: SnapshotRecord[];
        incompleteCount: number;
      };
      expect(remoteListBefore.snapshots.length).toBe(0);
      expect(remoteListBefore.incompleteCount).toBeGreaterThanOrEqual(1);

      // 正常上传
      const okRes = (await svc.request({ action: 'create', label: 'healthy' })) as SnapshotCreateResult;
      expect(okRes.remote).toBeDefined();
      expect(okRes.remoteError).toBeUndefined();

      // 确认远端密文和索引中不含明文密码和原始密钥
      const keyHex = key.toString('hex');
      for (const buf of [
        ...fakeRemote.chunks.values(),
        ...fakeRemote.manifests.values(),
        ...fakeRemote.completes.values(),
        ...(fakeRemote.indexRaw ? [fakeRemote.indexRaw] : []),
      ]) {
        const text = buf.toString('utf8');
        expect(text).not.toContain('super-secret-password-999');
        expect(text).not.toContain(keyHex);
      }
    } finally {
      close();
    }
  });

  it('保留策略：每设备保留 7 日 + 4 周版本，至少保留 1 个最新可用版本', () => {
    const records: SnapshotRecord[] = [];
    const baseMs = Date.UTC(2026, 11, 30, 12, 0, 0);
    // 连续 45 天，每天 1 个快照（设备 A）
    for (let i = 0; i < 45; i++) {
      const ts = new Date(baseMs - i * 86_400_000).toISOString();
      records.push({
        snapshotId: `snap-a-${String(i).padStart(2, '0')}`,
        deviceId: 'deva0001',
        createdAt: ts,
        formatVersion: 1,
        schemaVersion: 2,
        kid: '0123456789abcdef',
        plainBytes: 1024,
        encryptedBytes: 1200,
        chunkCount: 1,
        source: 'remote',
        location: 'fake',
        includesLocalFields: true,
      });
    }
    // 设备 B 只有 1 个快照
    records.push({
      snapshotId: 'snap-b-only',
      deviceId: 'devb0002',
      createdAt: new Date(baseMs - 40 * 86_400_000).toISOString(),
      formatVersion: 1,
      schemaVersion: 2,
      kid: '0123456789abcdef',
      plainBytes: 1024,
      encryptedBytes: 1200,
      chunkCount: 1,
      source: 'remote',
      location: 'fake',
      includesLocalFields: true,
    });

    const { keep, prune } = selectSnapshotsToPrune(records, { daily: 7, weekly: 4 });
    const keepA = keep.filter((r) => r.deviceId === 'deva0001');
    const keepB = keep.filter((r) => r.deviceId === 'devb0002');

    // 设备 A：7 个日版本 + 覆盖到最近 4 个 ISO 周（部分日版本与周版本重叠，总数在 8..11 之间）
    expect(keepA.length).toBeGreaterThanOrEqual(8);
    expect(keepA.length).toBeLessThanOrEqual(11);
    expect(keepA.some((r) => r.snapshotId === 'snap-a-00')).toBe(true);
    expect(prune.length).toBe(records.length - keep.length);
    // 设备 B：唯一快照必须保留
    expect(keepB.map((r) => r.snapshotId)).toEqual(['snap-b-only']);

    // 即使策略为 0，也至少保留每台设备的最新 1 个可用版本
    const minKeep = selectSnapshotsToPrune(records, { daily: 0, weekly: 0 });
    expect(minKeep.keep.map((r) => r.snapshotId).sort()).toEqual(['snap-a-00', 'snap-b-only']);
  });

  it('另机恢复演练：无原设备仅凭恢复码解密与校验，列出库外缺失依赖', async () => {
    const dirA = makeTempDir('deva0001');
    const dirB = makeTempDir('dev-b-drill');
    const key = generateDataKey();
    const recoveryCode = encodeRecoveryCode(key);
    const fakeRemote = new FakeRemoteStore();

    const hostA = createTestVaultHost({ vaultDir: dirA, key, deviceId: 'deva0001' });
    try {
      const dbA = hostA.getDb()!;
      dbA.putItem(
        'acc-google',
        {
          t: { account: 1 },
          f: { title: 'Google' },
          p: { url: 'https://accounts.google.com', username: 'user@gmail.com' },
        },
        { local: { status: 'in', profile: 'Default' } },
      );
      dbA.putItem(
        'login-rule:google.com',
        {
          t: { login_rule: 1 },
          f: { title: 'Google Rule' },
          p: { siteId: 'google.com' },
        },
        { internal: true },
      );

      const svcA = createSnapshotService(hostA.host, {
        scheduleIntervalMs: 0,
        chunkSize: 4096,
        createRemoteStore: (cfg) => (cfg.kind === 'custom' ? fakeRemote : null),
      });
      await svcA.request({
        action: 'config.update',
        config: {
          remote: {
            enabled: true,
            kind: 'custom',
            target: 'fake-remote://snapshots',
            acknowledgedLocalFieldsUpload: true,
          },
        },
      });
      const created = (await svcA.request({ action: 'create' })) as SnapshotCreateResult;
      const snapshotId = created.remote!.snapshotId;

      // 另机 B：完全没有本地数据库与密钥库，只配置了远端与恢复码
      const emptyVaultB: SnapshotVaultLike = {
        databaseForSnapshot: null,
        isEnabled: () => false,
        getDeviceId: () => null,
        getStatus: () => ({}),
      };
      const svcB = createSnapshotService(emptyVaultB, {
        scheduleIntervalMs: 0,
        vaultDir: () => dirB,
        createRemoteStore: () => fakeRemote,
      });

      const drill = (await svcB.request({
        action: 'drill',
        snapshotId,
        source: 'remote',
        deviceId: 'deva0001',
        recoveryCode,
      })) as SnapshotDrillResult;

      expect(drill.ok).toBe(true);
      expect(drill.decrypted).toBe(true);
      expect(drill.integrityOk).toBe(true);
      expect(drill.schemaVersion).toBe(2);
      expect(drill.counts?.items).toBe(2);
      expect(drill.counts?.accounts).toBe(1);
      expect(drill.counts?.rules).toBe(1);
      expect(drill.missingExternalDeps.map((d) => d.id)).toEqual([
        'recovery_code',
        'device_keystore',
        'browser_profiles',
        'external_files',
      ]);
      // 演练不会在 B 机生成 vault.db
      expect(fs.existsSync(path.join(dirB, 'vault.db'))).toBe(false);
    } finally {
      hostA.close();
    }
  });

  it('错误密钥、损坏分块、篡改清单、缺块或版本不兼容均失败且绝不改变原库', async () => {
    const dir = makeTempDir('faults');
    const key = generateDataKey();
    const wrongRecovery = encodeRecoveryCode(generateDataKey());
    const fakeRemote = new FakeRemoteStore();

    const { host, getDb, dbPath, close } = createTestVaultHost({ vaultDir: dir, key, deviceId: 'deva0001' });
    try {
      const db = getDb()!;
      db.putItem('orig-item', {
        t: { account: 1 },
        f: { title: 'Original' },
        p: { url: 'https://example.com', username: 'keep-me' },
      });

      const svc = createSnapshotService(host, {
        scheduleIntervalMs: 0,
        chunkSize: 4096,
        createRemoteStore: (cfg) => (cfg.kind === 'custom' ? fakeRemote : null),
      });
      await svc.request({
        action: 'config.update',
        config: {
          remote: {
            enabled: true,
            kind: 'custom',
            target: 'fake-remote://snapshots',
            acknowledgedLocalFieldsUpload: true,
          },
        },
      });
      const created = (await svc.request({ action: 'create' })) as SnapshotCreateResult;
      const snapId = created.remote!.snapshotId;

      const origItemBefore = getDb()!.getItem('orig-item');
      expect(origItemBefore?.title).toBe('Original');

      const issueToken = async () => {
        const pv = (await svc.request({
          action: 'preview',
          snapshotId: snapId,
          source: 'remote',
        })) as SnapshotRestorePreview;
        return pv.previewToken;
      };

      // 1. 错误密钥（预检与执行均拒绝）
      await expect(
        svc.request({
          action: 'preview',
          snapshotId: snapId,
          source: 'remote',
          recoveryCode: wrongRecovery,
        }),
      ).rejects.toThrow(/密钥/);
      const tokenForWrongKey = await issueToken();
      await expect(
        svc.request({
          action: 'restore',
          snapshotId: snapId,
          source: 'remote',
          recoveryCode: wrongRecovery,
          previewToken: tokenForWrongKey,
          confirm: true,
        }),
      ).rejects.toThrow(/密钥/);

      // 2. 损坏分块（即便持有预检令牌，执行时二次校验仍拦截）
      const tokenForTamper = await issueToken();
      const chunk0Key = `deva0001/${snapId}/0`;
      const savedChunk0 = Buffer.from(fakeRemote.chunks.get(chunk0Key)!);
      const tamperedChunk0 = Buffer.from(savedChunk0);
      tamperedChunk0[tamperedChunk0.length - 1] = tamperedChunk0[tamperedChunk0.length - 1]! ^ 0xaa;
      fakeRemote.chunks.set(chunk0Key, tamperedChunk0);
      await expect(
        svc.request({
          action: 'restore',
          snapshotId: snapId,
          source: 'remote',
          previewToken: tokenForTamper,
          confirm: true,
        }),
      ).rejects.toThrow(/哈希|校验|解密/);
      fakeRemote.chunks.set(chunk0Key, savedChunk0);

      // 3. 缺块
      const tokenForMissing = await issueToken();
      fakeRemote.chunks.delete(chunk0Key);
      await expect(
        svc.request({
          action: 'restore',
          snapshotId: snapId,
          source: 'remote',
          previewToken: tokenForMissing,
          confirm: true,
        }),
      ).rejects.toThrow(/缺少分块/);
      fakeRemote.chunks.set(chunk0Key, savedChunk0);

      // 4. 不兼容的快照格式版本（同时同步更新 complete.json 的 manifestSha256 以测试解析层拦截）
      const tokenForVersion = await issueToken();
      const sk = `deva0001/${snapId}`;
      const savedManifest = Buffer.from(fakeRemote.manifests.get(sk)!);
      const savedComplete = Buffer.from(fakeRemote.completes.get(sk)!);
      const badVersionManifest = Buffer.from(
        JSON.stringify({ ...parseSnapshotManifest(savedManifest), formatVersion: 99 }),
        'utf8',
      );
      const badComplete = Buffer.from(
        JSON.stringify({
          ...JSON.parse(savedComplete.toString('utf8')),
          manifestSha256: sha256Hex(badVersionManifest),
        }),
        'utf8',
      );
      fakeRemote.manifests.set(sk, badVersionManifest);
      fakeRemote.completes.set(sk, badComplete);
      await expect(
        svc.request({
          action: 'restore',
          snapshotId: snapId,
          source: 'remote',
          previewToken: tokenForVersion,
          confirm: true,
        }),
      ).rejects.toThrow(/不支持的快照格式版本/);
      fakeRemote.manifests.set(sk, savedManifest);
      fakeRemote.completes.set(sk, savedComplete);

      // 5. 不兼容的 SQLite schema 版本（schema=99）
      const badDbDir = makeTempDir('bad-schema');
      const badDbPath = path.join(badDbDir, 'bad.db');
      const tmpBad = new VaultDb({ dbPath: badDbPath, key, deviceId: 'devbad01' });
      tmpBad.close();
      const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
        DatabaseSync: new (file: string) => { exec(sql: string): void; close(): void };
      };
      const rawBad = new DatabaseSync(badDbPath);
      rawBad.exec("UPDATE meta SET v = '99' WHERE k = 'schema'");
      rawBad.close();
      expect(() => verifySqliteSnapshot(badDbPath, key)).toThrow(/不支持的快照数据库版本/);

      // 验证原库完好无损
      expect(getDb()!.getItem('orig-item')?.title).toBe('Original');
    } finally {
      close();
    }
  });

  it('灾难恢复全流程：跨机恢复保留目标设备身份、重建游标、清除继承在线状态、失败自动回退及离线复核回退/确认', async () => {
    const dirA = makeTempDir('restore-a');
    const dirB = makeTempDir('restore-b');
    const remoteDir = makeTempDir('private-remote');
    const key = generateDataKey();

    const hostA = createTestVaultHost({ vaultDir: dirA, key, deviceId: 'deva0001' });
    const hostB = createTestVaultHost({ vaultDir: dirB, key, deviceId: 'devb0002' });

    try {
      // 设备 A 写入账号与本机在线结论、同步游标
      const dbA = hostA.getDb()!;
      dbA.putItem(
        'acc-restored',
        {
          t: { account: 1 },
          f: { title: 'Restored Account' },
          p: { url: 'https://chat.openai.com', username: 'alice@example.com' },
        },
        { local: { status: 'in', profile: 'DevA-Profile-1', confirmedAt: 1700000000000, manual: true } },
      );
      dbA.markFileSyncOk('types', 'sha-from-dev-a');

      const svcA = createSnapshotService(hostA.host, {
        scheduleIntervalMs: 0,
        chunkSize: 4096,
        allowedRemoteRoots: [remoteDir],
      });
      await svcA.request({
        action: 'config.update',
        config: {
          remote: {
            enabled: true,
            kind: 'directory',
            target: remoteDir,
            acknowledgedLocalFieldsUpload: true,
          },
        },
      });
      const created = (await svcA.request({ action: 'create' })) as SnapshotCreateResult;
      const snapId = created.remote!.snapshotId;

      // 设备 B 写入自己的当前数据
      const dbB = hostB.getDb()!;
      dbB.putItem('acc-b-current', {
        t: { account: 1 },
        f: { title: 'Device B Current' },
        p: { url: 'https://bilibili.com', username: 'bob' },
      });

      const svcB = createSnapshotService(hostB.host, {
        scheduleIntervalMs: 0,
        chunkSize: 4096,
        allowedRemoteRoots: [remoteDir],
      });
      await svcB.request({
        action: 'config.update',
        config: {
          remote: {
            enabled: true,
            kind: 'directory',
            target: remoteDir,
            acknowledgedLocalFieldsUpload: true,
          },
        },
      });

      // 1. 恢复预检
      const preview = (await svcB.request({
        action: 'preview',
        snapshotId: snapId,
        source: 'remote',
        deviceId: 'deva0001',
      })) as SnapshotRestorePreview;
      expect(preview.ok).toBe(true);
      expect(preview.previewToken).toBeTruthy();
      expect(preview.crossDevice).toBe(true);
      expect(preview.counts.snapshot.accounts).toBe(1);
      expect(preview.counts.current?.accounts).toBe(1);
      expect(preview.missingExternalDeps.length).toBe(4);

      // 2. 注入重开失败：必须自动回退回设备 B 原库并保留失败摘要
      hostB.setFailReopen(true);
      await expect(
        svcB.request({
          action: 'restore',
          snapshotId: snapId,
          source: 'remote',
          deviceId: 'deva0001',
          previewToken: preview.previewToken,
          confirm: true,
        }),
      ).rejects.toThrow(/模拟恢复重开失败/);

      expect(hostB.getDb()!.getItem('acc-b-current')?.title).toBe('Device B Current');
      expect(hostB.getDb()!.getItem('acc-restored')).toBeNull();
      const statusAfterFail = (await svcB.request({ action: 'status' })) as SnapshotStatusResponse;
      expect(statusAfterFail.lastError).toContain('已回退原库');

      // 3. 重新预检并正常执行恢复进入离线复核
      hostB.setFailReopen(false);
      const preview2 = (await svcB.request({
        action: 'preview',
        snapshotId: snapId,
        source: 'remote',
        deviceId: 'deva0001',
      })) as SnapshotRestorePreview;
      const restored = (await svcB.request({
        action: 'restore',
        snapshotId: snapId,
        source: 'remote',
        deviceId: 'deva0001',
        previewToken: preview2.previewToken,
        confirm: true,
      })) as SnapshotRestoreResult;

      expect(restored.ok).toBe(true);
      expect(restored.session.phase).toBe('offline_review');
      expect(restored.session.crossDevice).toBe(true);
      expect(restored.session.targetDeviceId).toBe('devb0002');
      expect(restored.session.syncPaused).toBe(true);
      expect(hostB.isSyncPaused()).toBe(true);

      // 验证恢复后：保留目标设备身份 dev-b、同步游标已重建（无自动远端覆盖）、无继承的在线状态/本机映射
      const reopenedDb = hostB.getDb()!;
      expect(reopenedDb.deviceId).toBe('devb0002');
      const restoredItem = reopenedDb.getItem('acc-restored');
      expect(restoredItem?.title).toBe('Restored Account');
      expect(restoredItem?.local).toEqual({});
      const syncFiles = reopenedDb.listSyncFiles();
      expect(syncFiles.every((f) => !f.dirty)).toBe(true);
      expect(hostB.getLastReopenOpts()).toMatchObject({
        targetDeviceId: 'devb0002',
        sourceDeviceId: 'deva0001',
        crossDevice: true,
        resetSyncCursors: true,
        invalidateLocalMappings: true,
        keepSyncPaused: true,
      });

      // 4. 离线复核期间撤销回退 -> 恢复回设备 B 原库
      const rolledBack = (await svcB.request({ action: 'restore.rollback' })) as SnapshotRestoreRollbackResult;
      expect(rolledBack.ok).toBe(true);
      expect(hostB.getDb()!.getItem('acc-b-current')?.title).toBe('Device B Current');
      expect(hostB.getDb()!.getItem('acc-restored')).toBeNull();
      expect(hostB.isSyncPaused()).toBe(false);

      // 5. 再次预检、恢复并完成离线复核（按条目合并并恢复同步）
      const preview3 = (await svcB.request({
        action: 'preview',
        snapshotId: snapId,
        source: 'remote',
        deviceId: 'deva0001',
      })) as SnapshotRestorePreview;
      await svcB.request({
        action: 'restore',
        snapshotId: snapId,
        source: 'remote',
        deviceId: 'deva0001',
        previewToken: preview3.previewToken,
        confirm: true,
      });
      const diffRes = (await svcB.request({ action: 'restore.remoteDiff' })) as {
        diff: { localOnlyItems: number } | null;
      };
      expect(diffRes.diff?.localOnlyItems).toBe(1);

      const completed = (await svcB.request({
        action: 'restore.complete',
        mode: 'merge',
      })) as SnapshotRestoreCompleteResult;
      expect(completed.ok).toBe(true);
      expect(completed.mode).toBe('merge');
      expect(completed.syncResumed).toBe(true);
      expect(hostB.isSyncPaused()).toBe(false);
      expect(hostB.getLastResolution()).toEqual({ mode: 'merge', itemIds: undefined });
    } finally {
      hostA.close();
      hostB.close();
    }
  });

  it('DirectorySnapshotStore 独立核验可写性与容量上限', async () => {
    const dir = makeTempDir('dir-store');
    const store = new DirectorySnapshotStore(dir);
    const okCheck = await store.verifyDestination();
    expect(okCheck.ok).toBe(true);
    expect(okCheck.writable).toBe(true);
    expect(okCheck.supportsRetention).toBe(true);

    const overQuota = await store.verifyDestination({ maxBytes: 10, requiredBytes: 100 });
    expect(overQuota.ok).toBe(false);
    expect(overQuota.error).toContain('容量上限');

    // 验证 encryptSnapshotFile 产物不包含未认证元数据
    const dbDir = makeTempDir('enc-unit');
    const key = generateDataKey();
    const db = new VaultDb({ dbPath: path.join(dbDir, 'vault.db'), key, deviceId: 'devx0003' });
    db.close();
    const bundle = encryptSnapshotFile({
      sqlitePath: path.join(dbDir, 'vault.db'),
      dataKey: key,
      snapshotId: 'snap-enc-1',
      deviceId: 'devx0003',
      createdAt: '2026-12-15T08:00:00.000Z',
      schemaVersion: 2,
    });
    expect(bundle.manifest.manifestMac).toMatch(/^[0-9a-f]{64}$/);
    expect(bundle.manifest.includesLocalFields).toBe(true);
  });

  it('安全加固：强制预检令牌、确认开关、锁定态全部不可用、防任意目录导入与路径穿越', async () => {
    const dir = makeTempDir('hardening');
    const outsideDir = makeTempDir('outside-untrusted');
    const key = generateDataKey();
    let nowMs = Date.parse('2026-12-15T08:00:00.000Z');
    const { host, getDb, setLocked, close } = createTestVaultHost({
      vaultDir: dir,
      key,
      deviceId: 'deva0001',
      now: () => new Date(nowMs),
    });

    try {
      const db = getDb()!;
      db.putItem('acc-keep', {
        t: { account: 1 },
        f: { title: 'Keep Me' },
        p: { url: 'https://example.com', username: 'alice' },
      });

      const svc = createSnapshotService(host, {
        scheduleIntervalMs: 0,
        now: () => new Date(nowMs),
      });

      const created = (await svc.request({ action: 'create' })) as SnapshotCreateResult;
      const snapId = created.local.snapshotId;

      // 1. 未提供 previewToken / 未确认 confirm / 伪造 previewToken 均拒绝
      await expect(
        svc.request({ action: 'restore', snapshotId: snapId, source: 'local', confirm: true }),
      ).rejects.toThrow(/预检/);
      await expect(
        svc.request({
          action: 'restore',
          snapshotId: snapId,
          source: 'local',
          previewToken: 'fake-token',
          confirm: true,
        }),
      ).rejects.toThrow(/预检令牌/);
      const pv = (await svc.request({
        action: 'preview',
        snapshotId: snapId,
        source: 'local',
      })) as SnapshotRestorePreview;
      await expect(
        svc.request({
          action: 'restore',
          snapshotId: snapId,
          source: 'local',
          previewToken: pv.previewToken,
          confirm: false,
        }),
      ).rejects.toThrow(/确认/);

      // 2. 令牌过期（10 分钟 TTL）被拒绝
      nowMs += 11 * 60 * 1000;
      await expect(
        svc.request({
          action: 'restore',
          snapshotId: snapId,
          source: 'local',
          previewToken: pv.previewToken,
          confirm: true,
        }),
      ).rejects.toThrow(/过期/);

      // 3. 令牌单次消费：恢复后再次复用被拒绝
      const pv2 = (await svc.request({
        action: 'preview',
        snapshotId: snapId,
        source: 'local',
      })) as SnapshotRestorePreview;
      await svc.request({
        action: 'restore',
        snapshotId: snapId,
        source: 'local',
        previewToken: pv2.previewToken,
        confirm: true,
      });
      // 离线复核态禁止再次创建快照或发起新恢复
      await expect(svc.request({ action: 'create' })).rejects.toThrow(/离线复核/);
      await svc.request({ action: 'restore.rollback' });
      await expect(
        svc.request({
          action: 'restore',
          snapshotId: snapId,
          source: 'local',
          previewToken: pv2.previewToken,
          confirm: true,
        }),
      ).rejects.toThrow(/预检令牌/);

      // 4. 防止导入任意目录与路径穿越
      await expect(
        svc.request({
          action: 'config.update',
          config: {
            remote: {
              enabled: true,
              kind: 'directory',
              target: outsideDir,
              acknowledgedLocalFieldsUpload: true,
            },
          },
        }),
      ).rejects.toThrow(/白名单/);
      await expect(
        svc.request({
          action: 'config.update',
          config: {
            remote: {
              enabled: true,
              kind: 'directory',
              target: `${dir}/remote-backups/../escape`,
              acknowledgedLocalFieldsUpload: true,
            },
          },
        }),
      ).rejects.toThrow(/路径穿越/);
      await expect(
        svc.request({
          action: 'config.update',
          config: {
            remote: {
              enabled: true,
              kind: 'directory',
              target: path.join(dir, 'encrypted-snapshots'),
              acknowledgedLocalFieldsUpload: true,
            },
          },
        }),
      ).rejects.toThrow(/内部快照目录/);
      await expect(
        svc.request({ action: 'preview', snapshotId: '../evil', source: 'local' }),
      ).rejects.toThrow(/非法/);
      await expect(
        svc.request({ action: 'preview', snapshotId: snapId, source: 'local', deviceId: '../evil' }),
      ).rejects.toThrow(/非法/);

      // 5. 锁定态全部接口不可用（403）
      setLocked(true);
      for (const req of [
        { action: 'status' },
        { action: 'list' },
        { action: 'create' },
        { action: 'preview', snapshotId: snapId, source: 'local' },
        { action: 'drill', snapshotId: snapId, source: 'local' },
        { action: 'config.update', config: { autoDaily: false } },
        { action: 'restore.rollback' },
        { action: 'restore.complete', mode: 'merge' },
      ]) {
        await expect(svc.request(req)).rejects.toThrow(/已锁定/);
      }
      setLocked(false);
    } finally {
      close();
    }
  });

  it('恢复态重启安全：持久化离线复核阻断写入、校验回退文件哈希，跨密钥重启回退需原恢复码', async () => {
    const dirA = makeTempDir('restart-a');
    const dirB = makeTempDir('restart-b');
    const keyA = generateDataKey();
    const keyB = generateDataKey();
    const recoveryA = encodeRecoveryCode(keyA);
    const recoveryB = encodeRecoveryCode(keyB);
    const fakeRemote = new FakeRemoteStore();

    const hostA = createTestVaultHost({ vaultDir: dirA, key: keyA, deviceId: 'deva0001' });
    const hostB = createTestVaultHost({ vaultDir: dirB, key: keyB, deviceId: 'devb0002' });

    try {
      hostA.getDb()!.putItem('acc-from-a', {
        t: { account: 1 },
        f: { title: 'From Key A' },
        p: { url: 'https://a.example', username: 'a' },
      });
      const svcA = createSnapshotService(hostA.host, {
        scheduleIntervalMs: 0,
        createRemoteStore: (cfg) => (cfg.kind === 'custom' ? fakeRemote : null),
      });
      await svcA.request({
        action: 'config.update',
        config: {
          remote: {
            enabled: true,
            kind: 'custom',
            target: 'fake-remote://snapshots',
            acknowledgedLocalFieldsUpload: true,
          },
        },
      });
      const created = (await svcA.request({ action: 'create' })) as SnapshotCreateResult;
      const snapId = created.remote!.snapshotId;

      hostB.getDb()!.putItem('acc-orig-b', {
        t: { account: 1 },
        f: { title: 'Orig Key B' },
        p: { url: 'https://b.example', username: 'b' },
      });
      const svcB1 = createSnapshotService(hostB.host, {
        scheduleIntervalMs: 0,
        createRemoteStore: (cfg) => (cfg.kind === 'custom' ? fakeRemote : null),
      });
      await svcB1.request({
        action: 'config.update',
        config: {
          remote: {
            enabled: true,
            kind: 'custom',
            target: 'fake-remote://snapshots',
            acknowledgedLocalFieldsUpload: true,
          },
        },
      });

      const pv = (await svcB1.request({
        action: 'preview',
        snapshotId: snapId,
        source: 'remote',
        deviceId: 'deva0001',
        recoveryCode: recoveryA,
      })) as SnapshotRestorePreview;
      await svcB1.request({
        action: 'restore',
        snapshotId: snapId,
        source: 'remote',
        deviceId: 'deva0001',
        recoveryCode: recoveryA,
        previewToken: pv.previewToken,
        confirm: true,
      });
      expect(hostB.getDb()!.getItem('acc-from-a')?.title).toBe('From Key A');

      // 模拟进程重启：重新创建 SnapshotService（内存 rollbackKeys 已清空）
      const svcB2 = createSnapshotService(hostB.host, {
        scheduleIntervalMs: 0,
        createRemoteStore: (cfg) => (cfg.kind === 'custom' ? fakeRemote : null),
      });

      // 重启后仍在离线复核态，禁止新建快照
      const st = (await svcB2.request({ action: 'status' })) as SnapshotStatusResponse;
      expect(st.restoreSession?.phase).toBe('offline_review');
      expect(st.restoreSession?.rollbackSha256).toMatch(/^[0-9a-f]{64}$/);
      await expect(svcB2.request({ action: 'create' })).rejects.toThrow(/离线复核/);

      // 篡改 state 文件中的 rollbackPath 指向外部路径 -> 必须拒绝
      const statePath = path.join(dirB, 'snapshots-state.json');
      const savedState = fs.readFileSync(statePath, 'utf8');
      const parsedState = JSON.parse(savedState) as { restoreSession: { rollbackPath: string } };
      const origRollbackPath = parsedState.restoreSession.rollbackPath;
      parsedState.restoreSession.rollbackPath = path.join(dirA, 'vault.db');
      fs.writeFileSync(statePath, JSON.stringify(parsedState), 'utf8');
      await expect(svcB2.request({ action: 'restore.rollback', recoveryCode: recoveryB })).rejects.toThrow(/越界/);
      fs.writeFileSync(statePath, savedState, 'utf8');

      // 异密钥恢复跨重启回退，未提供原恢复码时拒绝；提供原恢复码后成功恢复原库与原密钥
      await expect(svcB2.request({ action: 'restore.rollback' })).rejects.toThrow(/原恢复码/);
      const rb = (await svcB2.request({
        action: 'restore.rollback',
        recoveryCode: recoveryB,
      })) as SnapshotRestoreRollbackResult;
      expect(rb.ok).toBe(true);
      expect(hostB.getDb()!.getItem('acc-orig-b')?.title).toBe('Orig Key B');
      expect(hostB.getDb()!.getItem('acc-from-a')).toBeNull();
      const stAfterRb = (await svcB2.request({ action: 'status' })) as SnapshotStatusResponse;
      expect(stAfterRb.restoreSession?.phase).toBe('rolled_back');
      expect(fs.existsSync(origRollbackPath)).toBe(true);
    } finally {
      hostA.close();
      hostB.close();
    }
  });

  describe('真实 VaultService 集成演练（临时目录 + MemoryVaultKeystore）', () => {
    it('同密钥快照切换：保留目标设备身份、清空游标与本机映射、完成复核恢复读写，且切换前失败自动回退保留 WAL 数据', async () => {
      const dirA = makeTempDir('real-vault-a');
      const dirB = makeTempDir('real-vault-b');
      const remoteDir = makeTempDir('real-vault-remote');
      const key = generateDataKey();

      const vaultA = new VaultService({
        dir: () => dirA,
        keystore: new MemoryVaultKeystore(key),
        autoDiscover: false,
        intervalMs: 0,
        snapshotIntervalMs: 0,
        deviceId: 'deva0001',
      });
      const vaultB = new VaultService({
        dir: () => dirB,
        keystore: new MemoryVaultKeystore(key),
        autoDiscover: false,
        intervalMs: 0,
        snapshotIntervalMs: 0,
        deviceId: 'devb0002',
      });

      await vaultA.start();
      await vaultB.start();
      // 复核完成会显式触发同步，autoDiscover 只关闭启动探测。
      const sync = vi.spyOn(vaultB, 'syncNow').mockImplementation(async () => vaultB.getStatus());
      try {
        // Vault A 在 WAL 中写入含本机登录态的条目及同步游标
        vaultA.databaseForSnapshot!.putItem(
          'acc-real-a',
          {
            t: { account: 1 },
            f: { title: 'Real Vault A Account' },
            p: { url: 'https://github.com', username: 'alice' },
          },
          { local: { status: 'in', profile: 'Profile A', confirmedAt: 1700000000000 } },
        );
        vaultA.databaseForSnapshot!.markFileSyncOk('types', 'sha-real-a');

        const svcA = createSnapshotService(vaultA, {
          scheduleIntervalMs: 0,
          chunkSize: 4096,
          allowedRemoteRoots: [remoteDir],
        });
        await svcA.request({
          action: 'config.update',
          config: {
            remote: {
              enabled: true,
              kind: 'directory',
              target: remoteDir,
              acknowledgedLocalFieldsUpload: true,
            },
          },
        });
        const created = (await svcA.request({ action: 'create' })) as SnapshotCreateResult;
        const snapId = created.remote!.snapshotId;

        // Vault B 在 WAL 中写入最新条目（未手动 checkpoint）
        vaultB.databaseForSnapshot!.putItem('acc-real-b-wal', {
          t: { account: 1 },
          f: { title: 'Real Vault B WAL Entry' },
          p: { url: 'https://example.org', username: 'bob' },
        });

        // 1. 注入切换前故障：验证自动回退能完整恢复 Vault B 原库及 WAL 数据
        let failOnce = true;
        const svcB = createSnapshotService(vaultB, {
          scheduleIntervalMs: 0,
          chunkSize: 4096,
          allowedRemoteRoots: [remoteDir],
          beforeSwapHook: () => {
            if (failOnce) {
              failOnce = false;
              throw new Error('模拟切换前磁盘故障');
            }
          },
        });
        await svcB.request({
          action: 'config.update',
          config: {
            remote: {
              enabled: true,
              kind: 'directory',
              target: remoteDir,
              acknowledgedLocalFieldsUpload: true,
            },
          },
        });

        const pv1 = (await svcB.request({
          action: 'preview',
          snapshotId: snapId,
          source: 'remote',
          deviceId: 'deva0001',
        })) as SnapshotRestorePreview;
        await expect(
          svcB.request({
            action: 'restore',
            snapshotId: snapId,
            source: 'remote',
            deviceId: 'deva0001',
            previewToken: pv1.previewToken,
            confirm: true,
          }),
        ).rejects.toThrow(/模拟切换前磁盘故障/);

        // 自动回退后，Vault B 原库与 WAL 中条目完好无损
        expect(vaultB.isEnabled()).toBe(true);
        expect(vaultB.databaseForSnapshot!.getItem('acc-real-b-wal')?.title).toBe('Real Vault B WAL Entry');
        expect(vaultB.databaseForSnapshot!.getItem('acc-real-a')).toBeNull();

        // 2. 正常执行同密钥切换并完成离线复核
        const pv2 = (await svcB.request({
          action: 'preview',
          snapshotId: snapId,
          source: 'remote',
          deviceId: 'deva0001',
        })) as SnapshotRestorePreview;
        const restored = (await svcB.request({
          action: 'restore',
          snapshotId: snapId,
          source: 'remote',
          deviceId: 'deva0001',
          previewToken: pv2.previewToken,
          confirm: true,
        })) as SnapshotRestoreResult;
        expect(restored.ok).toBe(true);
        expect(restored.session.phase).toBe('offline_review');
        expect(vaultB.getDeviceId()).toBe('devb0002');
        const restoredItem = vaultB.databaseForSnapshot!.getItem('acc-real-a');
        expect(restoredItem?.title).toBe('Real Vault A Account');
        expect(restoredItem?.local).toEqual({});
        expect(vaultB.databaseForSnapshot!.listSyncFiles().every((f) => !f.dirty)).toBe(true);

        // 未先执行只读差异预览前，不允许直接确认完成恢复
        await expect(
          svcB.request({
            action: 'restore.complete',
            mode: 'merge',
          }),
        ).rejects.toThrow(/差异预览/);

        // 执行只读差异预览成功后再确认完成恢复
        const realDiff = (await svcB.request({ action: 'restore.remoteDiff' })) as {
          diff: { localOnlyItems: number; remoteOnlyItems: number; modifiedItems: number; checkedAt: string } | null;
        };
        expect(realDiff.diff).not.toBeNull();

        const done = (await svcB.request({
          action: 'restore.complete',
          mode: 'merge',
        })) as SnapshotRestoreCompleteResult;
        expect(done.ok).toBe(true);
        expect(sync).toHaveBeenCalledTimes(1);
        // 复核完成后 Vault B 可正常继续写入
        vaultB.databaseForSnapshot!.putItem('acc-after-complete', {
          t: { account: 1 },
          f: { title: 'Post Restore Write' },
          p: { url: 'https://post.example', username: 'carol' },
        });
        expect(vaultB.databaseForSnapshot!.getItem('acc-after-complete')?.title).toBe('Post Restore Write');
      } finally {
        vaultA.dispose();
        vaultB.dispose();
      }
    });

    it('真实 VaultService 异密钥切换、离线手动回退、重启后保持离线复核及重开失败自动恢复原密钥', async () => {
      const dirA = makeTempDir('real-bug-a');
      const dirB = makeTempDir('real-bug-b');
      const remoteDir = makeTempDir('real-bug-remote');
      const keyOld = generateDataKey();
      const keyNew = generateDataKey();
      const recoveryOld = encodeRecoveryCode(keyOld);
      const recoveryNew = encodeRecoveryCode(keyNew);

      const ksA = new MemoryVaultKeystore(keyNew);
      const ksB = new MemoryVaultKeystore(keyOld);
      const vaultA = new VaultService({
        dir: () => dirA,
        keystore: ksA,
        autoDiscover: false,
        intervalMs: 0,
        snapshotIntervalMs: 0,
        deviceId: 'deva0001',
      });
      const vaultB = new VaultService({
        dir: () => dirB,
        keystore: ksB,
        autoDiscover: false,
        intervalMs: 0,
        snapshotIntervalMs: 0,
        deviceId: 'devb0002',
      });
      let vaultB2: VaultService | null = null;

      await vaultA.start();
      await vaultB.start();
      try {
        vaultA.databaseForSnapshot!.putItem('acc-new', {
          t: { account: 1 },
          f: { title: 'New Key Item' },
          p: { url: 'https://new.example', username: 'new' },
        });
        const svcA = createSnapshotService(vaultA, {
          scheduleIntervalMs: 0,
          allowedRemoteRoots: [remoteDir],
        });
        await svcA.request({
          action: 'config.update',
          config: {
            remote: {
              enabled: true,
              kind: 'directory',
              target: remoteDir,
              acknowledgedLocalFieldsUpload: true,
            },
          },
        });
        const created = (await svcA.request({ action: 'create' })) as SnapshotCreateResult;
        const snapId = created.remote!.snapshotId;

        vaultB.databaseForSnapshot!.putItem('acc-old', {
          t: { account: 1 },
          f: { title: 'Old Key Item' },
          p: { url: 'https://old.example', username: 'old' },
        });
        const svcB = createSnapshotService(vaultB, {
          scheduleIntervalMs: 0,
          allowedRemoteRoots: [remoteDir],
        });
        await svcB.request({
          action: 'config.update',
          config: {
            remote: {
              enabled: true,
              kind: 'directory',
              target: remoteDir,
              acknowledgedLocalFieldsUpload: true,
            },
          },
        });

        // 1. 异密钥切换到 offline_review 后直接离线手动回退：原库与原密钥均完整恢复
        const pv = (await svcB.request({
          action: 'preview',
          snapshotId: snapId,
          source: 'remote',
          deviceId: 'deva0001',
          recoveryCode: recoveryNew,
        })) as SnapshotRestorePreview;
        await svcB.request({
          action: 'restore',
          snapshotId: snapId,
          source: 'remote',
          deviceId: 'deva0001',
          recoveryCode: recoveryNew,
          previewToken: pv.previewToken,
          confirm: true,
        });
        expect((await ksB.load())!.equals(keyNew)).toBe(true);
        expect(vaultB.databaseForSnapshot!.getItem('acc-new')?.title).toBe('New Key Item');

        const rb1 = (await svcB.request({ action: 'restore.rollback' })) as SnapshotRestoreRollbackResult;
        expect(rb1.ok).toBe(true);
        expect((await ksB.load())!.equals(keyOld)).toBe(true);
        expect(vaultB.isRestorePaused()).toBe(false);
        expect(vaultB.databaseForSnapshot!.getItem('acc-old')?.title).toBe('Old Key Item');
        expect(vaultB.databaseForSnapshot!.getItem('acc-new')).toBeNull();

        // 2. 异密钥切换后模拟真实进程重启：重启后仍保持 offline_review，凭原恢复码可完整回退
        const pv2 = (await svcB.request({
          action: 'preview',
          snapshotId: snapId,
          source: 'remote',
          deviceId: 'deva0001',
          recoveryCode: recoveryNew,
        })) as SnapshotRestorePreview;
        await svcB.request({
          action: 'restore',
          snapshotId: snapId,
          source: 'remote',
          deviceId: 'deva0001',
          recoveryCode: recoveryNew,
          previewToken: pv2.previewToken,
          confirm: true,
        });
        vaultB.dispose();

        vaultB2 = new VaultService({
          dir: () => dirB,
          keystore: ksB,
          autoDiscover: false,
          intervalMs: 0,
          snapshotIntervalMs: 0,
          deviceId: 'devb0002',
        });
        await vaultB2.start();
        expect(vaultB2.isRestorePaused()).toBe(true);

        const svcB2 = createSnapshotService(vaultB2, {
          scheduleIntervalMs: 0,
          allowedRemoteRoots: [remoteDir],
        });
        await expect(svcB2.request({ action: 'restore.rollback' })).rejects.toThrow(/原恢复码/);
        const rb2 = (await svcB2.request({
          action: 'restore.rollback',
          recoveryCode: recoveryOld,
        })) as SnapshotRestoreRollbackResult;
        expect(rb2.ok).toBe(true);
        expect((await ksB.load())!.equals(keyOld)).toBe(true);
        expect(vaultB2.isRestorePaused()).toBe(false);
        expect(vaultB2.databaseForSnapshot!.getItem('acc-old')?.title).toBe('Old Key Item');

        // 3. 异密钥 reopenAfterRestore 失败后，拷回原库并调用 abortRestore()（不传 restoreKey 依赖内置备份密钥）
        //    能完整恢复 keystore 中的原密钥并重新打开原库，不破坏原数据
        const anotherKey = generateDataKey();
        await vaultB2.pauseForRestore({ reason: 'verify-reopen-failure-rollback' });
        const dbPathB = path.join(dirB, 'vault.db');
        const backupBytes = fs.readFileSync(dbPathB);
        fs.writeFileSync(dbPathB, Buffer.from('not-a-sqlite-file'));
        await expect(
          vaultB2.reopenAfterRestore({
            targetDeviceId: 'devb0002',
            sourceDeviceId: 'deva0001',
            crossDevice: true,
            resetSyncCursors: true,
            invalidateLocalMappings: true,
            keepSyncPaused: true,
            key: anotherKey,
          }),
        ).rejects.toThrow();
        fs.writeFileSync(dbPathB, backupBytes);
        await vaultB2.abortRestore();
        expect((await ksB.load())!.equals(keyOld)).toBe(true);
        expect(vaultB2.isRestorePaused()).toBe(false);
        expect(vaultB2.databaseForSnapshot!.getItem('acc-old')?.title).toBe('Old Key Item');
      } finally {
        vaultA.dispose();
        vaultB.dispose();
        vaultB2?.dispose();
      }
    });
  });

  it('恢复确认安全边界：必须同一离线复核会话成功预览远端差异、失败/重启须重看、回退始终可用且并发互斥', async () => {
    const dir = makeTempDir('confirm-boundary');
    const key = generateDataKey();
    const hostCtx = createTestVaultHost({ vaultDir: dir, key, deviceId: 'deva0001' });

    let previewMode: 'ok' | 'null' | 'throw' = 'ok';
    let releaseResume: (() => void) | null = null;
    let resumeEntered: (() => void) | null = null;
    let releasePause: (() => void) | null = null;
    let pauseEntered: (() => void) | null = null;

    const origResume = hostCtx.host.resumeAfterRestore!;
    const origPause = hostCtx.host.pauseForRestore!;

    const controlledHost: SnapshotVaultLike = {
      ...hostCtx.host,
      previewRemoteDiff: async () => {
        if (previewMode === 'throw') throw new Error('模拟远端差异预览网络失败');
        if (previewMode === 'null') return null;
        return {
          localOnlyItems: 1,
          remoteOnlyItems: 0,
          modifiedItems: 0,
          checkedAt: '2026-12-15T08:05:00.000Z',
        };
      },
      resumeAfterRestore: async (r) => {
        if (resumeEntered) {
          const notify = resumeEntered;
          resumeEntered = null;
          notify();
          await new Promise<void>((resolve) => {
            releaseResume = resolve;
          });
        }
        await origResume(r);
      },
      pauseForRestore: async (p) => {
        if (pauseEntered) {
          const notify = pauseEntered;
          pauseEntered = null;
          notify();
          await new Promise<void>((resolve) => {
            releasePause = resolve;
          });
        }
        await origPause(p);
      },
    };

    try {
      hostCtx.getDb()!.putItem('acc-boundary', {
        t: { account: 1 },
        f: { title: 'Boundary Account' },
        p: { url: 'https://example.com', username: 'alice' },
      });

      const svc1 = createSnapshotService(controlledHost, { scheduleIntervalMs: 0 });
      const created = (await svc1.request({ action: 'create' })) as SnapshotCreateResult;
      const snapId = created.local.snapshotId;

      const enterOfflineReview = async (svc: ReturnType<typeof createSnapshotService>) => {
        const pv = (await svc.request({
          action: 'preview',
          snapshotId: snapId,
          source: 'local',
        })) as SnapshotRestorePreview;
        await svc.request({
          action: 'restore',
          snapshotId: snapId,
          source: 'local',
          previewToken: pv.previewToken,
          confirm: true,
        });
      };

      // 1. 进入离线复核后未预览直接确认 -> 拒绝；回退不依赖预览始终可用
      await enterOfflineReview(svc1);
      await expect(svc1.request({ action: 'restore.complete', mode: 'merge' })).rejects.toThrow(/差异预览/);

      // 预览返回 null -> 仍拒绝确认
      previewMode = 'null';
      const nullRes = (await svc1.request({ action: 'restore.remoteDiff' })) as { diff: unknown };
      expect(nullRes.diff).toBeNull();
      await expect(svc1.request({ action: 'restore.complete', mode: 'merge' })).rejects.toThrow(/差异预览/);

      // 预览抛错 -> 仍拒绝确认
      previewMode = 'throw';
      await expect(svc1.request({ action: 'restore.remoteDiff' })).rejects.toThrow(/网络失败/);
      await expect(svc1.request({ action: 'restore.complete', mode: 'merge' })).rejects.toThrow(/差异预览/);

      // 成功预览后再遇失败预览 -> 旧预览失效，拒绝确认
      previewMode = 'ok';
      await svc1.request({ action: 'restore.remoteDiff' });
      previewMode = 'throw';
      await expect(svc1.request({ action: 'restore.remoteDiff' })).rejects.toThrow(/网络失败/);
      await expect(svc1.request({ action: 'restore.complete', mode: 'merge' })).rejects.toThrow(/差异预览/);

      // 回退始终可用（即使未成功预览或预览失败）
      const rb = (await svc1.request({ action: 'restore.rollback' })) as SnapshotRestoreRollbackResult;
      expect(rb.ok).toBe(true);

      // 2. 新会话 + 重启后须重新预览；并发 complete / rollback 互斥
      await enterOfflineReview(svc1);
      previewMode = 'ok';
      await svc1.request({ action: 'restore.remoteDiff' });

      // 模拟重启（新建 SnapshotService 实例）：必须重新执行 restore.remoteDiff
      const svc2 = createSnapshotService(controlledHost, { scheduleIntervalMs: 0 });
      await expect(svc2.request({ action: 'restore.complete', mode: 'merge' })).rejects.toThrow(/差异预览/);
      await svc2.request({ action: 'restore.remoteDiff' });

      // 并发重复 complete 及并发 complete + rollback 均被 409 拒绝
      const resumeReady = new Promise<void>((resolve) => {
        resumeEntered = resolve;
      });
      const firstComplete = svc2.request({ action: 'restore.complete', mode: 'merge' });
      await resumeReady;
      await expect(svc2.request({ action: 'restore.complete', mode: 'merge' })).rejects.toThrow(/并发/);
      await expect(svc2.request({ action: 'restore.rollback' })).rejects.toThrow(/并发/);
      releaseResume!();
      const completeRes = (await firstComplete) as SnapshotRestoreCompleteResult;
      expect(completeRes.ok).toBe(true);

      // 3. 并发重复 rollback 互斥
      await enterOfflineReview(svc2);
      const pauseReady = new Promise<void>((resolve) => {
        pauseEntered = resolve;
      });
      const firstRollback = svc2.request({ action: 'restore.rollback' });
      await pauseReady;
      await expect(svc2.request({ action: 'restore.rollback' })).rejects.toThrow(/并发/);
      releasePause!();
      const rb2 = (await firstRollback) as SnapshotRestoreRollbackResult;
      expect(rb2.ok).toBe(true);
    } finally {
      hostCtx.close();
    }
  });
});
