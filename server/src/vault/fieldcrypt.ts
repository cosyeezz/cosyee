// 通用加密存储 vault 字段级加密（方案 6.3）：
// 子密钥 K_field = HKDF-SHA256(K, info="cosyee-vault-field")
// 密封串："vf1:" + base64url(iv ‖ ct ‖ tag)，AES-256-GCM，AAD = "vault-field|<条目 id>|<参数键或自定义字段 id>"
import crypto from 'node:crypto';
import { VAULT_KEY_BYTES, VaultCorruptError } from './crypto.js';

export const FIELD_SEAL_PREFIX = 'vf1:';
const FIELD_HKDF_INFO = 'cosyee-vault-field';
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

function assertDataKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== VAULT_KEY_BYTES) {
    throw new Error(`数据密钥长度无效，应为 ${VAULT_KEY_BYTES} 字节`);
  }
}

/** 派生字段级加密子密钥 K_field */
export function deriveFieldKey(dataKey: Buffer): Buffer {
  assertDataKey(dataKey);
  return Buffer.from(crypto.hkdfSync('sha256', dataKey, Buffer.alloc(0), FIELD_HKDF_INFO, 32));
}

/** 判断值是否已为 vf1: 密封串 */
export function isSealedValue(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(FIELD_SEAL_PREFIX);
}

/** 密封单个敏感参数或敏感自定义字段值，AAD 绑定条目 id 与参数键/自定义字段 id */
export function sealFieldValue(
  dataKey: Buffer,
  itemId: string,
  fieldKey: string,
  plaintext: string,
): string {
  if (!itemId || !fieldKey) {
    throw new Error('密封敏感字段时缺少 itemId 或 fieldKey');
  }
  const fieldKeyBuf = deriveFieldKey(dataKey);
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const aad = `vault-field|${itemId}|${fieldKey}`;
  const cipher = crypto.createCipheriv('aes-256-gcm', fieldKeyBuf, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return FIELD_SEAL_PREFIX + Buffer.concat([iv, ct, tag]).toString('base64url');
}

/** 解封单个敏感值；若被篡改或挪到别的条目/参数下，AAD 校验失败并抛出 VaultCorruptError */
export function unsealFieldValue(
  dataKey: Buffer,
  itemId: string,
  fieldKey: string,
  sealed: string,
): string {
  if (!isSealedValue(sealed)) {
    throw new VaultCorruptError('敏感字段密封串前缀无效');
  }
  const fieldKeyBuf = deriveFieldKey(dataKey);
  const raw = Buffer.from(sealed.slice(FIELD_SEAL_PREFIX.length), 'base64url');
  if (raw.length < GCM_IV_BYTES + GCM_TAG_BYTES) {
    throw new VaultCorruptError('敏感字段密封串长度无效');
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
    throw new VaultCorruptError('敏感字段解封失败');
  }
}
