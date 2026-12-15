// 整库加密快照存储抽象、目录型私有备份实现、回读校验上传、完成标记与保留清理策略
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  SnapshotDestinationCheck,
  SnapshotRecord,
  SnapshotRetentionPolicy,
  SnapshotSource,
} from '../../../shared/src/snapshot.js';
import {
  buildCompleteMarker,
  parseCompleteMarker,
  parseSnapshotManifest,
  sha256Hex,
  type SnapshotManifest,
} from './snapshotCrypto.js';

export interface SnapshotRemoteStore {
  readonly kind: 'directory' | 'custom';
  readonly location: string;
  verifyDestination(opts?: { maxBytes?: number; requiredBytes?: number }): Promise<SnapshotDestinationCheck>;
  putChunk(deviceId: string, snapshotId: string, index: number, data: Buffer): Promise<void>;
  getChunk(deviceId: string, snapshotId: string, index: number): Promise<Buffer | null>;
  hasChunk?(deviceId: string, snapshotId: string, index: number): Promise<boolean>;
  putManifest(deviceId: string, snapshotId: string, raw: Buffer): Promise<void>;
  getManifest(deviceId: string, snapshotId: string): Promise<Buffer | null>;
  putComplete(deviceId: string, snapshotId: string, raw: Buffer): Promise<void>;
  getComplete(deviceId: string, snapshotId: string): Promise<Buffer | null>;
  listDevices(): Promise<string[]>;
  listSnapshotIds(deviceId: string): Promise<string[]>;
  deleteSnapshot(deviceId: string, snapshotId: string): Promise<void>;
  putIndex?(raw: Buffer): Promise<void>;
  getIndex?(): Promise<Buffer | null>;
}

function assertSafeSegment(seg: string, label: string): void {
  if (!seg || !/^[A-Za-z0-9._-]+$/.test(seg) || seg === '.' || seg === '..') {
    throw new Error(`${label} 包含非法路径字符`);
  }
}

function chunkFileName(index: number): string {
  return `${String(index).padStart(4, '0')}.enc`;
}

function writeFileAtomic(filePath: string, data: Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, filePath);
}

function dirSizeBytes(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      total += dirSizeBytes(p);
    } else if (e.isFile()) {
      try {
        total += fs.statSync(p).size;
      } catch {
        // 忽略并发删除
      }
    }
  }
  return total;
}

/** 独立私有目录备份存储（可用于本地加密快照库或用户配置的独立私有备份目录/挂载盘） */
export class DirectorySnapshotStore implements SnapshotRemoteStore {
  readonly kind = 'directory' as const;
  readonly location: string;

  constructor(private readonly rootDir: string) {
    this.location = path.resolve(rootDir);
  }

  private devicesRoot(): string {
    return path.join(this.location, 'devices');
  }

  private snapshotDir(deviceId: string, snapshotId: string): string {
    assertSafeSegment(deviceId, 'deviceId');
    assertSafeSegment(snapshotId, 'snapshotId');
    return path.join(this.devicesRoot(), deviceId, snapshotId);
  }

  async verifyDestination(opts?: { maxBytes?: number; requiredBytes?: number }): Promise<SnapshotDestinationCheck> {
    try {
      fs.mkdirSync(this.location, { recursive: true });
      const probe = path.join(this.location, `.probe-${crypto.randomBytes(6).toString('hex')}`);
      fs.writeFileSync(probe, 'ok', 'utf8');
      const readBack = fs.readFileSync(probe, 'utf8');
      fs.rmSync(probe, { force: true });
      if (readBack !== 'ok') {
        return {
          ok: false,
          kind: 'directory',
          target: this.location,
          writable: false,
          supportsRetention: false,
          error: '备份目标回读核验失败',
        };
      }

      const usedBytes = dirSizeBytes(this.location);
      let availableBytes: number | undefined;
      try {
        const st = fs.statfsSync(this.location);
        availableBytes = Number(st.bavail) * Number(st.bsize);
      } catch {
        // 部分文件系统不支持 statfs
      }

      const maxBytes = opts?.maxBytes;
      const requiredBytes = opts?.requiredBytes ?? 0;
      if (typeof maxBytes === 'number' && maxBytes > 0 && usedBytes + requiredBytes > maxBytes) {
        return {
          ok: false,
          kind: 'directory',
          target: this.location,
          writable: true,
          supportsRetention: true,
          availableBytes,
          maxBytes,
          usedBytes,
          error: `备份目标超出配置容量上限（已用 ${usedBytes} / 上限 ${maxBytes} 字节）`,
        };
      }
      if (typeof availableBytes === 'number' && requiredBytes > 0 && availableBytes < requiredBytes) {
        return {
          ok: false,
          kind: 'directory',
          target: this.location,
          writable: true,
          supportsRetention: true,
          availableBytes,
          maxBytes,
          usedBytes,
          error: '备份目标剩余空间不足',
        };
      }

      return {
        ok: true,
        kind: 'directory',
        target: this.location,
        writable: true,
        supportsRetention: true,
        availableBytes,
        maxBytes,
        usedBytes,
      };
    } catch (e) {
      return {
        ok: false,
        kind: 'directory',
        target: this.location,
        writable: false,
        supportsRetention: false,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }

  async putChunk(deviceId: string, snapshotId: string, index: number, data: Buffer): Promise<void> {
    const file = path.join(this.snapshotDir(deviceId, snapshotId), 'chunks', chunkFileName(index));
    writeFileAtomic(file, data);
  }

  async getChunk(deviceId: string, snapshotId: string, index: number): Promise<Buffer | null> {
    const file = path.join(this.snapshotDir(deviceId, snapshotId), 'chunks', chunkFileName(index));
    if (!fs.existsSync(file)) return null;
    return fs.readFileSync(file);
  }

  async hasChunk(deviceId: string, snapshotId: string, index: number): Promise<boolean> {
    const file = path.join(this.snapshotDir(deviceId, snapshotId), 'chunks', chunkFileName(index));
    return fs.existsSync(file);
  }

  async putManifest(deviceId: string, snapshotId: string, raw: Buffer): Promise<void> {
    const file = path.join(this.snapshotDir(deviceId, snapshotId), 'meta.json');
    writeFileAtomic(file, raw);
  }

  async getManifest(deviceId: string, snapshotId: string): Promise<Buffer | null> {
    const file = path.join(this.snapshotDir(deviceId, snapshotId), 'meta.json');
    if (!fs.existsSync(file)) return null;
    return fs.readFileSync(file);
  }

  async putComplete(deviceId: string, snapshotId: string, raw: Buffer): Promise<void> {
    const file = path.join(this.snapshotDir(deviceId, snapshotId), 'complete.json');
    writeFileAtomic(file, raw);
  }

  async getComplete(deviceId: string, snapshotId: string): Promise<Buffer | null> {
    const file = path.join(this.snapshotDir(deviceId, snapshotId), 'complete.json');
    if (!fs.existsSync(file)) return null;
    return fs.readFileSync(file);
  }

  async listDevices(): Promise<string[]> {
    const root = this.devicesRoot();
    if (!fs.existsSync(root)) return [];
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  }

  async listSnapshotIds(deviceId: string): Promise<string[]> {
    assertSafeSegment(deviceId, 'deviceId');
    const dir = path.join(this.devicesRoot(), deviceId);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  }

  async deleteSnapshot(deviceId: string, snapshotId: string): Promise<void> {
    const dir = this.snapshotDir(deviceId, snapshotId);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  async putIndex(raw: Buffer): Promise<void> {
    writeFileAtomic(path.join(this.location, 'index.json'), raw);
  }

  async getIndex(): Promise<Buffer | null> {
    const file = path.join(this.location, 'index.json');
    if (!fs.existsSync(file)) return null;
    return fs.readFileSync(file);
  }
}

export function manifestToRecord(
  manifest: SnapshotManifest,
  source: SnapshotSource,
  location: string,
): SnapshotRecord {
  return {
    snapshotId: manifest.snapshotId,
    deviceId: manifest.deviceId,
    createdAt: manifest.createdAt,
    formatVersion: manifest.formatVersion,
    schemaVersion: manifest.schemaVersion,
    kid: manifest.kid,
    plainBytes: manifest.plainBytes,
    encryptedBytes: manifest.encryptedBytes,
    chunkCount: manifest.chunkCount,
    source,
    location,
    ...(manifest.counts ? { counts: manifest.counts } : {}),
    ...(manifest.label ? { label: manifest.label } : {}),
    includesLocalFields: true,
  };
}

/**
 * 上传快照并执行回读校验，最后发布完成标记（complete.json）。
 * 任意一步失败均不发布完成标记，避免中断或缺块版本进入可恢复列表。
 */
export async function uploadSnapshotVerified(opts: {
  store: SnapshotRemoteStore;
  manifest: SnapshotManifest;
  manifestRaw: Buffer;
  chunks: Buffer[];
  completedAt: string;
}): Promise<void> {
  const { store, manifest, manifestRaw, chunks, completedAt } = opts;
  const { deviceId, snapshotId } = manifest;

  for (let i = 0; i < chunks.length; i++) {
    await store.putChunk(deviceId, snapshotId, i, chunks[i]!);
  }
  await store.putManifest(deviceId, snapshotId, manifestRaw);

  // 回读校验清单与所有分块
  const readManifest = await store.getManifest(deviceId, snapshotId);
  if (!readManifest || sha256Hex(readManifest) !== sha256Hex(manifestRaw)) {
    throw new Error('远端快照清单回读校验失败');
  }
  for (let i = 0; i < chunks.length; i++) {
    const readChunk = await store.getChunk(deviceId, snapshotId, i);
    const expected = manifest.chunks[i]!;
    if (!readChunk || readChunk.length !== expected.bytes || sha256Hex(readChunk) !== expected.sha256) {
      throw new Error(`远端快照分块 #${i} 回读校验失败`);
    }
  }

  // 最后发布完成标记
  const completeRaw = buildCompleteMarker(manifest, manifestRaw, completedAt);
  await store.putComplete(deviceId, snapshotId, completeRaw);
}

/** 更新远端最小恢复索引（不含任何解密材料） */
export async function refreshStoreIndex(store: SnapshotRemoteStore, source: SnapshotSource): Promise<void> {
  if (!store.putIndex) return;
  const { snapshots } = await listCompleteSnapshots(store, source);
  const index = {
    format: 'cosyee-vault-snapshot-index',
    version: 1,
    updatedAt: new Date().toISOString(),
    snapshots: snapshots.map((s) => ({
      snapshotId: s.snapshotId,
      deviceId: s.deviceId,
      createdAt: s.createdAt,
      formatVersion: s.formatVersion,
      schemaVersion: s.schemaVersion,
      kid: s.kid,
      encryptedBytes: s.encryptedBytes,
      chunkCount: s.chunkCount,
    })),
  };
  await store.putIndex(Buffer.from(JSON.stringify(index, null, 2), 'utf8'));
}

/**
 * 列出可恢复的完整快照：
 * 必须同时具备有效 complete.json、哈希匹配的 meta.json 以及全部存在分块；
 * 中断或缺块的版本计入 incompleteCount，不列为可恢复。
 */
export async function listCompleteSnapshots(
  store: SnapshotRemoteStore,
  source: SnapshotSource,
  deviceFilter?: string,
): Promise<{ snapshots: SnapshotRecord[]; incompleteCount: number }> {
  const devices = deviceFilter ? [deviceFilter] : await store.listDevices();
  const snapshots: SnapshotRecord[] = [];
  let incompleteCount = 0;

  for (const deviceId of devices) {
    let ids: string[];
    try {
      ids = await store.listSnapshotIds(deviceId);
    } catch {
      continue;
    }
    for (const snapshotId of ids) {
      try {
        const completeRaw = await store.getComplete(deviceId, snapshotId);
        if (!completeRaw) {
          incompleteCount++;
          continue;
        }
        const marker = parseCompleteMarker(completeRaw);
        if (!marker || marker.snapshotId !== snapshotId || marker.deviceId !== deviceId) {
          incompleteCount++;
          continue;
        }
        const manifestRaw = await store.getManifest(deviceId, snapshotId);
        if (!manifestRaw || sha256Hex(manifestRaw) !== marker.manifestSha256) {
          incompleteCount++;
          continue;
        }
        const manifest = parseSnapshotManifest(manifestRaw);
        if (manifest.chunkCount !== marker.chunkCount) {
          incompleteCount++;
          continue;
        }
        let allChunksPresent = true;
        for (let i = 0; i < manifest.chunkCount; i++) {
          const exists = store.hasChunk
            ? await store.hasChunk(deviceId, snapshotId, i)
            : (await store.getChunk(deviceId, snapshotId, i)) !== null;
          if (!exists) {
            allChunksPresent = false;
            break;
          }
        }
        if (!allChunksPresent) {
          incompleteCount++;
          continue;
        }
        snapshots.push(manifestToRecord(manifest, source, store.location));
      } catch {
        incompleteCount++;
      }
    }
  }

  snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.snapshotId.localeCompare(a.snapshotId));
  return { snapshots, incompleteCount };
}

/** 计算 UTC 日键 YYYY-MM-DD */
function utcDayKey(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10);
}

/** 计算 ISO 周键 YYYY-Www */
function isoWeekKey(iso: string): string {
  const d = new Date(iso);
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * 按设备计算保留与清理集合：
 * - 保留最近 daily 个日版本（每个 UTC 日取最新）
 * - 保留最近 weekly 个周版本（每个 ISO 周取最新）
 * - 至少保留 1 个最新可用版本，且不删除 protectSnapshotId
 */
export function selectSnapshotsToPrune(
  records: SnapshotRecord[],
  policy: SnapshotRetentionPolicy,
  protectSnapshotId?: string,
): { keep: SnapshotRecord[]; prune: SnapshotRecord[] } {
  const dailyLimit = Math.max(0, Math.floor(policy.daily));
  const weeklyLimit = Math.max(0, Math.floor(policy.weekly));

  const byDevice = new Map<string, SnapshotRecord[]>();
  for (const r of records) {
    const list = byDevice.get(r.deviceId) ?? [];
    list.push(r);
    byDevice.set(r.deviceId, list);
  }

  const keep: SnapshotRecord[] = [];
  const prune: SnapshotRecord[] = [];

  for (const list of byDevice.values()) {
    const sorted = [...list].sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.snapshotId.localeCompare(a.snapshotId),
    );
    const keepIds = new Set<string>();

    // 始终至少保留最新一个可用版本
    if (sorted.length > 0) {
      keepIds.add(sorted[0]!.snapshotId);
    }
    if (protectSnapshotId) {
      keepIds.add(protectSnapshotId);
    }

    const dailyBuckets = new Set<string>();
    const weeklyBuckets = new Set<string>();

    for (const r of sorted) {
      const day = utcDayKey(r.createdAt);
      if (dailyBuckets.size < dailyLimit && !dailyBuckets.has(day)) {
        dailyBuckets.add(day);
        keepIds.add(r.snapshotId);
      }
      const week = isoWeekKey(r.createdAt);
      if (weeklyBuckets.size < weeklyLimit && !weeklyBuckets.has(week)) {
        weeklyBuckets.add(week);
        keepIds.add(r.snapshotId);
      }
    }

    for (const r of sorted) {
      if (keepIds.has(r.snapshotId)) {
        keep.push(r);
      } else {
        prune.push(r);
      }
    }
  }

  return { keep, prune };
}
