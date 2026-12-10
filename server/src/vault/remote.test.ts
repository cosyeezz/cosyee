import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitHubClient } from '../twofa/github.js';
import { defaultCategories } from './categories.js';
import { decryptRemoteEnvelope, encryptRemoteEnvelope, generateDataKey } from './crypto.js';
import { VaultDb } from './db.js';
import { MemoryVaultKeystore } from './keystore.js';
import { VAULT_REPO_NAME, VaultRemote } from './remote.js';
import { VaultService } from './service.js';
import { FakeVaultGitHub } from './testHelpers.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-vault-remote-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('vault/remote', () => {
  it('远端文件缺失推送、提交信息固定为 sync <file>、SHA 冲突重试 3 次后成功', async () => {
    const dir = makeTmpDir();
    const ghFake = new FakeVaultGitHub();
    const gh = new GitHubClient({ fetch: ghFake.fetch, getToken: async () => 'tok' });
    const key = generateDataKey();
    const db = new VaultDb({ dbPath: path.join(dir, 'vault.db'), key, categories: defaultCategories });
    const remote = new VaultRemote({ gh, categories: defaultCategories });

    db.put('2fa.entry', 'e1', { issuer: 'GitHub', account: 'alice', secret: 'JBSWY3DPEHPK3PXP' });

    // 首次同步：仓库不存在则自动建私有仓库 + README/decrypt.mjs + 推送 2fa.json
    const r1 = await remote.syncFile(db, key, 'alice', '2fa');
    expect(r1.ok).toBe(true);
    expect(r1.pushed).toBe(true);
    expect(r1.repoRecreated).toBe(true);
    const repoName = `alice/${VAULT_REPO_NAME}`;
    expect(ghFake.repos.get(repoName)?.private).toBe(true);
    expect(ghFake.getFile(repoName, 'README.md')).toBeDefined();
    expect(ghFake.getFile(repoName, '2fa.json')).toBeDefined();

    // 提交信息必须严格为 sync 2fa
    const dataCommits = ghFake.commits.filter((c) => c.path === '2fa.json');
    expect(dataCommits.length).toBe(1);
    expect(dataCommits[0]!.message).toBe('sync 2fa');

    // 模拟 2 次 SHA 冲突（第 2 次冲突时远端混入另一条记录）
    const otherPayload = encryptRemoteEnvelope(key, '2fa', {
      schema: 1,
      cats: {
        '2fa.entry': [
          {
            id: 'e2',
            f: {
              issuer: ['Google', '1700000000099-0000-devOther'],
              secret: ['NB2HI4DTHIXS633P', '1700000000099-0000-devOther'],
            },
          },
        ],
      },
    });
    ghFake.failNextPutsWithConflict.push(
      { repo: repoName, path: '2fa.json' },
      { repo: repoName, path: '2fa.json', injectRemote: Buffer.from(JSON.stringify(otherPayload), 'utf8') },
    );

    db.put('2fa.entry', 'e3', { issuer: 'Cloudflare', secret: 'MFRGGZDFMZTWQ2LK' });
    const r2 = await remote.syncFile(db, key, 'alice', '2fa');
    expect(r2.ok).toBe(true);
    expect(db.get('2fa.entry', 'e2')?.fields.issuer).toBe('Google');
    expect(db.get('2fa.entry', 'e3')?.fields.issuer).toBe('Cloudflare');

    // 远端包含全部 3 条
    const finalRemote = decryptRemoteEnvelope(key, '2fa', ghFake.getFile(repoName, '2fa.json')!.content);
    expect(finalRemote.cats['2fa.entry']?.map((x) => x.id).sort()).toEqual(['e1', 'e2', 'e3']);
    db.close();
  });

  it('远端回退、损坏覆盖（同 kid）、kid 不同不覆盖、仓库被删重建与公开仓库中止', async () => {
    const dir = makeTmpDir();
    const ghFake = new FakeVaultGitHub();
    const gh = new GitHubClient({ fetch: ghFake.fetch, getToken: async () => 'tok' });
    const key = generateDataKey();
    const wrongKey = generateDataKey();
    const corruptEvents: string[] = [];
    const db = new VaultDb({ dbPath: path.join(dir, 'vault.db'), key, categories: defaultCategories });
    const remote = new VaultRemote({
      gh,
      categories: defaultCategories,
      onCorruptRemote: (file) => corruptEvents.push(file),
    });

    const repoName = `alice/${VAULT_REPO_NAME}`;
    db.put('2fa.entry', 'e1', { issuer: 'One', secret: 'JBSWY3DPEHPK3PXP' });
    await remote.syncFile(db, key, 'alice', '2fa');
    const snapshotBefore = Buffer.from(ghFake.getFile(repoName, '2fa.json')!.content);

    // 新增 e2 并同步
    db.put('2fa.entry', 'e2', { issuer: 'Two', secret: 'NB2HI4DTHIXS633P' });
    await remote.syncFile(db, key, 'alice', '2fa');

    // 1. 模拟远端回退到旧快照 -> 同步后本地 e2 自动写回修复
    ghFake.setFile(repoName, '2fa.json', snapshotBefore);
    const rRollback = await remote.syncFile(db, key, 'alice', '2fa');
    expect(rRollback.ok).toBe(true);
    expect(rRollback.pushed).toBe(true);
    const afterRollback = decryptRemoteEnvelope(key, '2fa', ghFake.getFile(repoName, '2fa.json')!.content);
    expect(afterRollback.cats['2fa.entry']?.map((x) => x.id).sort()).toEqual(['e1', 'e2']);

    // 2. 模拟远端 JSON 损坏 -> 自动用本地覆盖并触发 onCorruptRemote
    ghFake.setFile(repoName, '2fa.json', '{corrupt json!!!');
    const rCorrupt = await remote.syncFile(db, key, 'alice', '2fa');
    expect(rCorrupt.ok).toBe(true);
    expect(rCorrupt.corruptedOverwritten).toBe(true);
    expect(corruptEvents).toEqual(['2fa']);

    // 3. 模拟远端文件用不同 kid 加密 -> 必须报错且绝不覆盖远端！
    const foreignEnv = encryptRemoteEnvelope(wrongKey, '2fa', { schema: 1, cats: {} });
    const foreignBuf = Buffer.from(JSON.stringify(foreignEnv), 'utf8');
    ghFake.setFile(repoName, '2fa.json', foreignBuf);
    const rKid = await remote.syncFile(db, key, 'alice', '2fa');
    expect(rKid.ok).toBe(false);
    expect(rKid.error).toContain('不一致');
    expect(ghFake.getFile(repoName, '2fa.json')!.content.equals(foreignBuf)).toBe(true);

    // 4. 模拟仓库被删除 -> 自动重建私有仓库并全量写回
    ghFake.deleteRepo(repoName);
    const rRecreate = await remote.syncFile(db, key, 'alice', '2fa');
    expect(rRecreate.ok).toBe(true);
    expect(rRecreate.repoRecreated).toBe(true);
    expect(ghFake.repos.get(repoName)?.private).toBe(true);
    const afterRecreate = decryptRemoteEnvelope(key, '2fa', ghFake.getFile(repoName, '2fa.json')!.content);
    expect(afterRecreate.cats['2fa.entry']?.length).toBe(2);

    // 5. 模拟公开仓库 -> 中止并报错
    ghFake.repos.get(repoName)!.private = false;
    const rPublic = await remote.syncFile(db, key, 'alice', '2fa');
    expect(rPublic.ok).toBe(false);
    expect(rPublic.error).toContain('公开仓库');
    db.close();
  });

  it('900 KB 大小限制拒绝写入并记录 last_error，连续失败满 24h 触发 alert', async () => {
    const dir = makeTmpDir();
    const ghFake = new FakeVaultGitHub();
    const key = generateDataKey();
    let nowMs = Date.UTC(2026, 6, 1, 0, 0, 0);

    const svc = new VaultService({
      dir: () => dir,
      keystore: new MemoryVaultKeystore(key),
      fetch: ghFake.fetch,
      getToken: async () => 'tok',
      now: () => new Date(nowMs),
      debounceMs: 60_000,
      intervalMs: 0,
      snapshotIntervalMs: 0,
    });
    await svc.start();

    // 写入超过 900KB 的数据
    const huge = 'X'.repeat(950 * 1024);
    svc.put('2fa.entry', 'big', { issuer: 'Big', secret: 'JBSWY3DPEHPK3PXP', note: huge });
    const st1 = await svc.syncNow();
    const file2fa = st1.files.find((f) => f.file === '2fa')!;
    expect(file2fa.lastError).toContain('900 KB');
    expect(file2fa.failSince).toBeTruthy();
    expect(st1.alert).toBe(false);

    // 25 小时后再次检查状态：alert 变为 true
    nowMs += 25 * 60 * 60 * 1000;
    const st2 = svc.getStatus();
    expect(st2.alert).toBe(true);
    expect(st2.failingSince).toBe(file2fa.failSince);

    svc.dispose();
  });
});
