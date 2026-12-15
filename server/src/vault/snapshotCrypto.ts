// 整库加密快照格式与密码学原语：
// - 从 32 字节数据密钥 K 经 HKDF-SHA256 按用途派生独立备份密钥与清单 MAC 密钥（与日常行加密/分片密钥隔离）
// - 任意设备仅凭恢复码（还原出 K）即可离线解密并校验完整性，不依赖原设备
// - 分块 AES-256-GCM 认证加密 + 块级 SHA-256 + 整库明文 SHA-256 + 清单 HMAC
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  SNAPSHOT_FORMAT_VERSION,
  type SnapshotCounts,
} from '../../../shared/src/snapshot.js';
import { VaultCorruptError, VaultKidMismatchError, computeKid } from './crypto.js';

export const SNAPSHOT_MANIFEST_FORMAT = 'cosyee-vault-snapshot';
export const SNAPSHOT_COMPLETE_FORMAT = 'cosyee-vault-snapshot-complete';
export const DEFAULT_SNAPSHOT_CHUNK_BYTES = 512 * 1024;

const CHUNK_MAGIC = Buffer.from('CVS1', 'ascii');
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const BACKUP_KEY_INFO = 'cosyee-vault-snapshot-v1';
const MANIFEST_MAC_INFO = 'cosyee-vault-snapshot-mac-v1';

export interface SnapshotChunkMeta {
  index: number;
  bytes: number;
  sha256: string;
}

export interface SnapshotManifest {
  format: typeof SNAPSHOT_MANIFEST_FORMAT;
  formatVersion: number;
  schemaVersion: number;
  snapshotId: string;
  deviceId: string;
  createdAt: string;
  kid: string;
  plainBytes: number;
  plainSha256: string;
  encryptedBytes: number;
  chunkSize: number;
  chunkCount: number;
  chunks: SnapshotChunkMeta[];
  counts?: SnapshotCounts;
  label?: string;
  includesLocalFields: true;
  manifestMac: string;
}

export interface SnapshotCompleteMarker {
  format: typeof SNAPSHOT_COMPLETE_FORMAT;
  formatVersion: number;
  snapshotId: string;
  deviceId: string;
  createdAt: string;
  manifestSha256: string;
  chunkCount: number;
  completedAt: string;
}

export class SnapshotFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotFormatError';
  }
}

export class SnapshotIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotIncompleteError';
  }
}

export function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 从数据密钥 K 按用途派生独立备份加密密钥（HKDF-SHA256） */
export function deriveSnapshotBackupKey(dataKey: Buffer, snapshotId: string): Buffer {
  if (!Buffer.isBuffer(dataKey) || dataKey.length !== 32) {
    throw new Error('数据密钥长度无效，应为 32 字节');
  }
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      dataKey,
      Buffer.from(snapshotId, 'utf8'),
      Buffer.from(BACKUP_KEY_INFO, 'utf8'),
      32,
    ),
  );
}

/** 从数据密钥 K 派生清单认证密钥，防止元数据篡改 */
export function deriveSnapshotManifestKey(dataKey: Buffer, snapshotId: string): Buffer {
  if (!Buffer.isBuffer(dataKey) || dataKey.length !== 32) {
    throw new Error('数据密钥长度无效，应为 32 字节');
  }
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      dataKey,
      Buffer.from(snapshotId, 'utf8'),
      Buffer.from(MANIFEST_MAC_INFO, 'utf8'),
      32,
    ),
  );
}

function chunkAad(
  snapshotId: string,
  deviceId: string,
  kid: string,
  index: number,
  chunkCount: number,
): Buffer {
  return Buffer.from(
    `${SNAPSHOT_MANIFEST_FORMAT}|${SNAPSHOT_FORMAT_VERSION}|${snapshotId}|${deviceId}|${kid}|${index}|${chunkCount}`,
    'utf8',
  );
}

function manifestMacInput(m: Omit<SnapshotManifest, 'manifestMac'>): string {
  return JSON.stringify({
    format: m.format,
    formatVersion: m.formatVersion,
    schemaVersion: m.schemaVersion,
    snapshotId: m.snapshotId,
    deviceId: m.deviceId,
    createdAt: m.createdAt,
    kid: m.kid,
    plainBytes: m.plainBytes,
    plainSha256: m.plainSha256,
    encryptedBytes: m.encryptedBytes,
    chunkSize: m.chunkSize,
    chunkCount: m.chunkCount,
    chunks: m.chunks,
    counts: m.counts ?? null,
    label: m.label ?? null,
    includesLocalFields: m.includesLocalFields,
  });
}

function computeManifestMac(dataKey: Buffer, m: Omit<SnapshotManifest, 'manifestMac'>): string {
  const macKey = deriveSnapshotManifestKey(dataKey, m.snapshotId);
  return crypto.createHmac('sha256', macKey).update(manifestMacInput(m), 'utf8').digest('hex');
}

export interface EncryptSnapshotInput {
  sqlitePath: string;
  dataKey: Buffer;
  snapshotId: string;
  deviceId: string;
  createdAt: string;
  schemaVersion: number;
  counts?: SnapshotCounts;
  label?: string;
  chunkSize?: number;
}

export interface EncryptedSnapshotBundle {
  manifest: SnapshotManifest;
  manifestRaw: Buffer;
  chunks: Buffer[];
}

/** 将一致性 SQLite 副本分块加密并生成带认证的清单 */
export function encryptSnapshotFile(input: EncryptSnapshotInput): EncryptedSnapshotBundle {
  const plain = fs.readFileSync(input.sqlitePath);
  const chunkSize = Math.max(1024, Math.floor(input.chunkSize ?? DEFAULT_SNAPSHOT_CHUNK_BYTES));
  const kid = computeKid(input.dataKey);
  const backupKey = deriveSnapshotBackupKey(input.dataKey, input.snapshotId);
  const chunkCount = Math.max(1, Math.ceil(plain.length / chunkSize));

  const chunks: Buffer[] = [];
  const chunkMetas: SnapshotChunkMeta[] = [];
  let encryptedBytes = 0;

  for (let i = 0; i < chunkCount; i++) {
    const start = i * chunkSize;
    const slice = plain.subarray(start, Math.min(plain.length, start + chunkSize));
    const iv = crypto.randomBytes(GCM_IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', backupKey, iv);
    cipher.setAAD(chunkAad(input.snapshotId, input.deviceId, kid, i, chunkCount));
    const ct = Buffer.concat([cipher.update(slice), cipher.final()]);
    const tag = cipher.getAuthTag();
    const packet = Buffer.concat([CHUNK_MAGIC, iv, ct, tag]);
    chunks.push(packet);
    encryptedBytes += packet.length;
    chunkMetas.push({
      index: i,
      bytes: packet.length,
      sha256: sha256Hex(packet),
    });
  }

  const unsigned: Omit<SnapshotManifest, 'manifestMac'> = {
    format: SNAPSHOT_MANIFEST_FORMAT,
    formatVersion: SNAPSHOT_FORMAT_VERSION,
    schemaVersion: input.schemaVersion,
    snapshotId: input.snapshotId,
    deviceId: input.deviceId,
    createdAt: input.createdAt,
    kid,
    plainBytes: plain.length,
    plainSha256: sha256Hex(plain),
    encryptedBytes,
    chunkSize,
    chunkCount,
    chunks: chunkMetas,
    ...(input.counts ? { counts: input.counts } : {}),
    ...(input.label ? { label: input.label } : {}),
    includesLocalFields: true,
  };

  const manifest: SnapshotManifest = {
    ...unsigned,
    manifestMac: computeManifestMac(input.dataKey, unsigned),
  };
  const manifestRaw = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
  return { manifest, manifestRaw, chunks };
}

export function buildCompleteMarker(manifest: SnapshotManifest, manifestRaw: Buffer, completedAt: string): Buffer {
  const marker: SnapshotCompleteMarker = {
    format: SNAPSHOT_COMPLETE_FORMAT,
    formatVersion: SNAPSHOT_FORMAT_VERSION,
    snapshotId: manifest.snapshotId,
    deviceId: manifest.deviceId,
    createdAt: manifest.createdAt,
    manifestSha256: sha256Hex(manifestRaw),
    chunkCount: manifest.chunkCount,
    completedAt,
  };
  return Buffer.from(JSON.stringify(marker, null, 2), 'utf8');
}

export function parseSnapshotManifest(raw: Buffer): SnapshotManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new VaultCorruptError('快照清单不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new VaultCorruptError('快照清单格式无效');
  }
  const o = parsed as Record<string, unknown>;
  if (o.format !== SNAPSHOT_MANIFEST_FORMAT) {
    throw new SnapshotFormatError('快照格式标识不匹配');
  }
  if (typeof o.formatVersion !== 'number' || o.formatVersion !== SNAPSHOT_FORMAT_VERSION) {
    throw new SnapshotFormatError(`不支持的快照格式版本（v${String(o.formatVersion)}，当前仅支持 v${SNAPSHOT_FORMAT_VERSION}）`);
  }
  if (
    typeof o.schemaVersion !== 'number' ||
    typeof o.snapshotId !== 'string' || !o.snapshotId ||
    typeof o.deviceId !== 'string' || !o.deviceId ||
    typeof o.createdAt !== 'string' || !o.createdAt ||
    typeof o.kid !== 'string' || !o.kid ||
    typeof o.plainBytes !== 'number' || o.plainBytes < 0 ||
    typeof o.plainSha256 !== 'string' || !o.plainSha256 ||
    typeof o.encryptedBytes !== 'number' || o.encryptedBytes < 0 ||
    typeof o.chunkSize !== 'number' || o.chunkSize <= 0 ||
    typeof o.chunkCount !== 'number' || !Number.isInteger(o.chunkCount) || o.chunkCount < 1 ||
    !Array.isArray(o.chunks) || o.chunks.length !== o.chunkCount ||
    typeof o.manifestMac !== 'string' || !o.manifestMac
  ) {
    throw new VaultCorruptError('快照清单缺少必要字段或结构损坏');
  }

  for (let i = 0; i < o.chunks.length; i++) {
    const c = o.chunks[i] as Record<string, unknown>;
    if (
      !c || typeof c !== 'object' ||
      c.index !== i ||
      typeof c.bytes !== 'number' || c.bytes <= 0 ||
      typeof c.sha256 !== 'string' || !c.sha256
    ) {
      throw new VaultCorruptError(`快照清单分块元数据损坏（分块 #${i}）`);
    }
  }

  return o as unknown as SnapshotManifest;
}

export function parseCompleteMarker(raw: Buffer): SnapshotCompleteMarker | null {
  try {
    const o = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    if (
      !o || typeof o !== 'object' || Array.isArray(o) ||
      o.format !== SNAPSHOT_COMPLETE_FORMAT ||
      o.formatVersion !== SNAPSHOT_FORMAT_VERSION ||
      typeof o.snapshotId !== 'string' || !o.snapshotId ||
      typeof o.deviceId !== 'string' || !o.deviceId ||
      typeof o.createdAt !== 'string' || !o.createdAt ||
      typeof o.manifestSha256 !== 'string' || !o.manifestSha256 ||
      typeof o.chunkCount !== 'number' || !Number.isInteger(o.chunkCount) || o.chunkCount < 1 ||
      typeof o.completedAt !== 'string' || !o.completedAt
    ) {
      return null;
    }
    return o as unknown as SnapshotCompleteMarker;
  } catch {
    return null;
  }
}

/** 校验清单、解密所有分块并写出明文 SQLite 文件，任何密钥错误、缺块或篡改均报错 */
export function decryptSnapshotToFile(opts: {
  manifest: SnapshotManifest;
  chunks: Array<Buffer | null | undefined>;
  dataKey: Buffer;
  outputPath: string;
}): void {
  const { manifest, chunks, dataKey, outputPath } = opts;

  if (manifest.formatVersion !== SNAPSHOT_FORMAT_VERSION) {
    throw new SnapshotFormatError(`不支持的快照格式版本（v${manifest.formatVersion}）`);
  }

  const actualKid = computeKid(dataKey);
  if (actualKid !== manifest.kid) {
    throw new VaultKidMismatchError(manifest.kid, actualKid);
  }

  const { manifestMac, ...unsigned } = manifest;
  const expectedMac = computeManifestMac(dataKey, unsigned);
  const macA = Buffer.from(manifestMac, 'utf8');
  const macB = Buffer.from(expectedMac, 'utf8');
  if (macA.length !== macB.length || !crypto.timingSafeEqual(macA, macB)) {
    throw new VaultCorruptError('快照清单完整性校验失败');
  }

  if (chunks.length !== manifest.chunkCount) {
    throw new SnapshotIncompleteError(`快照分块数量不完整（期望 ${manifest.chunkCount}，实际 ${chunks.length}）`);
  }

  const backupKey = deriveSnapshotBackupKey(dataKey, manifest.snapshotId);
  const plainParts: Buffer[] = [];
  const hasher = crypto.createHash('sha256');
  let totalPlainBytes = 0;

  for (let i = 0; i < manifest.chunkCount; i++) {
    const packet = chunks[i];
    if (!packet) {
      throw new SnapshotIncompleteError(`快照缺少分块 #${i}`);
    }
    const meta = manifest.chunks[i]!;
    if (packet.length !== meta.bytes) {
      throw new VaultCorruptError(`快照分块 #${i} 大小不匹配`);
    }
    if (sha256Hex(packet) !== meta.sha256) {
      throw new VaultCorruptError(`快照分块 #${i} 哈希校验失败`);
    }
    const minLen = CHUNK_MAGIC.length + GCM_IV_BYTES + GCM_TAG_BYTES;
    if (packet.length < minLen || !packet.subarray(0, CHUNK_MAGIC.length).equals(CHUNK_MAGIC)) {
      throw new VaultCorruptError(`快照分块 #${i} 密文头损坏`);
    }

    const iv = packet.subarray(CHUNK_MAGIC.length, CHUNK_MAGIC.length + GCM_IV_BYTES);
    const ctWithTag = packet.subarray(CHUNK_MAGIC.length + GCM_IV_BYTES);
    const ct = ctWithTag.subarray(0, ctWithTag.length - GCM_TAG_BYTES);
    const tag = ctWithTag.subarray(ctWithTag.length - GCM_TAG_BYTES);

    let plainChunk: Buffer;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', backupKey, iv);
      decipher.setAAD(chunkAad(manifest.snapshotId, manifest.deviceId, manifest.kid, i, manifest.chunkCount));
      decipher.setAuthTag(tag);
      plainChunk = Buffer.concat([decipher.update(ct), decipher.final()]);
    } catch {
      throw new VaultCorruptError(`快照分块 #${i} 解密或认证标签校验失败`);
    }

    plainParts.push(plainChunk);
    hasher.update(plainChunk);
    totalPlainBytes += plainChunk.length;
  }

  if (totalPlainBytes !== manifest.plainBytes) {
    throw new VaultCorruptError('快照明文总大小与清单不一致');
  }
  const actualPlainSha = hasher.digest('hex');
  if (actualPlainSha !== manifest.plainSha256) {
    throw new VaultCorruptError('快照整库哈希校验失败');
  }

  fs.writeFileSync(outputPath, Buffer.concat(plainParts));
}
