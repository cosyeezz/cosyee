// 通用加密存储 vault 加密原语：数据密钥、kid、恢复码、AES-256-GCM 信封、自然键 HMAC、X25519+HKDF 密钥封装
import crypto from 'node:crypto';
import type { VaultWireItem, VaultWireTag, VaultWireType } from './merge.js';

export const VAULT_KEY_BYTES = 32;
export const VAULT_MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const VAULT_BLOB_CHUNK_BYTES = 400 * 1024;
export const VAULT_ATTACHMENT_MIMES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic']);
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export interface VaultTypesPlaintext {
  schema: 2;
  types: VaultWireType[];
  tags: VaultWireTag[];
}

export interface VaultItemsPlaintext {
  schema: 2;
  items: VaultWireItem[];
}

export interface VaultBlobMetaWire {
  id: string;
  itemId: string;
  mime: string;
  size: number;
  sha256: string;
  chunks: number;
  createdHlc: string;
  deleted: string | null;
}

export interface VaultBlobMetaPlaintext {
  schema: 2;
  blob: VaultBlobMetaWire;
}

export interface VaultBlobChunkPlaintext {
  schema: 2;
  blobId: string;
  chunkIndex: number;
  /** 加密块（CVB1 二进制）的 base64，用于跨机邮件同步 */
  data: string;
}

export type VaultRemotePlaintext =
  | VaultTypesPlaintext
  | VaultItemsPlaintext
  | VaultBlobMetaPlaintext
  | VaultBlobChunkPlaintext;

export interface VaultRemoteEnvelope {
  format: 'cosyee-vault';
  v: 1;
  file: string;
  kid: string;
  iv: string;
  ct: string;
}

export interface VaultMailEnvelope {
  file: string;
  kid: string;
  iv: string;
  ct: string;
}

export interface VaultKeyGrantPayload {
  epub: string;
  iv: string;
  ct: string;
  kid: string;
}

export interface EphemeralKeyPair {
  /** SPKI DER 的 Base64 字符串 */
  publicKey: string;
  privateKey: crypto.KeyObject;
}

export class VaultKidMismatchError extends Error {
  constructor(
    public readonly expectedKid: string,
    public readonly actualKid: string,
  ) {
    super('远端密钥与本机不一致');
    this.name = 'VaultKidMismatchError';
  }
}

export class VaultCorruptError extends Error {
  constructor(message = '密文格式损坏或校验失败') {
    super(message);
    this.name = 'VaultCorruptError';
  }
}

/** 生成 32 字节随机数据密钥 K */
export function generateDataKey(): Buffer {
  return crypto.randomBytes(VAULT_KEY_BYTES);
}

/** 计算 kid：HMAC-SHA256(K, "cosyee-vault-kid") 前 8 字节十六进制（16 字符） */
export function computeKid(key: Buffer): string {
  assertKey(key);
  return crypto.createHmac('sha256', key).update('cosyee-vault-kid', 'utf8').digest().subarray(0, 8).toString('hex');
}

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== VAULT_KEY_BYTES) {
    throw new Error(`数据密钥长度无效，应为 ${VAULT_KEY_BYTES} 字节`);
  }
}

/** RFC 4648 Base32 无填充编码 */
export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f];
  }
  return out;
}

/** RFC 4648 Base32 无填充解码（返回 null 表示非法） */
export function base32DecodeStrict(input: string): Buffer | null {
  if (!input || !/^[A-Z2-7]+$/.test(input)) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of input) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  // 剩余 padding 位必须全 0
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return null;
  return Buffer.from(out);
}

/** 恢复码校验组：SHA-256(K) 的 Base32 前 4 个字符 */
function recoveryChecksum(key: Buffer): string {
  const hash = crypto.createHash('sha256').update(key).digest();
  return base32Encode(hash).slice(0, 4);
}

/**
 * 编码恢复码：K 的 RFC 4648 Base32 无填充编码（52 字符 = 13 组 × 4）
 * + 末尾 1 组 4 字符校验码，用 '-' 连接，共 14 组。
 */
export function encodeRecoveryCode(key: Buffer): string {
  assertKey(key);
  const full = base32Encode(key) + recoveryChecksum(key);
  const groups: string[] = [];
  for (let i = 0; i < full.length; i += 4) {
    groups.push(full.slice(i, i + 4));
  }
  return groups.join('-');
}

/** 解码并校验恢复码（忽略大小写、空格和 '-'），失败抛出中文错误 */
export function decodeRecoveryCode(code: string): Buffer {
  if (typeof code !== 'string') {
    throw new Error('恢复码格式无效');
  }
  const cleaned = code.toUpperCase().replace(/[\s-]+/g, '');
  if (cleaned.length !== 56) {
    throw new Error('恢复码长度无效，应为 14 组共 56 个字符');
  }
  const body = cleaned.slice(0, 52);
  const check = cleaned.slice(52);
  const key = base32DecodeStrict(body);
  if (!key || key.length !== VAULT_KEY_BYTES) {
    throw new Error('恢复码包含非法字符');
  }
  const expected = recoveryChecksum(key);
  const a = Buffer.from(check, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error('恢复码校验失败，请检查是否输入有误');
  }
  return key;
}

// ───────────── AES-256-GCM 基础封装 ─────────────

function gcmEncrypt(key: Buffer, plaintext: Buffer, aad: string): { iv: Buffer; ctWithTag: Buffer } {
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv, ctWithTag: Buffer.concat([enc, tag]) };
}

function gcmDecrypt(key: Buffer, iv: Buffer, ctWithTag: Buffer, aad: string): Buffer {
  if (iv.length !== GCM_IV_BYTES || ctWithTag.length < GCM_TAG_BYTES) {
    throw new VaultCorruptError('密文长度无效');
  }
  const ct = ctWithTag.subarray(0, ctWithTag.length - GCM_TAG_BYTES);
  const tag = ctWithTag.subarray(ctWithTag.length - GCM_TAG_BYTES);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new VaultCorruptError('密文校验失败');
  }
}

// ───────────── 本地 vault.db 行加密 ─────────────

/** 加密 vault.db 行 body：AAD 为 `vault|<cat>|<id>`，二进制布局 `[12B iv][ct + 16B tag]` */
export function encryptDbBody(key: Buffer, cat: string, id: string, json: string): Buffer {
  assertKey(key);
  const { iv, ctWithTag } = gcmEncrypt(key, Buffer.from(json, 'utf8'), `vault|${cat}|${id}`);
  return Buffer.concat([iv, ctWithTag]);
}

/** 解密 vault.db 行 body */
export function decryptDbBody(key: Buffer, cat: string, id: string, blob: Buffer): string {
  assertKey(key);
  if (!Buffer.isBuffer(blob) || blob.length < GCM_IV_BYTES + GCM_TAG_BYTES) {
    throw new VaultCorruptError('本地密文长度无效');
  }
  const iv = blob.subarray(0, GCM_IV_BYTES);
  const ctWithTag = blob.subarray(GCM_IV_BYTES);
  return gcmDecrypt(key, iv, ctWithTag, `vault|${cat}|${id}`).toString('utf8');
}

/** 自然键 HMAC（HKDF 派生子密钥），用于 vault_items.nk 列 */
export function computeNaturalKeyHmac(key: Buffer, naturalKey: string): string {
  assertKey(key);
  const subKey = Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), 'cosyee-vault-nk', 32));
  return crypto.createHmac('sha256', subKey).update(naturalKey, 'utf8').digest('hex');
}

// ───────────── 远端文件信封 ─────────────

/** 加密远端文件信封：AAD 为 `cosyee-vault|1|<file>|<kid>` */
export function encryptRemoteEnvelope(key: Buffer, file: string, payload: VaultRemotePlaintext): VaultRemoteEnvelope {
  assertKey(key);
  const kid = computeKid(key);
  const aad = `cosyee-vault|1|${file}|${kid}`;
  const { iv, ctWithTag } = gcmEncrypt(key, Buffer.from(JSON.stringify(payload), 'utf8'), aad);
  return {
    format: 'cosyee-vault',
    v: 1,
    file,
    kid,
    iv: iv.toString('base64'),
    ct: ctWithTag.toString('base64'),
  };
}

/** 解析远端 JSON 信封（只做结构检查，不解密；用于新设备读取远端 kid） */
export function parseRemoteEnvelope(raw: Buffer | string): VaultRemoteEnvelope {
  let obj: unknown;
  try {
    obj = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw);
  } catch {
    throw new VaultCorruptError('远端文件不是合法 JSON');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new VaultCorruptError('远端信封格式无效');
  }
  const o = obj as Record<string, unknown>;
  if (
    o.format !== 'cosyee-vault' ||
    o.v !== 1 ||
    typeof o.file !== 'string' ||
    !o.file ||
    typeof o.kid !== 'string' ||
    !o.kid ||
    typeof o.iv !== 'string' ||
    typeof o.ct !== 'string'
  ) {
    throw new VaultCorruptError('远端信封缺少必要字段');
  }
  return {
    format: 'cosyee-vault',
    v: 1,
    file: o.file,
    kid: o.kid,
    iv: o.iv,
    ct: o.ct,
  };
}

function validatePlaintext(file: string, parsed: unknown, sourceLabel: string): VaultRemotePlaintext {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new VaultCorruptError(`${sourceLabel}结构无效`);
  }
  const p = parsed as Record<string, unknown>;
  if (p.schema !== 2) {
    throw new VaultCorruptError(`${sourceLabel} schema 无效（期望 2）`);
  }
  if (file === 'types') {
    if (!Array.isArray(p.types) || !Array.isArray(p.tags)) {
      throw new VaultCorruptError(`${sourceLabel}缺少 types 或 tags`);
    }
    return {
      schema: 2,
      types: p.types as VaultWireType[],
      tags: p.tags as VaultWireTag[],
    };
  }
  if (/^blobs\/[A-Za-z0-9_-]{1,128}\/meta$/.test(file)) {
    const b = p.blob as Record<string, unknown> | undefined;
    if (
      !b ||
      typeof b !== 'object' ||
      Array.isArray(b) ||
      typeof b.id !== 'string' ||
      !b.id ||
      typeof b.itemId !== 'string' ||
      !b.itemId ||
      typeof b.mime !== 'string' ||
      !VAULT_ATTACHMENT_MIMES.has(b.mime) ||
      typeof b.size !== 'number' ||
      !Number.isInteger(b.size) ||
      b.size <= 0 ||
      b.size > VAULT_MAX_ATTACHMENT_BYTES ||
      typeof b.sha256 !== 'string' ||
      !b.sha256 ||
      typeof b.chunks !== 'number' ||
      !Number.isInteger(b.chunks) ||
      b.chunks !== Math.ceil(b.size / VAULT_BLOB_CHUNK_BYTES) ||
      typeof b.createdHlc !== 'string' ||
      !b.createdHlc ||
      (b.deleted !== null && typeof b.deleted !== 'string')
    ) {
      throw new VaultCorruptError(`${sourceLabel} blob 元数据结构无效`);
    }
    return {
      schema: 2,
      blob: {
        id: b.id,
        itemId: b.itemId,
        mime: b.mime,
        size: b.size,
        sha256: b.sha256,
        chunks: b.chunks,
        createdHlc: b.createdHlc,
        deleted: b.deleted,
      },
    };
  }
  if (/^blobs\/[A-Za-z0-9_-]{1,128}\/\d+\.bin$/.test(file)) {
    if (
      typeof p.blobId !== 'string' ||
      !p.blobId ||
      typeof p.chunkIndex !== 'number' ||
      !Number.isInteger(p.chunkIndex) ||
      p.chunkIndex < 0 ||
      p.chunkIndex >= Math.ceil(VAULT_MAX_ATTACHMENT_BYTES / VAULT_BLOB_CHUNK_BYTES) ||
      typeof p.data !== 'string' ||
      !p.data
    ) {
      throw new VaultCorruptError(`${sourceLabel} blob 分块结构无效`);
    }
    return {
      schema: 2,
      blobId: p.blobId,
      chunkIndex: p.chunkIndex,
      data: p.data,
    };
  }
  if (!Array.isArray(p.items)) {
    throw new VaultCorruptError(`${sourceLabel}缺少 items`);
  }
  return {
    schema: 2,
    items: p.items as VaultWireItem[],
  };
}

/** 解密远端文件信封：kid 不一致抛 VaultKidMismatchError；结构/GCM 失败抛 VaultCorruptError */
export function decryptRemoteEnvelope(key: Buffer, expectedFile: string, raw: Buffer | string): VaultRemotePlaintext {
  assertKey(key);
  const env = parseRemoteEnvelope(raw);
  const myKid = computeKid(key);
  if (env.kid !== myKid) {
    throw new VaultKidMismatchError(myKid, env.kid);
  }
  if (env.file !== expectedFile) {
    throw new VaultCorruptError(`远端信封文件名不匹配：期望 ${expectedFile}，实际 ${env.file}`);
  }
  const iv = Buffer.from(env.iv, 'base64');
  const ctWithTag = Buffer.from(env.ct, 'base64');
  const aad = `cosyee-vault|1|${env.file}|${env.kid}`;
  const plainBuf = gcmDecrypt(key, iv, ctWithTag, aad);
  let parsed: unknown;
  try {
    parsed = JSON.parse(plainBuf.toString('utf8'));
  } catch {
    throw new VaultCorruptError('远端明文 JSON 损坏');
  }
  return validatePlaintext(env.file, parsed, '远端明文');
}

// ───────────── 跨机邮件 vault.change 加密 ─────────────

/** 加密 vault.change 载荷：AAD 为 `vault-mail|<file>|<kid>` */
export function encryptMailChange(key: Buffer, file: string, payload: VaultRemotePlaintext): VaultMailEnvelope {
  assertKey(key);
  const kid = computeKid(key);
  const aad = `vault-mail|${file}|${kid}`;
  const { iv, ctWithTag } = gcmEncrypt(key, Buffer.from(JSON.stringify(payload), 'utf8'), aad);
  return {
    file,
    kid,
    iv: iv.toString('base64'),
    ct: ctWithTag.toString('base64'),
  };
}

/** 解密 vault.change 载荷 */
export function decryptMailChange(key: Buffer, env: VaultMailEnvelope): VaultRemotePlaintext {
  assertKey(key);
  const myKid = computeKid(key);
  if (env.kid !== myKid) {
    throw new VaultKidMismatchError(myKid, env.kid);
  }
  const iv = Buffer.from(env.iv, 'base64');
  const ctWithTag = Buffer.from(env.ct, 'base64');
  const aad = `vault-mail|${env.file}|${env.kid}`;
  const plainBuf = gcmDecrypt(key, iv, ctWithTag, aad);
  let parsed: unknown;
  try {
    parsed = JSON.parse(plainBuf.toString('utf8'));
  } catch {
    throw new VaultCorruptError('同步邮件明文 JSON 损坏');
  }
  return validatePlaintext(env.file, parsed, '同步邮件明文');
}

// ───────────── 新设备加入：X25519 + HKDF-SHA256 密钥封装 ─────────────

/** 生成一次性 X25519 密钥对（私钥只在内存中保存） */
export function generateEphemeralKeyPair(): EphemeralKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  return {
    publicKey: Buffer.from(spki).toString('base64'),
    privateKey,
  };
}

function importX25519PublicKey(pubBase64: string): crypto.KeyObject {
  const der = Buffer.from(pubBase64, 'base64');
  try {
    const keyObj = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (keyObj.asymmetricKeyType !== 'x25519') {
      throw new Error('非 X25519 公钥');
    }
    return keyObj;
  } catch {
    throw new VaultCorruptError('无效的 X25519 公钥');
  }
}

/** 老设备封装数据密钥 K 发给新设备：ECDH + HKDF-SHA256 + AES-256-GCM，AAD=`vault-grant|<kid>|<peerPub>` */
export function sealKeyGrant(dataKey: Buffer, peerPubBase64: string): VaultKeyGrantPayload {
  assertKey(dataKey);
  const kid = computeKid(dataKey);
  const peerPub = importX25519PublicKey(peerPubBase64);
  const eph = generateEphemeralKeyPair();
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: peerPub });
  const wrapKey = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.alloc(0), `cosyee-vault-grant|${kid}`, 32));
  const aad = `vault-grant|${kid}|${peerPubBase64}`;
  const { iv, ctWithTag } = gcmEncrypt(wrapKey, dataKey, aad);
  return {
    epub: eph.publicKey,
    iv: iv.toString('base64'),
    ct: ctWithTag.toString('base64'),
    kid,
  };
}

/** 新设备解开老设备下发的 vault.key.grant，校验 kid 一致后返回数据密钥 K */
export function openKeyGrant(
  myPair: EphemeralKeyPair,
  grant: VaultKeyGrantPayload,
  expectedKid?: string,
): Buffer {
  if (expectedKid && grant.kid !== expectedKid) {
    throw new VaultKidMismatchError(expectedKid, grant.kid);
  }
  const epub = importX25519PublicKey(grant.epub);
  const shared = crypto.diffieHellman({ privateKey: myPair.privateKey, publicKey: epub });
  const wrapKey = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.alloc(0), `cosyee-vault-grant|${grant.kid}`, 32));
  const aad = `vault-grant|${grant.kid}|${myPair.publicKey}`;
  const iv = Buffer.from(grant.iv, 'base64');
  const ctWithTag = Buffer.from(grant.ct, 'base64');
  const dataKey = gcmDecrypt(wrapKey, iv, ctWithTag, aad);
  if (dataKey.length !== VAULT_KEY_BYTES) {
    throw new VaultCorruptError('解封得到的数据密钥长度无效');
  }
  const actualKid = computeKid(dataKey);
  if (actualKid !== grant.kid) {
    throw new VaultKidMismatchError(grant.kid, actualKid);
  }
  return dataKey;
}
