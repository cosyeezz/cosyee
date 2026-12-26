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
  verifyStagingMarker,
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

  it('延迟清理时账号库已关闭：不抛错、不删目录，下次启动再清理', async () => {
    const { dir } = allocateStagingDir({ root, family: 'agy', db, mark: false });
    const reasons: string[] = [];
    const opts = {
      dir, root, family: 'agy' as const, onSkip: (reason: string) => { reasons.push(reason); },
      db: (): AccountDatabase => { throw new Error('账号库未成功加载或已关闭'); },
    };
    expect(await discardStagingDir(opts)).toBe(false);
    expect(discardStagingDirSync(opts)).toBe(false);
    expect(reasons).toEqual(['db-check-failed', 'db-check-failed']);
    expect(fs.existsSync(dir)).toBe(true);
    expect(await discardStagingDir({ ...opts, db: () => db })).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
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

  it('返工4 第 4 项：discardStagingDir / cleanupStagingDirs 必须核对标记归属（缺标记、链接、坏 JSON、错误 version/family/flowId 一律不删）', async () => {
    // 1. 无标记目录 -> 流程传 requireFlowId 时 discardStagingDir / discardStagingDirSync 均不删
    const noMarkerDir = path.join(root, 'aaaa2222');
    fs.mkdirSync(noMarkerDir, { recursive: true });
    const skipReasons: string[] = [];
    expect(discardStagingDirSync({
      dir: noMarkerDir,
      root,
      family: 'claude',
      db,
      requireFlowId: 'flow-expected',
      onSkip: r => skipReasons.push(r),
    })).toBe(false);
    expect(await discardStagingDir({
      dir: noMarkerDir,
      root,
      family: 'claude',
      db,
      requireFlowId: 'flow-expected',
      onSkip: r => skipReasons.push(r),
    })).toBe(false);
    expect(fs.existsSync(noMarkerDir)).toBe(true);
    expect(skipReasons).toEqual(['no-marker', 'no-marker']);

    // 1b. 旧管理器以 mark: false 分配的目录不传 requireFlowId 时仍可丢弃
    const legacyUnmarked = allocateStagingDir({ root, family: 'claude', db, mark: false });
    expect(discardStagingDirSync({
      dir: legacyUnmarked.dir,
      root,
      family: 'claude',
      db,
    })).toBe(true);
    expect(fs.existsSync(legacyUnmarked.dir)).toBe(false);

    // 2. 损坏 JSON 标记 -> 不删
    const badJsonDir = path.join(root, 'aaaa3333');
    fs.mkdirSync(badJsonDir, { recursive: true });
    fs.writeFileSync(path.join(badJsonDir, LOGIN_STAGING_MARKER), '{broken', 'utf8');
    expect(verifyStagingMarker(badJsonDir, 'claude')).toEqual({ ok: false, reason: 'marker-invalid-json' });
    expect(await discardStagingDir({ dir: badJsonDir, root, family: 'claude', db })).toBe(false);
    expect(fs.existsSync(badJsonDir)).toBe(true);

    // 3. version 不匹配 -> 不删
    const badVerDir = path.join(root, 'aaaa4444');
    fs.mkdirSync(badVerDir, { recursive: true });
    fs.writeFileSync(
      path.join(badVerDir, LOGIN_STAGING_MARKER),
      JSON.stringify({ version: 2, family: 'claude', flowId: 'f1', createdAt: 1 }),
      'utf8',
    );
    expect(await discardStagingDir({ dir: badVerDir, root, family: 'claude', db })).toBe(false);
    expect(fs.existsSync(badVerDir)).toBe(true);

    // 4. family 不匹配 -> 不删
    const wrongFamily = allocateStagingDir({ root, family: 'codex', db, flowId: 'f-codex' });
    expect(await discardStagingDir({ dir: wrongFamily.dir, root, family: 'claude', db })).toBe(false);
    expect(fs.existsSync(wrongFamily.dir)).toBe(true);

    // 5. requireFlowId 不匹配 -> 不删；匹配才删
    const flowDir = allocateStagingDir({ root, family: 'claude', db, flowId: 'flow-real' });
    expect(await discardStagingDir({
      dir: flowDir.dir,
      root,
      family: 'claude',
      db,
      requireFlowId: 'flow-other',
    })).toBe(false);
    expect(fs.existsSync(flowDir.dir)).toBe(true);

    // 6. cleanupStagingDirs 对上述损坏/异族目录同样全部跳过不删
    const cleanupRes = cleanupStagingDirs({ roots: [root], family: 'claude', db });
    expect(cleanupRes.cleaned).toEqual([flowDir.id]);
    expect(fs.existsSync(noMarkerDir)).toBe(true);
    expect(fs.existsSync(badJsonDir)).toBe(true);
    expect(fs.existsSync(badVerDir)).toBe(true);
    expect(fs.existsSync(wrongFamily.dir)).toBe(true);
    expect(fs.existsSync(flowDir.dir)).toBe(false);
  });

  it('返工4 第 4 项：先删其余内容再删标记，删子文件失败时标记仍保留在目录内', async () => {
    const dirInfo = allocateStagingDir({ root, family: 'claude', db, flowId: 'flow-order' });
    const dataFile = path.join(dirInfo.dir, 'cred.json');
    fs.writeFileSync(dataFile, '{"ok":true}', 'utf8');

    const unlinkOrder: string[] = [];
    const origUnlink = fs.unlinkSync.bind(fs);
    const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation((p) => {
      const base = path.basename(String(p));
      unlinkOrder.push(base);
      if (base === 'cred.json') {
        const err = new Error('locked') as NodeJS.ErrnoException;
        err.code = 'EIO';
        throw err;
      }
      return origUnlink(p);
    });

    try {
      expect(discardStagingDirSync({ dir: dirInfo.dir, root, family: 'claude', db, requireFlowId: 'flow-order' })).toBe(false);
    } finally {
      spy.mockRestore();
    }

    // 删除 cred.json 失败时根本还没轮到删标记文件，标记必须仍存在
    expect(unlinkOrder).toEqual(['cred.json']);
    expect(hasStagingMarker(dirInfo.dir)).toBe(true);
    expect(fs.existsSync(dataFile)).toBe(true);

    // 解除故障后再删，顺序必须是先 cred.json 后 .cosyee-login-staging
    const okOrder: string[] = [];
    const origUnlink2 = fs.unlinkSync.bind(fs);
    const spy2 = vi.spyOn(fs, 'unlinkSync').mockImplementation((p) => {
      okOrder.push(path.basename(String(p)));
      return origUnlink2(p);
    });
    try {
      expect(await discardStagingDir({ dir: dirInfo.dir, root, family: 'claude', db, requireFlowId: 'flow-order' })).toBe(true);
    } finally {
      spy2.mockRestore();
    }
    expect(okOrder).toEqual(['cred.json', LOGIN_STAGING_MARKER]);
    expect(fs.existsSync(dirInfo.dir)).toBe(false);
  });

  it('主会话补丁：空目录被占用删不掉时标记要放回去，重试仍能认出并删除', async () => {
    const info = allocateStagingDir({ root, family: 'claude', db, flowId: 'flow-busy' });
    const origRmdir = fs.rmdirSync.bind(fs);
    let failures = 1;
    const spy = vi.spyOn(fs, 'rmdirSync').mockImplementation(((p: fs.PathLike) => {
      if (path.basename(String(p)) === info.id && failures > 0) {
        failures -= 1;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return origRmdir(p);
    }) as typeof fs.rmdirSync);
    try {
      expect(discardStagingDirSync({ dir: info.dir, root, family: 'claude', db, requireFlowId: 'flow-busy' })).toBe(false);
      expect(verifyStagingMarker(info.dir, 'claude', 'flow-busy').ok).toBe(true);
      failures = 1;
      expect(await discardStagingDir({ dir: info.dir, root, family: 'claude', db, requireFlowId: 'flow-busy' })).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(info.dir)).toBe(false);
  });
});
