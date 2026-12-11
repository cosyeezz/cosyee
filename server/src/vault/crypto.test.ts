import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  VaultCorruptError,
  VaultKidMismatchError,
  computeKid,
  computeNaturalKeyHmac,
  decodeRecoveryCode,
  decryptDbBody,
  decryptMailChange,
  decryptRemoteEnvelope,
  encodeRecoveryCode,
  encryptDbBody,
  encryptMailChange,
  encryptRemoteEnvelope,
  generateDataKey,
  generateEphemeralKeyPair,
  openKeyGrant,
  sealKeyGrant,
  type VaultItemsPlaintext,
  type VaultTypesPlaintext,
} from './crypto.js';
import {
  FIELD_SEAL_PREFIX,
  deriveFieldKey,
  isSealedValue,
  sealFieldValue,
  unsealFieldValue,
} from './fieldcrypt.js';
import { FileVaultKeystore, type DpapiRunner } from './keystore.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-vault-crypto-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('vault/crypto & fieldcrypt', () => {
  it('生成 32 字节密钥与稳定的 16 字符十六进制 kid', () => {
    const k1 = generateDataKey();
    const k2 = generateDataKey();
    expect(k1.length).toBe(32);
    expect(k1.equals(k2)).toBe(false);

    const kid1 = computeKid(k1);
    const kid1Again = computeKid(k1);
    const kid2 = computeKid(k2);
    expect(kid1).toMatch(/^[0-9a-f]{16}$/);
    expect(kid1).toBe(kid1Again);
    expect(kid1).not.toBe(kid2);
  });

  it('恢复码编解码：13 组密钥 + 1 组校验，忽略大小写/空格/连字符，篡改必失败', () => {
    const key = generateDataKey();
    const code = encodeRecoveryCode(key);
    const groups = code.split('-');
    expect(groups.length).toBe(14);
    expect(groups.every((g) => /^[A-Z2-7]{4}$/.test(g))).toBe(true);

    // 大小写、空格、去连字符均可解码
    const noisy = '  ' + code.toLowerCase().replace(/-/g, ' ') + '\n';
    expect(decodeRecoveryCode(noisy).equals(key)).toBe(true);
    expect(decodeRecoveryCode(code.replace(/-/g, '')).equals(key)).toBe(true);

    // 修改任意 1 个字符应触发校验失败
    const chars = code.split('');
    chars[0] = chars[0] === 'A' ? 'B' : 'A';
    expect(() => decodeRecoveryCode(chars.join(''))).toThrow(/校验失败|非法/);

    // 修改校验组
    const badCheck = code.slice(0, -1) + (code.endsWith('A') ? 'B' : 'A');
    expect(() => decodeRecoveryCode(badCheck)).toThrow(/校验失败/);

    // 长度不对
    expect(() => decodeRecoveryCode('ABCD-EFGH')).toThrow(/长度无效/);
  });

  it('远端文件信封加解密（schema 2）、AAD 绑定、kid 不一致与损坏区分', () => {
    const k1 = generateDataKey();
    const k2 = generateDataKey();
    const payload: VaultItemsPlaintext = {
      schema: 2,
      items: [
        {
          id: 'item-1',
          f: { title: ['GitHub', '1700000000000-0000-dev1'] },
          t: { login: [1, '1700000000000-0000-dev1'] },
          g: {},
          p: { 'login.username': ['alice', '1700000000000-0000-dev1'] },
        },
      ],
    };
    const env = encryptRemoteEnvelope(k1, 'items-00', payload);
    expect(env.format).toBe('cosyee-vault');
    expect(env.v).toBe(1);
    expect(env.file).toBe('items-00');
    expect(env.kid).toBe(computeKid(k1));

    const dec = decryptRemoteEnvelope(k1, 'items-00', JSON.stringify(env));
    expect(dec).toEqual(payload);

    // 用另一把密钥解应抛 VaultKidMismatchError
    expect(() => decryptRemoteEnvelope(k2, 'items-00', JSON.stringify(env))).toThrow(VaultKidMismatchError);

    // 文件名不匹配应抛 VaultCorruptError
    expect(() => decryptRemoteEnvelope(k1, 'items-01', JSON.stringify(env))).toThrow(VaultCorruptError);

    // 篡改密文（同 kid）应抛 VaultCorruptError
    const ctBuf = Buffer.from(env.ct, 'base64');
    ctBuf[0] = ctBuf[0]! ^ 0xff;
    const tampered = { ...env, ct: ctBuf.toString('base64') };
    expect(() => decryptRemoteEnvelope(k1, 'items-00', JSON.stringify(tampered))).toThrow(VaultCorruptError);

    // types 文件同样适用
    const typesPayload: VaultTypesPlaintext = { schema: 2, types: [], tags: [] };
    const typesEnv = encryptRemoteEnvelope(k1, 'types', typesPayload);
    expect(decryptRemoteEnvelope(k1, 'types', JSON.stringify(typesEnv))).toEqual(typesPayload);
  });

  it('本地 DB 行加密绑定 AAD（scope 与 id）及自然键 HMAC', () => {
    const key = generateDataKey();
    const blob = encryptDbBody(key, 'item', 'id-1', '{"f":{}}');
    expect(decryptDbBody(key, 'item', 'id-1', blob)).toBe('{"f":{}}');
    expect(() => decryptDbBody(key, 'item', 'id-2', blob)).toThrow(VaultCorruptError);
    expect(() => decryptDbBody(key, 'type', 'id-1', blob)).toThrow(VaultCorruptError);

    const nk1 = computeNaturalKeyHmac(key, 'mail:alice@example.com');
    const nk2 = computeNaturalKeyHmac(key, 'mail:alice@example.com');
    const nk3 = computeNaturalKeyHmac(key, 'mail:bob@example.com');
    expect(nk1).toBe(nk2);
    expect(nk1).not.toBe(nk3);
  });

  it('vault.change 邮件加密与解密', () => {
    const key = generateDataKey();
    const other = generateDataKey();
    const payload: VaultItemsPlaintext = { schema: 2, items: [] };
    const env = encryptMailChange(key, 'items-00', payload);
    expect(decryptMailChange(key, env)).toEqual(payload);
    expect(() => decryptMailChange(other, env)).toThrow(VaultKidMismatchError);
  });

  it('X25519 + HKDF 密钥封装与解封（防错配与篡改）', () => {
    const dataKey = generateDataKey();
    const kid = computeKid(dataKey);
    const joiner = generateEphemeralKeyPair();
    const otherJoiner = generateEphemeralKeyPair();

    const grant = sealKeyGrant(dataKey, joiner.publicKey);
    expect(grant.kid).toBe(kid);

    // 正确接收方解封成功
    const opened = openKeyGrant(joiner, grant, kid);
    expect(opened.equals(dataKey)).toBe(true);

    // 换一个密钥对无法解封
    expect(() => openKeyGrant(otherJoiner, grant, kid)).toThrow(VaultCorruptError);

    // 期望 kid 不一致
    expect(() => openKeyGrant(joiner, grant, '0000000000000000')).toThrow(VaultKidMismatchError);

    // 篡改密文
    const ctBuf = Buffer.from(grant.ct, 'base64');
    ctBuf[0] = ctBuf[0]! ^ 0x01;
    expect(() => openKeyGrant(joiner, { ...grant, ct: ctBuf.toString('base64') }, kid)).toThrow(VaultCorruptError);
  });

  it('fieldcrypt：vf1 密封、AAD 绑定条目与字段、挪位或换密钥必解不开', () => {
    const k1 = generateDataKey();
    const k2 = generateDataKey();
    expect(deriveFieldKey(k1).length).toBe(32);
    expect(deriveFieldKey(k1).equals(k1)).toBe(false);

    const secret = 'JBSWY3DPEHPK3PXP-super-secret';
    const sealed1 = sealFieldValue(k1, 'item-A', 'otp.secret', secret);
    const sealed2 = sealFieldValue(k1, 'item-A', 'otp.secret', secret);
    expect(sealed1.startsWith(FIELD_SEAL_PREFIX)).toBe(true);
    expect(isSealedValue(sealed1)).toBe(true);
    expect(isSealedValue(secret)).toBe(false);
    // 随机 IV，两次密封结果不同且不含明文
    expect(sealed1).not.toBe(sealed2);
    expect(sealed1.includes(secret)).toBe(false);

    // 原条目原字段解封成功
    expect(unsealFieldValue(k1, 'item-A', 'otp.secret', sealed1)).toBe(secret);

    // 挪到别的条目下解不开
    expect(() => unsealFieldValue(k1, 'item-B', 'otp.secret', sealed1)).toThrow(VaultCorruptError);
    // 挪到别的字段下解不开
    expect(() => unsealFieldValue(k1, 'item-A', 'login.password', sealed1)).toThrow(VaultCorruptError);
    // 换密钥解不开
    expect(() => unsealFieldValue(k2, 'item-A', 'otp.secret', sealed1)).toThrow(VaultCorruptError);
    // 非 vf1 前缀解不开
    expect(() => unsealFieldValue(k1, 'item-A', 'otp.secret', 'plain-value')).toThrow(VaultCorruptError);
  });

  it('FileVaultKeystore：Windows DPAPI 注入替身与非 Windows 文件存取', async () => {
    const dir = makeTmpDir();
    const key = generateDataKey();

    // 模拟 Windows DPAPI（简单 XOR 替身）
    const fakeDpapi: DpapiRunner = {
      protect: async (buf) => Buffer.from(buf.map((b) => b ^ 0x5a)),
      unprotect: async (buf) => Buffer.from(buf.map((b) => b ^ 0x5a)),
    };
    const winStore = new FileVaultKeystore(dir, { platform: 'win32', dpapi: fakeDpapi });
    expect(winStore.exists()).toBe(false);
    expect(await winStore.load()).toBeNull();
    await winStore.save(key);
    expect(winStore.exists()).toBe(true);
    // 磁盘内容不是明文密钥
    const diskBytes = fs.readFileSync(winStore.filePath);
    expect(diskBytes.equals(key)).toBe(false);
    expect((await winStore.load())?.equals(key)).toBe(true);

    // 模拟 Linux 0600 文件
    const linuxDir = makeTmpDir();
    const linuxStore = new FileVaultKeystore(linuxDir, { platform: 'linux' });
    await linuxStore.save(key);
    expect((await linuxStore.load())?.equals(key)).toBe(true);
  });
});
