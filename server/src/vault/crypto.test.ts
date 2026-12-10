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
} from './crypto.js';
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

describe('vault/crypto', () => {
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
    const idx = 0;
    chars[idx] = chars[idx] === 'A' ? 'B' : 'A';
    expect(() => decodeRecoveryCode(chars.join(''))).toThrow(/校验失败|非法/);

    // 修改校验组
    const badCheck = code.slice(0, -1) + (code.endsWith('A') ? 'B' : 'A');
    expect(() => decodeRecoveryCode(badCheck)).toThrow(/校验失败/);

    // 长度不对
    expect(() => decodeRecoveryCode('ABCD-EFGH')).toThrow(/长度无效/);
  });

  it('远端文件信封加解密、AAD 绑定、kid 不一致与损坏区分', () => {
    const k1 = generateDataKey();
    const k2 = generateDataKey();
    const payload = {
      schema: 1 as const,
      cats: {
        '2fa.entry': [{ id: 'e1', f: { issuer: ['GitHub', '1700000000000-0000-dev1'] as [unknown, string] } }],
      },
    };
    const env = encryptRemoteEnvelope(k1, '2fa', payload);
    expect(env.format).toBe('cosyee-vault');
    expect(env.v).toBe(1);
    expect(env.file).toBe('2fa');
    expect(env.kid).toBe(computeKid(k1));

    const dec = decryptRemoteEnvelope(k1, '2fa', JSON.stringify(env));
    expect(dec).toEqual(payload);

    // 用另一把密钥解应抛 VaultKidMismatchError
    expect(() => decryptRemoteEnvelope(k2, '2fa', JSON.stringify(env))).toThrow(VaultKidMismatchError);

    // 文件名不匹配应抛 VaultCorruptError
    expect(() => decryptRemoteEnvelope(k1, 'mail', JSON.stringify(env))).toThrow(VaultCorruptError);

    // 篡改密文（同 kid）应抛 VaultCorruptError
    const ctBuf = Buffer.from(env.ct, 'base64');
    ctBuf[0] = ctBuf[0]! ^ 0xff;
    const tampered = { ...env, ct: ctBuf.toString('base64') };
    expect(() => decryptRemoteEnvelope(k1, '2fa', JSON.stringify(tampered))).toThrow(VaultCorruptError);
  });

  it('本地 DB 行加密绑定 AAD（cat 与 id）及自然键 HMAC', () => {
    const key = generateDataKey();
    const blob = encryptDbBody(key, '2fa.entry', 'id-1', '{"f":{}}');
    expect(decryptDbBody(key, '2fa.entry', 'id-1', blob)).toBe('{"f":{}}');
    expect(() => decryptDbBody(key, '2fa.entry', 'id-2', blob)).toThrow(VaultCorruptError);
    expect(() => decryptDbBody(key, 'mail.account', 'id-1', blob)).toThrow(VaultCorruptError);

    const nk1 = computeNaturalKeyHmac(key, 'mail.account', 'alice@example.com');
    const nk2 = computeNaturalKeyHmac(key, 'mail.account', 'alice@example.com');
    const nk3 = computeNaturalKeyHmac(key, 'mail.account', 'bob@example.com');
    expect(nk1).toBe(nk2);
    expect(nk1).not.toBe(nk3);
  });

  it('vault.change 邮件加密与解密', () => {
    const key = generateDataKey();
    const other = generateDataKey();
    const payload = { schema: 1 as const, cats: { 'mail.account': [] } };
    const env = encryptMailChange(key, 'mail', payload);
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
