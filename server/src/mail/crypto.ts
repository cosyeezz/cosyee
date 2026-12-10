// 邮箱凭据 AES-256-GCM 加解密（复用 twofa/crypto.ts 的常量与密钥编解码）
import crypto from 'node:crypto';
import {
  GCM_TAG_BYTES,
  IV_BYTES,
  KEY_BYTES,
  decodeKey,
  decodeStrictBase64,
  encodeKey,
  generateKey,
} from '../twofa/crypto.js';
import type { EncryptedSecret } from './types.js';

export { GCM_TAG_BYTES, IV_BYTES, KEY_BYTES, decodeKey, encodeKey, generateKey };

/** 用 AES-256-GCM 加密明文字符串，返回 base64 编码的 { iv, tag, data } */
export function encryptString(plaintext: string, key: Buffer): EncryptedSecret {
  if (key.length !== KEY_BYTES) {
    throw new Error(`密钥长度必须为 ${KEY_BYTES} 字节`);
  }
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  };
}

/** 解密 { iv, tag, data } 密文对象，返回明文字符串 */
export function decryptString(secret: EncryptedSecret, key: Buffer): string {
  if (key.length !== KEY_BYTES) {
    throw new Error(`密钥长度必须为 ${KEY_BYTES} 字节`);
  }
  if (!secret || typeof secret !== 'object') {
    throw new Error('凭据密文格式无效');
  }
  const iv = decodeStrictBase64(secret.iv);
  if (!iv || iv.length !== IV_BYTES) {
    throw new Error('凭据密文 iv 格式无效');
  }
  const tag = decodeStrictBase64(secret.tag);
  if (!tag || tag.length !== GCM_TAG_BYTES) {
    throw new Error('凭据密文 tag 格式无效');
  }
  let data: Buffer;
  if (secret.data === '') {
    data = Buffer.alloc(0);
  } else {
    const decoded = decodeStrictBase64(secret.data);
    if (!decoded) {
      throw new Error('凭据密文 data 格式无效');
    }
    data = decoded;
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('邮箱凭据解密失败（密钥不匹配或文件已损坏）');
  }
}
