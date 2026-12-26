import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pathKey } from '../paths.js';
import { AccountDatabase } from './database.js';
import {
  allocateStagingDir,
  cleanupStagingDirs,
  clearStagingMarker,
  discardStagingDir,
  discardStagingDirSync,
  hasStagingMarker,
  LOGIN_STAGING_MARKER,
  writeStagingMarker,
} from './loginStaging.js';

const linkType = process.platform === 'win32' ? 'junction' : 'dir';

function assertSafeTempDir(dir: string): void {
  const base = os.tmpdir();
  const rel = path.relative(base, dir);
  if (!dir.includes('cosyee-') || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`测试临时目录不安全: ${dir}`);
  }
}

describe('loginStaging 登录暂存与启动清理', () => {
  let tmp: string;
  let root: string;
  let db: AccountDatabase;

  beforeEach(() => {
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-staging-')));
    root = path.join(tmp, 'accounts');
    fs.mkdirSync(root, { recursive: true });
    db = new AccountDatabase({ file: ':memory:' });
  });

  afterEach(() => {
    db.close();
    assertSafeTempDir(tmp);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('allocateStagingDir 创建带标记的唯一目录，clearStagingMarker 后标记消失', () => {
    const res = allocateStagingDir({ root, family: 'claude', db, flowId: 'flow-1' });
    expect(path.dirname(res.dir)).toBe(root);
    expect(hasStagingMarker(res.dir)).toBe(true);
    const raw = JSON.parse(fs.readFileSync(path.join(res.dir, LOGIN_STAGING_MARKER), 'utf8'));
    expect(raw).toMatchObject({ version: 1, family: 'claude', flowId: 'flow-1' });

    clearStagingMarker(res.dir);
    expect(hasStagingMarker(res.dir)).toBe(false);
    // 幂等
    clearStagingMarker(res.dir);
  });

  it('discardStagingDir / discardStagingDirSync 只删未登记的目录，已登记或墓碑不删', async () => {
    const a = allocateStagingDir({ root, family: 'agy', db });
    expect(await discardStagingDir({ dir: a.dir, root, family: 'agy', db })).toBe(true);
    expect(fs.existsSync(a.dir)).toBe(false);

    const b = allocateStagingDir({ root, family: 'agy', db });
    db.write([{ op: 'add', family: 'agy', account: { id: b.id, dir: b.dir, label: '', createdAt: 1 } }]);
    expect(discardStagingDirSync({ dir: b.dir, root, family: 'agy', db })).toBe(false);
    expect(fs.existsSync(b.dir)).toBe(true);

    // 软移除（墓碑）同样不能丢弃
    db.write([{ op: 'remove', key: { family: 'agy', id: b.id }, at: 2 }]);
    expect(await discardStagingDir({ dir: b.dir, root, family: 'agy', db })).toBe(false);
    expect(fs.existsSync(b.dir)).toBe(true);
  });

  it('cleanupStagingDirs：同时满足在根内、有标记、账号表含墓碑无登记才删', () => {
    // 1. 合格的崩溃暂存目录（含半成品文件）-> 应删除
    const crash = allocateStagingDir({ root, family: 'codex', db, flowId: 'crashed' });
    fs.writeFileSync(path.join(crash.dir, 'partial.tmp'), 'half');

    // 2. 无标记目录 -> 不删
    const noMarker = path.join(root, 'aaaa1111');
    fs.mkdirSync(noMarker, { recursive: true });
    fs.writeFileSync(path.join(noMarker, 'keep.txt'), 'keep');

    // 3. 有标记但已在账号表登记 -> 不删
    const registered = allocateStagingDir({ root, family: 'codex', db });
    db.write([{ op: 'add', family: 'codex', account: { id: registered.id, dir: registered.dir, label: '', createdAt: 1 } }]);

    // 4. 有标记且是墓碑（已软移除）-> 不删
    const tombstone = allocateStagingDir({ root, family: 'codex', db });
    db.write([
      { op: 'add', family: 'codex', account: { id: tombstone.id, dir: tombstone.dir, label: '', createdAt: 1 } },
      { op: 'remove', key: { family: 'codex', id: tombstone.id }, at: 10 },
    ]);

    // 5. 有标记但是正在进行中的登录 -> 不删
    const active = allocateStagingDir({ root, family: 'codex', db });

    // 6. 有标记但是目录名非法（default / shared / 含下划线）-> 不删
    const badName = path.join(root, 'bad_name');
    fs.mkdirSync(badName, { recursive: true });
    writeStagingMarker(badName, 'codex');

    const result = cleanupStagingDirs({
      roots: [root],
      family: 'codex',
      db,
      activeDirs: new Set([pathKey(active.dir)]),
    });

    expect(result.cleaned).toEqual([crash.id]);
    expect(fs.existsSync(crash.dir)).toBe(false);
    expect(fs.existsSync(noMarker)).toBe(true);
    expect(fs.existsSync(registered.dir)).toBe(true);
    expect(fs.existsSync(tombstone.dir)).toBe(true);
    expect(fs.existsSync(active.dir)).toBe(true);
    expect(fs.existsSync(badName)).toBe(true);
  });

  it.each(['root', 'ancestor', 'child'] as const)(
    'cleanupStagingDirs：不删除 %s 含符号链接/junction 指向外部的目录',
    (position) => {
      const outside = path.join(tmp, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      const testRoot = path.join(tmp, 'link-parent', 'accounts');
      const link = position === 'root'
        ? testRoot
        : position === 'ancestor'
          ? path.dirname(testRoot)
          : path.join(testRoot, 'deadbeef');
      const target = position === 'child'
        ? outside
        : position === 'ancestor'
          ? path.join(outside, 'accounts', 'deadbeef')
          : path.join(outside, 'deadbeef');

      fs.mkdirSync(target, { recursive: true });
      writeStagingMarker(target, 'claude');
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(outside, link, linkType);

      const skipped: Array<{ name: string; reason: string }> = [];
      const result = cleanupStagingDirs({
        roots: [testRoot],
        family: 'claude',
        db,
        onSkip: (reason, name) => skipped.push({ name, reason }),
      });

      expect(result.cleaned).toEqual([]);
      expect(fs.existsSync(target)).toBe(true);
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(skipped.length).toBeGreaterThan(0);
    },
  );

  it('cleanupStagingDirs：数据库查询异常时一律保留不删', () => {
    const crash = allocateStagingDir({ root, family: 'pi', db });
    const spy = vi.spyOn(db, 'hasReservedDir').mockImplementation(() => {
      throw new Error('db busy');
    });
    const result = cleanupStagingDirs({ roots: [root], family: 'pi', db });
    spy.mockRestore();

    expect(result.cleaned).toEqual([]);
    expect(result.skipped).toContainEqual({ name: crash.id, reason: 'db-check-failed' });
    expect(fs.existsSync(crash.dir)).toBe(true);
  });
});
