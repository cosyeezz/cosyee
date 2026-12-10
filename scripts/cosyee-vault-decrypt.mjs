#!/usr/bin/env node
/**
 * Cosyee Vault 应急解密脚本（零依赖，Node 18+）
 *
 * 用法：
 *   1. 解密 vault v1 信封（输出明文 JSON）：
 *      node cosyee-vault-decrypt.mjs <file.enc.json> [recovery-code]
 *      node cosyee-vault-decrypt.mjs <file.enc.json> --code <recovery-code>
 *      echo "XXXX-XXXX-..." | node cosyee-vault-decrypt.mjs <file.enc.json>
 *
 *   2. 兼容旧版 2FA v2 保管库（cosyee-2fa-vault）：
 *      node cosyee-vault-decrypt.mjs <vault.json> <key.txt|base64-key> [--json]
 *
 * 加密参数（vault v1）：
 *   - 恢复码：32 字节数据密钥 K 的 RFC 4648 Base32（52 字符）+ SHA-256(K) Base32 前 4 字符校验码，共 14 组 × 4
 *   - kid：HMAC-SHA256(K, "cosyee-vault-kid") 前 8 字节十六进制
 *   - AES-256-GCM，12 字节 iv，ct 为 ciphertext || 16 字节 authTag，AAD = "cosyee-vault|1|<file>|<kid>"
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const VAULT_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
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

// ───────────── Vault v1 解密 ─────────────

/**
 * 解密 vault v1 远端信封 `{ format: 'cosyee-vault', v: 1, file, kid, iv, ct }`。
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

function parseArgs(argv) {
  let file = '';
  let secret = '';
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--code' || arg === '-c') {
      secret = argv[++i] ?? '';
    } else if (arg.startsWith('--code=')) {
      secret = arg.slice('--code='.length);
    } else if (arg === '--json') {
      // 保留参数兼容；默认已输出明文 JSON
    } else if (!file) {
      file = arg;
    } else if (!secret) {
      secret = arg;
    }
  }
  return { file, secret, help };
}

async function main() {
  const { file, secret: secretArg, help } = parseArgs(process.argv.slice(2));
  if (help || !file) {
    process.stderr.write(
      [
        '用法:',
        '  node cosyee-vault-decrypt.mjs <file.enc.json> [recovery-code]',
        '  node cosyee-vault-decrypt.mjs <file.enc.json> --code <recovery-code>',
        '  node cosyee-vault-decrypt.mjs <legacy-vault.json> <key.txt|base64-key>',
        '',
      ].join('\n'),
    );
    process.exit(help ? 0 : 1);
  }

  const raw = fs.readFileSync(file, 'utf8');
  let envelope;
  try {
    envelope = JSON.parse(raw);
  } catch {
    throw new Error('文件不是合法 JSON');
  }

  if (envelope && typeof envelope === 'object' && envelope.format === 'cosyee-2fa-vault' && envelope.v === 2) {
    const keyInput = secretArg || (await readSecretFromStdin('请输入旧版 Base64 密钥或密钥文件路径: '));
    if (!keyInput) throw new Error('缺少旧版 2FA 密钥');
    const data = decryptLegacyV2Vault(envelope, keyInput);
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }

  if (envelope && typeof envelope === 'object' && envelope.format === 'cosyee-vault' && envelope.v === 1) {
    const code = secretArg || (await readSecretFromStdin('请输入 14 组恢复码: '));
    if (!code) throw new Error('缺少恢复码');
    const data = decryptVaultEnvelope(envelope, code);
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }

  throw new Error(`不支持的信封格式: ${String(envelope?.format ?? 'unknown')} (v=${String(envelope?.v ?? 'unknown')})`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`错误: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
