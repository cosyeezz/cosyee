// 通用加密存储 vault 照片附件（加密分块 blob）：
// 单张原图上限 8 MB，按 ≤400 KB 分块；
// 子密钥 K_blob = HKDF-SHA256(K, salt="", info="cosyee-vault-blob")；
// 块格式：[4B magic "CVB1"][8B kid][12B iv][ciphertext][16B authTag]；
// AAD = "cosyee-vault-blob|1|<blobId>|<chunkIndex>|<kid>"，绑定 blobId 与块序号防替换/乱序。
import crypto from 'node:crypto';
import { VAULT_KEY_BYTES, VaultCorruptError, VaultKidMismatchError, computeKid } from './crypto.js';

import { VAULT_BLOB_CHUNK_BYTES, VAULT_MAX_ATTACHMENT_BYTES } from './crypto.js';
export { VAULT_BLOB_CHUNK_BYTES, VAULT_MAX_ATTACHMENT_BYTES };

export const BLOB_CHUNK_MAGIC = Buffer.from('CVB1', 'ascii');
const BLOB_HKDF_INFO = 'cosyee-vault-blob';
const BLOB_KID_BYTES = 8;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
export const BLOB_CHUNK_HEADER_BYTES = BLOB_CHUNK_MAGIC.byteLength + BLOB_KID_BYTES + GCM_IV_BYTES; // 24
export const BLOB_CHUNK_OVERHEAD_BYTES = BLOB_CHUNK_HEADER_BYTES + GCM_TAG_BYTES; // 40

export const VALID_BLOB_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const VALID_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const BLOB_META_FILE_RE = /^blobs\/([A-Za-z0-9_-]{1,128})\/meta$/;
const BLOB_CHUNK_FILE_RE = /^blobs\/([A-Za-z0-9_-]{1,128})\/(\d+)\.bin$/;

export interface VaultBlobMeta {
  id: string;
  itemId: string;
  mime: string;
  size: number;
  sha256: string;
  chunks: number;
  createdHlc: string;
  deleted: string | null;
}

export interface VaultPhotoRef {
  id: string;
  mime: string;
  size: number;
}

function assertDataKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== VAULT_KEY_BYTES) {
    throw new Error(`数据密钥长度无效，应为 ${VAULT_KEY_BYTES} 字节`);
  }
}

export function assertValidBlobId(blobId: string): void {
  if (typeof blobId !== 'string' || !VALID_BLOB_ID_RE.test(blobId)) {
    throw new Error(`附件 ID 无效：${String(blobId)}`);
  }
}

export function normalizeAttachmentMime(raw: string): string {
  const base = String(raw || '').split(';')[0]!.trim().toLowerCase();
  if (!base || !VALID_MIME_RE.test(base)) {
    throw new Error(`不支持的附件 MIME 类型：${String(raw || '')}`);
  }
  return base;
}

/** 派生附件分块加密子密钥 K_blob = HKDF-SHA256(K, salt="", info="cosyee-vault-blob") */
export function deriveBlobKey(dataKey: Buffer): Buffer {
  assertDataKey(dataKey);
  return Buffer.from(crypto.hkdfSync('sha256', dataKey, Buffer.alloc(0), BLOB_HKDF_INFO, 32));
}

/** 构造附件分块 AAD：绑定 blobId、chunk 序号和 kid */
export function blobChunkAad(blobId: string, chunkIndex: number, kid: string): string {
  return `cosyee-vault-blob|1|${blobId}|${chunkIndex}|${kid}`;
}

/** 加密单个附件分块，输出二进制布局 [4B "CVB1"][8B kid][12B iv][ct][16B tag] */
export function encryptBlobChunk(
  dataKey: Buffer,
  blobId: string,
  chunkIndex: number,
  plaintext: Buffer,
): Buffer {
  assertDataKey(dataKey);
  assertValidBlobId(blobId);
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
    throw new Error(`分块序号无效：${chunkIndex}`);
  }
  if (!Buffer.isBuffer(plaintext) || plaintext.byteLength === 0) {
    throw new Error('分块内容不能为空');
  }
  if (plaintext.byteLength > VAULT_BLOB_CHUNK_BYTES) {
    throw new Error(`分块大小超过 ${VAULT_BLOB_CHUNK_BYTES} 字节限制`);
  }

  const kidHex = computeKid(dataKey);
  const kidBytes = Buffer.from(kidHex, 'hex');
  const blobKey = deriveBlobKey(dataKey);
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const aad = blobChunkAad(blobId, chunkIndex, kidHex);

  const cipher = crypto.createCipheriv('aes-256-gcm', blobKey, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return Buffer.concat([BLOB_CHUNK_MAGIC, kidBytes, iv, ct, tag]);
}

/** 解析附件分块头部的 kid（不解密） */
export function parseBlobChunkKid(encrypted: Buffer): string {
  if (!Buffer.isBuffer(encrypted) || encrypted.byteLength <= BLOB_CHUNK_OVERHEAD_BYTES ||
      encrypted.byteLength > VAULT_BLOB_CHUNK_BYTES + BLOB_CHUNK_OVERHEAD_BYTES) {
    throw new VaultCorruptError('附件分块密文长度无效');
  }
  if (!encrypted.subarray(0, BLOB_CHUNK_MAGIC.byteLength).equals(BLOB_CHUNK_MAGIC)) {
    throw new VaultCorruptError('附件分块魔数无效');
  }
  return encrypted.subarray(BLOB_CHUNK_MAGIC.byteLength, BLOB_CHUNK_MAGIC.byteLength + BLOB_KID_BYTES).toString('hex');
}

/** 解密单个附件分块：kid 不一致抛 VaultKidMismatchError；篡改、替换或调换序号抛 VaultCorruptError */
export function decryptBlobChunk(
  dataKey: Buffer,
  blobId: string,
  chunkIndex: number,
  encrypted: Buffer,
): Buffer {
  assertDataKey(dataKey);
  assertValidBlobId(blobId);
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
    throw new VaultCorruptError(`分块序号无效：${chunkIndex}`);
  }
  const actualKid = parseBlobChunkKid(encrypted);
  const expectedKid = computeKid(dataKey);
  if (actualKid !== expectedKid) {
    throw new VaultKidMismatchError(expectedKid, actualKid);
  }

  const ivStart = BLOB_CHUNK_MAGIC.byteLength + BLOB_KID_BYTES;
  const iv = encrypted.subarray(ivStart, ivStart + GCM_IV_BYTES);
  const ct = encrypted.subarray(BLOB_CHUNK_HEADER_BYTES, encrypted.byteLength - GCM_TAG_BYTES);
  const tag = encrypted.subarray(encrypted.byteLength - GCM_TAG_BYTES);
  const blobKey = deriveBlobKey(dataKey);
  const aad = blobChunkAad(blobId, chunkIndex, actualKid);

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', blobKey, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new VaultCorruptError(`附件分块校验失败（blob=${blobId}, chunk=${chunkIndex}）`);
  }
}

/** 将原始附件按 ≤400 KB 分块并逐块加密，拒绝空文件与超限文件 */
export function splitAndEncryptBlob(
  dataKey: Buffer,
  blobId: string,
  data: Buffer,
): { chunks: Buffer[]; sha256: string; size: number } {
  assertDataKey(dataKey);
  assertValidBlobId(blobId);
  if (!Buffer.isBuffer(data) || data.byteLength === 0) {
    throw new Error('附件内容不能为空');
  }
  if (data.byteLength > VAULT_MAX_ATTACHMENT_BYTES) {
    throw new Error(`附件大小超过 ${Math.floor(VAULT_MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB 限制`);
  }

  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const chunks: Buffer[] = [];
  for (let offset = 0, idx = 0; offset < data.byteLength; offset += VAULT_BLOB_CHUNK_BYTES, idx++) {
    const slice = data.subarray(offset, Math.min(offset + VAULT_BLOB_CHUNK_BYTES, data.byteLength));
    chunks.push(encryptBlobChunk(dataKey, blobId, idx, slice));
  }
  return { chunks, sha256, size: data.byteLength };
}

/** 解密所有分块并拼接还原原图，同时校验总大小与 SHA-256 */
export function decryptAndAssembleBlob(
  dataKey: Buffer,
  meta: Pick<VaultBlobMeta, 'id' | 'chunks' | 'size' | 'sha256'>,
  encryptedChunks: readonly Buffer[],
): Buffer {
  if (!Number.isInteger(meta.chunks) || meta.chunks < 1) {
    throw new VaultCorruptError('附件分块数无效');
  }
  if (encryptedChunks.length !== meta.chunks) {
    throw new VaultCorruptError(`附件分块数量不匹配：期望 ${meta.chunks}，实际 ${encryptedChunks.length}`);
  }
  const plainParts: Buffer[] = [];
  for (let i = 0; i < meta.chunks; i++) {
    plainParts.push(decryptBlobChunk(dataKey, meta.id, i, encryptedChunks[i]!));
  }
  const combined = Buffer.concat(plainParts);
  if (combined.byteLength !== meta.size) {
    throw new VaultCorruptError(`附件还原大小不匹配：期望 ${meta.size}，实际 ${combined.byteLength}`);
  }
  const actualHash = crypto.createHash('sha256').update(combined).digest('hex');
  if (actualHash !== meta.sha256) {
    throw new VaultCorruptError('附件 SHA-256 校验失败');
  }
  return combined;
}

// ───────────── 同步文件名工具 ─────────────

/** 远端 blob 元数据文件逻辑名（对应 GitHub 路径 blobs/<id>/meta.json） */
export function blobMetaFileName(blobId: string): string {
  assertValidBlobId(blobId);
  return `blobs/${blobId}/meta`;
}

/** 远端 blob 分块文件路径（对应 GitHub 路径 blobs/<id>/<n>.bin） */
export function blobChunkFileName(blobId: string, chunkIndex: number): string {
  assertValidBlobId(blobId);
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
    throw new Error(`分块序号无效：${chunkIndex}`);
  }
  return `blobs/${blobId}/${chunkIndex}.bin`;
}

export function parseBlobMetaFileName(file: string): string | null {
  const m = BLOB_META_FILE_RE.exec(file);
  return m ? m[1]! : null;
}

export function parseBlobChunkFileName(file: string): { blobId: string; chunkIndex: number } | null {
  const m = BLOB_CHUNK_FILE_RE.exec(file);
  if (!m) return null;
  const chunkIndex = Number(m[2]);
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) return null;
  return { blobId: m[1]!, chunkIndex };
}
