import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assetDir, factoryDir, readSkillAsset, setSourceRepo } from '../skillAssets.js';
import {
  baseText,
  factoryText,
  markMerged,
  pendingUpstream,
  promoteToFactory,
  setUserAssetsRoot,
  syncStartupAssets,
  syncUserAssets,
  userAssetFiles,
  userAssetsRoot,
} from './userAssets.js';

let tmp: string;
let repo: string;
let root: string;

const write = (file: string, content: string | Buffer): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const read = (file: string): string => fs.readFileSync(file, 'utf8');
const factory = (rel: string): string => path.join(repo, 'server', 'src', 'video', 'assets', ...rel.split('/'));
const user = (rel: string): string => path.join(root, 'video', ...rel.split('/'));
const base = (rel: string): string => path.join(root, '.factory', 'video', ...rel.split('/'));
const next = (rel: string): string => path.join(root, '.factory', 'next', 'video', ...rel.split('/'));
const state = (): Record<string, { baseHash: string; upstreamPending?: boolean }> =>
  JSON.parse(read(path.join(root, '.factory.json')));
const empty = { copied: [], updated: [], pending: [], removed: [] };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'user-assets-'));
  repo = path.join(tmp, 'repo');
  root = path.join(tmp, 'home', 'assets');
  // 假源码仓库（出厂版本从这里读，回写也只写到这里）
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  write(path.join(repo, 'server', 'src', 'evolve', 'assets', 'SKILL.md'), 'evolve\n');
  write(factory('SKILL.md'), 'v1\n');
  write(factory('scripts/run.py'), 'print(1)\n');
  setSourceRepo(repo);
  setUserAssetsRoot(root);
});

afterEach(() => {
  vi.restoreAllMocks();
  setUserAssetsRoot(null);
  setSourceRepo(null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('用户目录资源层', () => {
  it('启动渲染复用同一批出厂同步，保留用户改动，异常后下次照常刷新', () => {
    const reads = vi.spyOn(fs, 'readFileSync');
    const count = () => reads.mock.calls.filter(call => call[0] === path.join(root, '.factory.json')).length;
    const errors = vi.fn();
    const render = syncStartupAssets(errors);
    expect(errors).not.toHaveBeenCalled();
    const before = count();
    expect(before).toBeGreaterThan(0);
    write(user('SKILL.md'), 'my changes\n');
    expect(() => render(() => {
      expect(readSkillAsset('video')).toBe('my changes\n');
      expect(readSkillAsset('video')).toBe('my changes\n');
      expect(count()).toBe(before);
      throw new Error('interrupted');
    })).toThrow('interrupted');
    write(factory('SKILL.md'), 'new factory\n');
    expect(readSkillAsset('video')).toBe('my changes\n');
    expect(read(next('SKILL.md'))).toBe('new factory\n');
    expect(count()).toBeGreaterThan(before);
  });

  it('启动同步结果不跨异步边界或用户目录沿用', async () => {
    const errors = vi.fn();
    const expired = syncStartupAssets(errors);
    await Promise.resolve();
    write(factory('SKILL.md'), 'later\n');
    expired(() => expect(readSkillAsset('video')).toBe('later\n'));
    const previous = syncStartupAssets(errors);
    setUserAssetsRoot(path.join(tmp, 'isolated'));
    previous(() => expect(readSkillAsset('video')).toBe('later\n'));
    expect(errors).not.toHaveBeenCalled();
  });

  it('启动时同步失败的目录在首用时仍然重试', () => {
    const errors = vi.fn();
    const blocker = path.join(root, 'video');
    write(blocker, 'obstruct directory creation');
    const render = syncStartupAssets(errors);
    expect(errors).toHaveBeenCalledWith('video', expect.anything());
    fs.unlinkSync(blocker);
    render(() => expect(readSkillAsset('video')).toBe('v1\n'));
  });

  it('未设置用户根目录时直接用出厂目录，什么也不写', () => {
    setUserAssetsRoot(null);
    expect(userAssetsRoot()).toBeNull();
    expect(assetDir('video')).toBe(factoryDir('video'));
    expect(syncUserAssets('video')).toEqual(empty);
    expect(userAssetFiles()).toEqual([]);
    expect(pendingUpstream()).toEqual([]);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('找不到出厂目录时返回 null 和空报告', () => {
    expect(assetDir('__nonexistent_skill_dir__')).toBeNull();
    expect(syncUserAssets('__nonexistent_skill_dir__')).toEqual(empty);
  });

  it('缺失时复制出厂、记哈希、存底稿；二进制按字节处理；出厂没变不重写', () => {
    const bin = Buffer.from([0, 1, 13, 10, 255, 0]);
    write(factory('icon.bin'), bin);

    expect(syncUserAssets('video')).toEqual({ ...empty, copied: ['video/SKILL.md', 'video/icon.bin', 'video/scripts/run.py'] });
    expect(read(user('SKILL.md'))).toBe('v1\n');
    expect(read(base('SKILL.md'))).toBe('v1\n');
    expect(fs.readFileSync(user('icon.bin')).equals(bin)).toBe(true);
    expect(fs.readFileSync(base('icon.bin')).equals(bin)).toBe(true);
    expect(state()['video/SKILL.md']!.baseHash).toMatch(/^[0-9a-f]{64}$/);

    const old = new Date(1000);
    const stateFile = path.join(root, '.factory.json');
    for (const f of [user('SKILL.md'), base('SKILL.md'), stateFile]) fs.utimesSync(f, old, old);
    expect(syncUserAssets('video')).toEqual(empty);
    for (const f of [user('SKILL.md'), base('SKILL.md'), stateFile]) expect(fs.statSync(f).mtimeMs).toBe(1000);
  });

  it('assetDir 先同步再返回用户目录；出厂没变时保留用户改动', () => {
    expect(assetDir('video')).toBe(path.join(root, 'video'));
    expect(readSkillAsset('video')).toBe('v1\n');
    write(user('SKILL.md'), 'mine\n');
    expect(readSkillAsset('video')).toBe('mine\n');
    expect(pendingUpstream()).toEqual([]);
    expect(userAssetFiles('video')).toEqual(['video/SKILL.md', 'video/scripts/run.py']);
    expect(userAssetFiles()).toEqual(expect.arrayContaining(['video/SKILL.md', 'evolve/SKILL.md']));
    expect(userAssetFiles().some((f) => f.startsWith('.factory'))).toBe(false);
  });

  it('没改过的副本跟随出厂更新', () => {
    syncUserAssets('video');
    write(factory('SKILL.md'), 'v2 longer\n');
    expect(syncUserAssets('video')).toEqual({ ...empty, updated: ['video/SKILL.md'] });
    expect(read(user('SKILL.md'))).toBe('v2 longer\n');
    expect(read(base('SKILL.md'))).toBe('v2 longer\n');
    expect(syncUserAssets('video')).toEqual(empty);
  });

  it('改过的副本保留，新出厂放到 next 等待合并；markMerged 后推进底稿', () => {
    syncUserAssets('video');
    const hash1 = state()['video/SKILL.md']!.baseHash;
    write(user('SKILL.md'), 'mine\n');
    write(factory('SKILL.md'), 'v2\r\nline\r\n');

    expect(syncUserAssets('video')).toEqual({ ...empty, pending: ['video/SKILL.md'] });
    expect(read(user('SKILL.md'))).toBe('mine\n');
    expect(read(base('SKILL.md'))).toBe('v1\n');
    expect(read(next('SKILL.md'))).toBe('v2\r\nline\r\n');
    expect(state()['video/SKILL.md']).toEqual({ baseHash: hash1, upstreamPending: true });
    expect(pendingUpstream()).toEqual([{ file: 'video/SKILL.md', base: 'v1\n', next: 'v2\nline\n' }]);
    expect(factoryText('video/SKILL.md')).toBe('v2\nline\n');
    expect(baseText('video/SKILL.md')).toBe('v1\n');
    // 同一个待合并版本不重复上报；出厂再变一次则刷新
    expect(syncUserAssets('video')).toEqual(empty);
    write(factory('SKILL.md'), 'v3\n');
    expect(syncUserAssets('video').pending).toEqual(['video/SKILL.md']);
    expect(read(next('SKILL.md'))).toBe('v3\n');

    write(user('SKILL.md'), 'mine + v3\n');
    markMerged('video/SKILL.md');
    expect(read(user('SKILL.md'))).toBe('mine + v3\n');
    expect(baseText('video/SKILL.md')).toBe('v3\n');
    expect(fs.existsSync(path.join(root, '.factory', 'next'))).toBe(false);
    expect(state()['video/SKILL.md']!.upstreamPending).toBeUndefined();
    expect(pendingUpstream()).toEqual([]);
    expect(syncUserAssets('video')).toEqual(empty);
    expect(read(user('SKILL.md'))).toBe('mine + v3\n');
    expect(() => markMerged('video/SKILL.md')).toThrow(/没有待合并/);
  });

  it('待合并状态自行消解：出厂改回底稿、用户改成新版本、用户撤销改动、删除用户副本', () => {
    syncUserAssets('video');
    const diverge = (): void => {
      write(user('SKILL.md'), 'mine\n');
      write(factory('SKILL.md'), 'v2\n');
      syncUserAssets('video');
      expect(pendingUpstream()).toHaveLength(1);
    };
    const reset = (): void => {
      write(factory('SKILL.md'), 'v1\n');
      write(user('SKILL.md'), 'v1\n');
      syncUserAssets('video');
    };

    diverge();
    write(factory('SKILL.md'), 'v1\n');
    syncUserAssets('video');
    expect(pendingUpstream()).toEqual([]);
    expect(read(user('SKILL.md'))).toBe('mine\n');
    expect(fs.existsSync(next('SKILL.md'))).toBe(false);

    reset();
    diverge();
    write(user('SKILL.md'), 'v2\n');
    expect(syncUserAssets('video')).toEqual(empty);
    expect(pendingUpstream()).toEqual([]);
    expect(baseText('video/SKILL.md')).toBe('v2\n');

    reset();
    diverge();
    write(user('SKILL.md'), 'v1\n');
    expect(syncUserAssets('video').updated).toEqual(['video/SKILL.md']);
    expect(read(user('SKILL.md'))).toBe('v2\n');
    expect(pendingUpstream()).toEqual([]);

    reset();
    diverge();
    fs.rmSync(user('SKILL.md'));
    expect(syncUserAssets('video').copied).toEqual(['video/SKILL.md']);
    expect(read(user('SKILL.md'))).toBe('v2\n');
    expect(pendingUpstream()).toEqual([]);
  });

  it('记录文件丢失时按底稿重建；连底稿都没有则保留用户副本', () => {
    syncUserAssets('video');
    write(user('SKILL.md'), 'mine\n');
    write(factory('SKILL.md'), 'v2\n');
    fs.writeFileSync(path.join(root, '.factory.json'), 'broken');
    expect(syncUserAssets('video').pending).toEqual(['video/SKILL.md']);
    expect(read(user('SKILL.md'))).toBe('mine\n');

    fs.rmSync(path.join(root, '.factory'), { recursive: true });
    fs.rmSync(path.join(root, '.factory.json'));
    expect(syncUserAssets('video')).toEqual(empty);
    expect(read(user('SKILL.md'))).toBe('mine\n');
    expect(baseText('video/SKILL.md')).toBe('v2\n');
  });

  it('出厂删除的文件：没改过的删掉副本，改过的保留；用户自建文件不动', () => {
    write(factory('refs/a.md'), 'a\n');
    write(factory('refs2/b.md'), 'b\n');
    syncUserAssets('video');
    write(user('refs2/b.md'), 'mine\n');
    write(user('own.md'), 'own\n');
    fs.rmSync(factory('refs/a.md'));
    fs.rmSync(factory('refs2/b.md'));

    expect(syncUserAssets('video')).toEqual({ ...empty, removed: ['video/refs/a.md'] });
    expect(fs.existsSync(user('refs'))).toBe(false);
    expect(fs.existsSync(base('refs/a.md'))).toBe(false);
    expect(state()['video/refs/a.md']).toBeUndefined();
    expect(read(user('refs2/b.md'))).toBe('mine\n');
    expect(read(user('own.md'))).toBe('own\n');
    expect(factoryText('video/refs2/b.md')).toBeNull();
    expect(syncUserAssets('video')).toEqual(empty);

    // 出厂恢复后仍按原底稿判断
    write(factory('refs2/b.md'), 'b2\n');
    expect(syncUserAssets('video').pending).toEqual(['video/refs2/b.md']);
    expect(baseText('video/refs2/b.md')).toBe('b\n');
  });

  it('promoteToFactory 把用户副本回写到源码仓库并更新底稿', () => {
    syncUserAssets('video');
    write(user('SKILL.md'), 'mine\n');
    write(user('refs/new.md'), 'new\n');

    promoteToFactory('video/SKILL.md');
    promoteToFactory('video/refs/new.md');
    expect(read(factory('SKILL.md'))).toBe('mine\n');
    expect(read(factory('refs/new.md'))).toBe('new\n');
    expect(baseText('video/SKILL.md')).toBe('mine\n');
    expect(syncUserAssets('video')).toEqual(empty);

    // 回写后又回到「没改过」，继续跟随出厂
    write(factory('SKILL.md'), 'v9\n');
    expect(syncUserAssets('video').updated).toEqual(['video/SKILL.md']);
  });

  it('promoteToFactory 在有未合并的出厂更新、缺少副本、非源码模式时抛错', () => {
    syncUserAssets('video');
    write(user('SKILL.md'), 'mine\n');
    write(factory('SKILL.md'), 'v2\n');
    // 还没同步过也能发现出厂有更新，不覆盖
    expect(() => promoteToFactory('video/SKILL.md')).toThrow(/尚未合并/);
    expect(read(factory('SKILL.md'))).toBe('v2\n');
    expect(() => promoteToFactory('video/missing.md')).toThrow(/没有这个文件/);

    setSourceRepo(null);
    expect(() => promoteToFactory('video/SKILL.md')).toThrow(/源码模式/);
    // 指向的目录不是源码仓库
    setSourceRepo(path.join(tmp, 'home'));
    expect(() => promoteToFactory('video/SKILL.md')).toThrow(/源码模式/);
  });

  it('拒绝清单外目录和路径穿越', () => {
    for (const bad of ['video', 'nope/a.md', 'video/../x', 'video//a', '../video/a', 'video\\a', '/video/a', 'video/C:/a']) {
      expect(() => promoteToFactory(bad), bad).toThrow(/不是内置资源文件/);
      expect(() => factoryText(bad), bad).toThrow(/不是内置资源文件/);
      expect(() => baseText(bad), bad).toThrow(/不是内置资源文件/);
      expect(() => markMerged(bad), bad).toThrow(/不是内置资源文件/);
    }
  });
});
