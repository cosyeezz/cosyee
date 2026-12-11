import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeKey, encryptSnapshot, generateKey } from '../twofa/crypto.js';
import type { TwoFaSnapshot } from '../twofa/types.js';
import {
  encodeRecoveryCode,
  encryptRemoteEnvelope,
  generateDataKey,
  type VaultItemsPlaintext,
  type VaultTypesPlaintext,
} from './crypto.js';
import { sealFieldValue } from './fieldcrypt.js';

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../scripts/cosyee-vault-decrypt.mjs',
);

describe('scripts/cosyee-vault-decrypt.mjs (子进程应急解密)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-vault-decrypt-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('支持 manifest.json、types.json、items-NN.json 多文件解密，自动解封 vf1 敏感参数与敏感自定义字段，并输出 otpauth:// 与 TOTP 码', () => {
    const key = generateDataKey();
    const recoveryCode = encodeRecoveryCode(key);
    const hlc = '0001710000000-0000-devA';

    const manifestObj = { format: 'cosyee-vault', schema: 2, shards: 16 };
    const manifestFile = path.join(tmpDir, 'manifest.json');
    fs.writeFileSync(manifestFile, JSON.stringify(manifestObj, null, 2));

    const typesPayload: VaultTypesPlaintext = {
      schema: 2,
      types: [
        {
          key: 'login',
          builtin: true,
          label: ['账号密码', hlc],
          params: {
            'login.username': [{ key: 'login.username', label: '用户名', kind: 'text' }, hlc],
            'login.password': [{ key: 'login.password', label: '密码', kind: 'secret' }, hlc],
          },
          order: [['login.username', 'login.password'], hlc],
          del: null,
        },
      ],
      tags: [
        {
          name: '工作/云服务',
          id: ['grp-1', hlc],
          kind: ['group', hlc],
          label: ['云服务', hlc],
          parent: ['工作', hlc],
          color: [null, hlc],
          sort: [1, hlc],
          del: null,
        },
      ],
    };
    const typesEnv = encryptRemoteEnvelope(key, 'types', typesPayload);
    const typesFile = path.join(tmpDir, 'types.json');
    fs.writeFileSync(typesFile, JSON.stringify(typesEnv, null, 2));

    const sealedSeed = sealFieldValue(key, 'item-otp-1', 'otp.seed', 'JBSWY3DPEHPK3PXP');
    const sealedPwd = sealFieldValue(key, 'item-otp-1', 'login.password', 'SuperSecret#99');
    const sealedCustom = sealFieldValue(key, 'item-otp-1', 'cf-recovery', 'REC-1234-5678');

    const itemsPayload: VaultItemsPlaintext = {
      schema: 2,
      items: [
        {
          id: 'item-otp-1',
          f: {
            title: ['GitHub', hlc],
            note: ['主力账号', hlc],
          },
          t: { login: [1, hlc], otp: [1, hlc] },
          g: { '工作/云服务': [1, hlc] },
          p: {
            'login.username': ['alice@example.com', hlc],
            'login.password': [sealedPwd, hlc],
            'otp.seed': [sealedSeed, hlc],
            'otp.algorithm': ['SHA1', hlc],
            'otp.digits': [6, hlc],
            'otp.period': [30, hlc],
          },
          x: {
            'cf-recovery': [{ name: '恢复码', value: sealedCustom, sensitive: true }, hlc],
          },
          u: { pinned: [true, hlc] },
          c: { uses: { devA: 3 } },
          del: null,
          mergedInto: null,
        },
      ],
    };
    const itemsEnv = encryptRemoteEnvelope(key, 'items-03', itemsPayload);
    const itemsFile = path.join(tmpDir, 'items-03.json');
    fs.writeFileSync(itemsFile, JSON.stringify(itemsEnv, null, 2));

    // 1. 单独传 manifest.json 不需要恢复码
    const resManifest = spawnSync(process.execPath, [SCRIPT_PATH, manifestFile, '--json'], { encoding: 'utf8' });
    expect(resManifest.status).toBe(0);
    expect(JSON.parse(resManifest.stdout)).toEqual(manifestObj);

    // 2. --json 解密 items-03.json（小写恢复码容错），确认 vf1 密封串均已解开为明文
    const resItemsJson = spawnSync(
      process.execPath,
      [SCRIPT_PATH, itemsFile, '--code', recoveryCode.toLowerCase(), '--json'],
      { encoding: 'utf8' },
    );
    expect(resItemsJson.status).toBe(0);
    const parsedItems = JSON.parse(resItemsJson.stdout);
    expect(parsedItems.schema).toBe(2);
    expect(parsedItems.items[0].p['otp.seed'][0]).toBe('JBSWY3DPEHPK3PXP');
    expect(parsedItems.items[0].p['login.password'][0]).toBe('SuperSecret#99');
    expect(parsedItems.items[0].x['cf-recovery'][0].value).toBe('REC-1234-5678');

    // 3. 默认人类可读模式：一次传多个文件（manifest + types + items），输出含明文、otpauth:// 和 6 位验证码
    const resHuman = spawnSync(process.execPath, [SCRIPT_PATH, manifestFile, typesFile, itemsFile], {
      input: `${recoveryCode}\n`,
      encoding: 'utf8',
    });
    expect(resHuman.status).toBe(0);
    expect(resHuman.stdout).toContain('manifest: schema=2, shards=16');
    expect(resHuman.stdout).toContain('工作/云服务');
    expect(resHuman.stdout).toContain('SuperSecret#99');
    expect(resHuman.stdout).toContain('REC-1234-5678');
    expect(resHuman.stdout).toContain('otpauth://totp/');
    expect(resHuman.stdout).toContain('secret=JBSWY3DPEHPK3PXP');
    expect(resHuman.stdout).toMatch(/验证码:\s*\d{6}\s*\(/);

    // 4. 恢复码校验和错误 -> 非 0 退出
    const badCode = `${recoveryCode.slice(0, -1)}${recoveryCode.endsWith('A') ? 'B' : 'A'}`;
    const resBad = spawnSync(process.execPath, [SCRIPT_PATH, itemsFile, '--code', badCode], {
      encoding: 'utf8',
    });
    expect(resBad.status).not.toBe(0);
    expect(resBad.stderr).toContain('校验失败');

    // 5. 另一把合法恢复码（kid 不一致）-> 非 0 退出
    const otherCode = encodeRecoveryCode(generateDataKey());
    const resWrongKey = spawnSync(process.execPath, [SCRIPT_PATH, itemsFile, otherCode], {
      encoding: 'utf8',
    });
    expect(resWrongKey.status).not.toBe(0);
    expect(resWrongKey.stderr).toContain('不一致');
  });

  it('兼容旧版 2FA v2 保管库信封', () => {
    const key = generateKey();
    const snap: TwoFaSnapshot = {
      schema: 2,
      entries: [
        {
          id: 'legacy-1',
          issuer: 'Cloudflare',
          account: 'ops@example.com',
          secret: 'JBSWY3DPEHPK3PXP',
          algorithm: 'SHA1',
          digits: 6,
          period: 30,
          groupId: null,
          tags: [],
          note: 'old',
          pinned: false,
          sort: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          deletedAt: null,
          version: 1,
        },
      ],
      groups: [],
      tags: [],
    };
    const v2Env = encryptSnapshot(snap, key);
    const v2File = path.join(tmpDir, 'vault.json');
    fs.writeFileSync(v2File, JSON.stringify(v2Env));

    const res = spawnSync(process.execPath, [SCRIPT_PATH, v2File, encodeKey(key)], {
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(snap);
  });
});
