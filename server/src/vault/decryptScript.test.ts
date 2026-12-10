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
  type VaultRemotePlaintext,
} from './crypto.js';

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

  it('通过 --code 参数与 stdin 解密 vault v1 信封并输出明文 JSON', () => {
    const key = generateDataKey();
    const recoveryCode = encodeRecoveryCode(key);
    const payload: VaultRemotePlaintext = {
      schema: 1,
      cats: {
        '2fa.entry': [
          {
            id: 'e1',
            f: {
              issuer: ['GitHub', '0001710000000-0000-devA'],
              account: ['alice@example.com', '0001710000000-0000-devA'],
              secret: ['JBSWY3DPEHPK3PXP', '0001710000000-0000-devA'],
            },
            c: { uses: { devA: 3 } },
          },
        ],
      },
    };
    const envelope = encryptRemoteEnvelope(key, '2fa', payload);
    const encFile = path.join(tmpDir, '2fa.json');
    fs.writeFileSync(encFile, JSON.stringify(envelope, null, 2));

    // 1. --code 参数（支持小写和空格容错）
    const res1 = spawnSync(process.execPath, [SCRIPT_PATH, encFile, '--code', recoveryCode.toLowerCase()], {
      encoding: 'utf8',
    });
    expect(res1.status).toBe(0);
    expect(JSON.parse(res1.stdout)).toEqual(payload);

    // 2. 通过 stdin 传入恢复码
    const res2 = spawnSync(process.execPath, [SCRIPT_PATH, encFile], {
      input: `${recoveryCode}\n`,
      encoding: 'utf8',
    });
    expect(res2.status).toBe(0);
    expect(JSON.parse(res2.stdout)).toEqual(payload);

    // 3. 恢复码校验和错误 -> 非 0 退出
    const badCode = `${recoveryCode.slice(0, -1)}${recoveryCode.endsWith('A') ? 'B' : 'A'}`;
    const resBad = spawnSync(process.execPath, [SCRIPT_PATH, encFile, '--code', badCode], {
      encoding: 'utf8',
    });
    expect(resBad.status).not.toBe(0);
    expect(resBad.stderr).toContain('校验失败');

    // 4. 另一把合法恢复码（kid 不一致）-> 非 0 退出
    const otherCode = encodeRecoveryCode(generateDataKey());
    const resWrongKey = spawnSync(process.execPath, [SCRIPT_PATH, encFile, otherCode], {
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
