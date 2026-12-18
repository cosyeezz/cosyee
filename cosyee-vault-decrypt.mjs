#!/usr/bin/env node
/**
 * Cosyee Vault 应急解密脚本（零依赖，Node 18+）
 *
 * 用法：
 *   1. 解密 vault 第二版文件（manifest.json / types.json / items-NN.json，可一次传多个）：
 *      node cosyee-vault-decrypt.mjs <file.json> [more.json ...] [--code <recovery-code>] [--json]
 *      node cosyee-vault-decrypt.mjs <file.json> <recovery-code> [--json]
 *      echo "XXXX-XXXX-..." | node cosyee-vault-decrypt.mjs <file.json>
 *
 *   2. 兼容旧版 2FA v2 保管库（cosyee-2fa-vault）：
 *      node cosyee-vault-decrypt.mjs <vault.json> <key.txt|base64-key> [--json]
 *
 * 加密参数（vault 第二版）：
 *   - 恢复码：32 字节数据密钥 K 的 RFC 4648 Base32（52 字符）+ SHA-256(K) Base32 前 4 字符校验码，共 14 组 × 4
 *   - kid：HMAC-SHA256(K, "cosyee-vault-kid") 前 8 字节十六进制
 *   - 信封：AES-256-GCM，12 字节 iv，ct 为 ciphertext || 16 字节 authTag，AAD = "cosyee-vault|1|<file>|<kid>"
 *   - 字段级密封：K_field = HKDF-SHA256(K, salt="", info="cosyee-vault-field")，
 *     密封串 "vf1:" + base64url(iv || ct || tag)，AAD = "vault-field|<item.id>|<paramKey|customId>"
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const VAULT_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const FIELD_SEAL_PREFIX = 'vf1:';
const FIELD_HKDF_INFO = 'cosyee-vault-field';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// ───────────── Base32 / 恢复码 ─────────────

function base32Encode(buf) {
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

function base32DecodeStrict(input) {
  if (!input || !/^[A-Z2-7]+$/.test(input)) return null;
  let bits = 0;
  let value = 0;
  const out = [];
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
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return null;
  return Buffer.from(out);
}

function base32DecodeLenient(input) {
  const cleaned = String(input || '').toUpperCase().replace(/[\s=-]+/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`Base32 包含非法字符: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function recoveryChecksum(key) {
  const hash = crypto.createHash('sha256').update(key).digest();
  return base32Encode(hash).slice(0, 4);
}

/**
 * 解码并校验 14 组恢复码（与 server/src/vault/crypto.ts 完全一致）。
 * @param {string} code
 * @returns {Buffer}
 */
export function decodeRecoveryCode(code) {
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

/**
 * 计算 kid：HMAC-SHA256(K, "cosyee-vault-kid") 前 8 字节十六进制（16 字符）。
 * @param {Buffer} key
 * @returns {string}
 */
export function computeKid(key) {
  if (!Buffer.isBuffer(key) || key.length !== VAULT_KEY_BYTES) {
    throw new Error(`数据密钥长度无效，应为 ${VAULT_KEY_BYTES} 字节`);
  }
  return crypto.createHmac('sha256', key).update('cosyee-vault-kid', 'utf8').digest().subarray(0, 8).toString('hex');
}

// ───────────── 字段级加密解封（vf1:） ─────────────

/**
 * 派生字段级加密子密钥 K_field = HKDF-SHA256(K, salt="", info="cosyee-vault-field")。
 * @param {Buffer} dataKey
 * @returns {Buffer}
 */
export function deriveFieldKey(dataKey) {
  if (!Buffer.isBuffer(dataKey) || dataKey.length !== VAULT_KEY_BYTES) {
    throw new Error(`数据密钥长度无效，应为 ${VAULT_KEY_BYTES} 字节`);
  }
  return Buffer.from(crypto.hkdfSync('sha256', dataKey, Buffer.alloc(0), FIELD_HKDF_INFO, 32));
}

/**
 * 解封单个 vf1: 密封串，AAD = "vault-field|<itemId>|<fieldKey>"。
 * @param {Buffer} dataKey
 * @param {string} itemId
 * @param {string} fieldKey
 * @param {string} sealed
 * @returns {string}
 */
export function unsealFieldValue(dataKey, itemId, fieldKey, sealed) {
  if (typeof sealed !== 'string' || !sealed.startsWith(FIELD_SEAL_PREFIX)) {
    throw new Error('敏感字段密封串前缀无效');
  }
  const fieldKeyBuf = deriveFieldKey(dataKey);
  const raw = Buffer.from(sealed.slice(FIELD_SEAL_PREFIX.length), 'base64url');
  if (raw.length < GCM_IV_BYTES + GCM_TAG_BYTES) {
    throw new Error('敏感字段密封串长度无效');
  }
  const iv = raw.subarray(0, GCM_IV_BYTES);
  const ct = raw.subarray(GCM_IV_BYTES, raw.length - GCM_TAG_BYTES);
  const tag = raw.subarray(raw.length - GCM_TAG_BYTES);
  const aad = `vault-field|${itemId}|${fieldKey}`;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', fieldKeyBuf, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(`敏感字段解封失败（item=${itemId}, key=${fieldKey}）`);
  }
}

/**
 * 递归解封 items-NN.json 明文载荷中的所有 vf1: 敏感参数与敏感自定义字段。
 * @param {object} data
 * @param {Buffer} dataKey
 * @returns {object}
 */
export function unsealItemsPayload(data, dataKey) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) return data;
  const items = data.items.map((rawItem) => {
    if (!rawItem || typeof rawItem !== 'object') return rawItem;
    const item = structuredClone(rawItem);
    const id = typeof item.id === 'string' ? item.id : '';
    if (id && item.p && typeof item.p === 'object') {
      for (const [paramKey, entry] of Object.entries(item.p)) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[0].startsWith(FIELD_SEAL_PREFIX)) {
          entry[0] = unsealFieldValue(dataKey, id, paramKey, entry[0]);
        }
      }
    }
    if (id && item.x && typeof item.x === 'object') {
      for (const [customId, entry] of Object.entries(item.x)) {
        if (
          Array.isArray(entry) &&
          entry[0] &&
          typeof entry[0] === 'object' &&
          typeof entry[0].value === 'string' &&
          entry[0].value.startsWith(FIELD_SEAL_PREFIX)
        ) {
          entry[0].value = unsealFieldValue(dataKey, id, customId, entry[0].value);
        }
      }
    }
    return item;
  });
  return { ...data, items };
}

// ───────────── TOTP 验证码与 otpauth:// 生成 ─────────────

/**
 * 计算 RFC 6238 TOTP 验证码。
 * @param {string} secret
 * @param {{ algorithm?: string, digits?: number, period?: number, nowMs?: number }} [opts]
 * @returns {{ code: string, remaining: number, period: number }}
 */
export function generateTotp(secret, opts = {}) {
  const algRaw = String(opts.algorithm || 'SHA1').toUpperCase();
  const hashAlg = algRaw === 'SHA256' ? 'sha256' : algRaw === 'SHA512' ? 'sha512' : 'sha1';
  const digits = opts.digits === 8 ? 8 : 6;
  const period = Number.isFinite(opts.period) && opts.period > 0 ? Math.floor(opts.period) : 30;
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const counter = Math.floor(nowSec / period);
  const remaining = period - (nowSec % period);

  const key = base32DecodeLenient(secret);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = crypto.createHmac(hashAlg, key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const mod = 10 ** digits;
  const code = String(bin % mod).padStart(digits, '0');
  return { code, remaining, period };
}

/**
 * 为已解封的 otp 条目构造 otpauth:// 链接和当前 TOTP 验证码；非 otp 条目返回 null。
 * @param {object} item
 * @param {number} [nowMs]
 * @returns {{ uri: string, code: string, remaining: number, period: number } | null}
 */
export function buildOtpInfo(item, nowMs) {
  if (!item || typeof item !== 'object') return null;
  if (item.t?.otp?.[0] !== 1) return null;
  const seed = item.p?.['otp.seed']?.[0];
  if (typeof seed !== 'string' || !seed.trim()) return null;

  const issuer = typeof item.f?.title?.[0] === 'string' ? item.f.title[0] : '';
  const account = typeof item.p?.['login.username']?.[0] === 'string' ? item.p['login.username'][0] : '';
  const algorithm = typeof item.p?.['otp.algorithm']?.[0] === 'string' ? item.p['otp.algorithm'][0] : 'SHA1';
  const digits = item.p?.['otp.digits']?.[0] === 8 ? 8 : 6;
  const periodRaw = item.p?.['otp.period']?.[0];
  const period = typeof periodRaw === 'number' && Number.isFinite(periodRaw) && periodRaw > 0 ? periodRaw : 30;

  const label = issuer && account ? `${issuer}:${account}` : issuer || account || item.id || 'unknown';
  const params = new URLSearchParams();
  params.set('secret', seed.toUpperCase().replace(/[\s=-]+/g, ''));
  if (issuer) params.set('issuer', issuer);
  if (algorithm !== 'SHA1') params.set('algorithm', algorithm);
  if (digits !== 6) params.set('digits', String(digits));
  if (period !== 30) params.set('period', String(period));
  const uri = `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`;
  const totp = generateTotp(seed, { algorithm, digits, period, nowMs });
  return { uri, ...totp };
}

// ───────────── Vault 信封解密 ─────────────

/**
 * 解密 vault 信封 `{ format: 'cosyee-vault', v: 1, file, kid, iv, ct }`，并自动解封 items 中的 vf1: 密封串。
 * @param {object} envelope
 * @param {string | Buffer} keyOrCode 恢复码字符串或 32 字节密钥 Buffer
 * @returns {object}
 */
export function decryptVaultEnvelope(envelope, keyOrCode) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('信封文件不是合法 JSON 对象');
  }
  if (
    envelope.format !== 'cosyee-vault' ||
    envelope.v !== 1 ||
    typeof envelope.file !== 'string' ||
    !envelope.file ||
    typeof envelope.kid !== 'string' ||
    !envelope.kid ||
    typeof envelope.iv !== 'string' ||
    typeof envelope.ct !== 'string'
  ) {
    throw new Error('不支持的 vault 信封格式或版本');
  }

  const key = Buffer.isBuffer(keyOrCode) ? keyOrCode : decodeRecoveryCode(String(keyOrCode));
  const actualKid = computeKid(key);
  if (actualKid !== envelope.kid) {
    throw new Error(`恢复码对应的密钥（kid=${actualKid}）与信封（kid=${envelope.kid}）不一致`);
  }

  const iv = Buffer.from(envelope.iv, 'base64');
  const ctWithTag = Buffer.from(envelope.ct, 'base64');
  if (iv.length !== GCM_IV_BYTES || ctWithTag.length < GCM_TAG_BYTES) {
    throw new Error('密文或 IV 长度无效');
  }
  const ct = ctWithTag.subarray(0, ctWithTag.length - GCM_TAG_BYTES);
  const tag = ctWithTag.subarray(ctWithTag.length - GCM_TAG_BYTES);
  const aad = `cosyee-vault|1|${envelope.file}|${envelope.kid}`;

  let plaintext;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('解密失败：密文校验不通过或文件已损坏');
  }

  let data;
  try {
    data = JSON.parse(plaintext);
  } catch {
    throw new Error('解密后的明文不是合法 JSON');
  }
  if (data && typeof data === 'object' && data.schema === 2 && Array.isArray(data.items)) {
    return unsealItemsPayload(data, key);
  }
  return data;
}

// ───────────── 旧版 2FA v2 兼容解密 ─────────────

function loadLegacyKey(keyInput) {
  if (Buffer.isBuffer(keyInput)) {
    if (keyInput.length !== 32) throw new Error('密钥长度必须为 32 字节');
    return keyInput;
  }
  const s = String(keyInput || '').trim();
  if (!s) throw new Error('缺少密钥');
  const raw = fs.existsSync(s) && fs.statSync(s).isFile() ? fs.readFileSync(s, 'utf8').trim() : s;
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32 || key.toString('base64') !== raw) {
    throw new Error('密钥格式无效（必须是 32 字节的标准 Base64 字符串或包含该密钥的文件）');
  }
  return key;
}

/**
 * 解密旧版 Cosyee 2FA v2 保管库信封（与 cosyee-2fa-decrypt.mjs 一致）。
 * @param {object} envelope
 * @param {string | Buffer} keyInput
 * @returns {{ schema: number, entries: Array<object>, groups: Array<object>, tags: Array<object> }}
 */
export function decryptLegacyV2Vault(envelope, keyInput) {
  if (!envelope || typeof envelope !== 'object') throw new Error('保管库文件不是合法 JSON 对象');
  if (envelope.format !== 'cosyee-2fa-vault' || envelope.v !== 2) {
    throw new Error(`不支持的保管库格式或版本（期望 v2，实际 ${String(envelope.v)}）`);
  }

  const key = loadLegacyKey(keyInput);
  const iv = Buffer.from(String(envelope.iv || ''), 'base64');
  const ctAll = Buffer.from(String(envelope.ct || ''), 'base64');
  if (iv.length !== 12) throw new Error('iv 长度必须为 12 字节');
  if (ctAll.length < 16) throw new Error('密文长度不合法');

  const ciphertext = ctAll.subarray(0, ctAll.length - 16);
  const authTag = ctAll.subarray(ctAll.length - 16);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  let plaintext;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('解密失败：密钥不匹配或文件已损坏');
  }

  const data = JSON.parse(plaintext);
  if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) {
    throw new Error('解密后的保管库结构不合法');
  }
  return {
    schema: data.schema ?? 2,
    entries: data.entries,
    groups: Array.isArray(data.groups) ? data.groups : [],
    tags: Array.isArray(data.tags) ? data.tags : [],
  };
}

// ───────────── 输出格式化 ─────────────

function formatHumanOutput(filePath, data) {
  const lines = [`=== ${path.basename(filePath)} ===`];
  if (data && typeof data === 'object' && data.format === 'cosyee-vault' && typeof data.shards === 'number') {
    lines.push(`manifest: schema=${data.schema}, shards=${data.shards}`);
    return `${lines.join('\n')}\n`;
  }
  if (data && typeof data === 'object' && data.schema === 2 && Array.isArray(data.types)) {
    lines.push(`类型 (${data.types.length}):`);
    for (const t of data.types) {
      lines.push(`  - ${t.key} (${t.label?.[0] ?? t.key})${t.del ? ' [已删除]' : ''}`);
    }
    const tags = Array.isArray(data.tags) ? data.tags : [];
    lines.push(`标签/分组 (${tags.length}):`);
    for (const g of tags) {
      lines.push(`  - [${g.kind?.[0] ?? 'tag'}] ${g.name} (id=${g.id?.[0] ?? ''})${g.del ? ' [已删除]' : ''}`);
    }
    return `${lines.join('\n')}\n`;
  }
  if (data && typeof data === 'object' && data.schema === 2 && Array.isArray(data.items)) {
    lines.push(`条目 (${data.items.length}):`);
    for (const item of data.items) {
      const title = item.f?.title?.[0] ?? '(无标题)';
      const types = Object.entries(item.t ?? {})
        .filter(([, v]) => Array.isArray(v) && v[0] === 1)
        .map(([k]) => k);
      const tags = Object.entries(item.g ?? {})
        .filter(([, v]) => Array.isArray(v) && v[0] === 1)
        .map(([k]) => k);
      lines.push(`- ${title} [${types.join(', ')}] (id=${item.id})${item.del ? ' [已删除]' : ''}`);
      if (tags.length > 0) lines.push(`  标签: ${tags.join(', ')}`);
      if (item.f?.note?.[0]) lines.push(`  备注: ${item.f.note[0]}`);
      for (const [k, v] of Object.entries(item.p ?? {})) {
        if (Array.isArray(v)) lines.push(`  ${k}: ${JSON.stringify(v[0])}`);
      }
      for (const [cid, v] of Object.entries(item.x ?? {})) {
        if (Array.isArray(v) && v[0]) {
          lines.push(`  自定义(${v[0].name ?? cid}): ${JSON.stringify(v[0].value ?? '')}`);
        }
      }
      const otp = buildOtpInfo(item);
      if (otp) {
        lines.push(`  otpauth: ${otp.uri}`);
        lines.push(`  验证码: ${otp.code} (剩余 ${otp.remaining}s / ${otp.period}s)`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
  lines.push(JSON.stringify(data, null, 2));
  return `${lines.join('\n')}\n`;
}

// ───────────── CLI 交互与入口 ─────────────

function readSecretFromStdin(promptText) {
  return new Promise((resolve, reject) => {
    if (process.stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
      rl.question(promptText, (answer) => {
        rl.close();
        resolve(answer.trim());
      });
      rl.on('error', reject);
      return;
    }
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').trim()));
    process.stdin.on('error', reject);
  });
}

function restorePhoto(filePath, envelope, meta, key, output) {
  if (!meta || meta.deleted || !/^[A-Za-z0-9_-]{1,128}$/.test(meta.id) ||
      envelope.file !== `blobs/${meta.id}/meta` || !Number.isInteger(meta.size) ||
      meta.size < 1 || meta.size > 8 * 1024 * 1024 || meta.chunks !== Math.ceil(meta.size / 409600)) {
    throw new Error('附件已删除或元数据无效');
  }
  const blobKey = crypto.hkdfSync('sha256', key, Buffer.alloc(0), 'cosyee-vault-blob', 32);
  const parts = [];
  for (let i = 0; i < meta.chunks; i++) {
    const chunk = fs.readFileSync(path.join(path.dirname(filePath), `${i}.bin`));
    if (chunk.length !== 40 + Math.min(409600, meta.size - i * 409600) ||
        !chunk.subarray(0, 4).equals(Buffer.from('CVB1')) ||
        chunk.subarray(4, 12).toString('hex') !== envelope.kid) {
      throw new Error('附件分块头或长度无效');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', blobKey, chunk.subarray(12, 24));
    decipher.setAAD(Buffer.from(`cosyee-vault-blob|1|${meta.id}|${i}|${envelope.kid}`));
    decipher.setAuthTag(chunk.subarray(-16));
    parts.push(decipher.update(chunk.subarray(24, -16)), decipher.final());
  }
  const photo = Buffer.concat(parts);
  if (crypto.createHash('sha256').update(photo).digest('hex') !== meta.sha256) {
    throw new Error('附件 SHA-256 校验失败');
  }
  fs.writeFileSync(output, photo, { flag: 'wx', mode: 0o600 });
}

function parseArgs(argv) {
  let output;
  const positionals = [];
  let secret = '';
  let json = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--code' || arg === '-c') {
      secret = argv[++i] ?? '';
    } else if (arg.startsWith('--code=')) {
      secret = arg.slice('--code='.length);
    } else if (arg === '--out') {
      output = argv[++i];
      if (!output) throw new Error('--out 需要指定输出文件');
    } else if (arg === '--json') {
      json = true;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, secret, json, help, output };
}

function isJsonFilePath(p) {
  if (!p) return false;
  if (p.toLowerCase().endsWith('.json')) return true;
  try {
    return fs.existsSync(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

async function main() {
  const { positionals, secret: secretOpt, json, help, output } = parseArgs(process.argv.slice(2));
  if (help || positionals.length === 0) {
    process.stderr.write(
      [
        '用法:',
        '  node cosyee-vault-decrypt.mjs blobs/<id>/meta.json --out photo.jpg [--code <recovery-code>]',
        '  node cosyee-vault-decrypt.mjs <file.json> [more.json ...] [--code <recovery-code>] [--json]',
        '  node cosyee-vault-decrypt.mjs <file.json> <recovery-code> [--json]',
        '  node cosyee-vault-decrypt.mjs <legacy-vault.json> <key.txt|base64-key> [--json]',
        '',
      ].join('\n'),
    );
    process.exit(help ? 0 : 1);
  }

  // 读取第一个文件以区分旧版 2FA v2 与新版 vault
  const firstRaw = fs.readFileSync(positionals[0], 'utf8');
  let firstJson;
  try {
    firstJson = JSON.parse(firstRaw);
  } catch {
    throw new Error(`文件不是合法 JSON: ${positionals[0]}`);
  }

  if (firstJson && typeof firstJson === 'object' && firstJson.format === 'cosyee-2fa-vault' && firstJson.v === 2) {
    const keyInput = secretOpt || positionals[1] || (await readSecretFromStdin('请输入旧版 Base64 密钥或密钥文件路径: '));
    if (!keyInput) throw new Error('缺少旧版 2FA 密钥');
    const data = decryptLegacyV2Vault(firstJson, keyInput);
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }

  // 分离文件路径与可选位置参数恢复码
  const files = [positionals[0]];
  let secretArg = secretOpt;
  for (let i = 1; i < positionals.length; i++) {
    const p = positionals[i];
    if (!secretArg && i === positionals.length - 1 && !isJsonFilePath(p)) {
      secretArg = p;
    } else {
      files.push(p);
    }
  }

  const parsedFiles = files.map((filePath, idx) => {
    if (idx === 0) return { filePath, obj: firstJson };
    const raw = fs.readFileSync(filePath, 'utf8');
    try {
      return { filePath, obj: JSON.parse(raw) };
    } catch {
      throw new Error(`文件不是合法 JSON: ${filePath}`);
    }
  });

  const needsCode = parsedFiles.some(
    ({ obj }) => obj && typeof obj === 'object' && obj.format === 'cosyee-vault' && obj.v === 1,
  );
  let keyBuf = null;
  if (needsCode) {
    const code = secretArg || (await readSecretFromStdin('请输入 14 组恢复码: '));
    if (!code) throw new Error('缺少恢复码');
    keyBuf = decodeRecoveryCode(code);
  }

  if (output) {
    if (files.length !== 1 || !keyBuf) throw new Error('--out 仅适用于单个附件 meta.json');
    const { blob } = decryptVaultEnvelope(firstJson, keyBuf);
    restorePhoto(files[0], firstJson, blob, keyBuf, output);
    return;
  }

  const results = [];
  for (const { filePath, obj } of parsedFiles) {
    if (obj && typeof obj === 'object' && obj.format === 'cosyee-vault' && obj.schema === 2 && typeof obj.shards === 'number') {
      results.push({ filePath, data: obj });
    } else if (obj && typeof obj === 'object' && obj.format === 'cosyee-vault' && obj.v === 1) {
      results.push({ filePath, data: decryptVaultEnvelope(obj, keyBuf) });
    } else {
      throw new Error(
        `不支持的文件格式 (${path.basename(filePath)}): ${String(obj?.format ?? 'unknown')} (v=${String(obj?.v ?? 'unknown')})`,
      );
    }
  }

  if (json) {
    const payload = results.length === 1 ? results[0].data : results.map((r) => ({ file: path.basename(r.filePath), data: r.data }));
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  for (const r of results) {
    process.stdout.write(formatHumanOutput(r.filePath, r.data));
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`错误: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
