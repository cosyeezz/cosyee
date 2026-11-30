import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assetDir, findSourceRepo, setSourceRepo } from './skillAssets.js';

const tmp: string[] = [];
const mk = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-src-'));
  tmp.push(d);
  return d;
};
const repo = (root: string): void => {
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  for (const dir of ['evolve', 'browser']) {
    fs.mkdirSync(path.join(root, 'server', 'src', dir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(root, 'server', 'src', dir, 'assets', 'SKILL.md'), '# x');
  }
};

afterEach(() => {
  setSourceRepo(null);
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('源码仓库识别', () => {
  it('从源码编译出的服务包目录往上找到仓库', () => {
    const root = mk();
    repo(root);
    const bundle = path.join(root, 'server', 'dist', 'cosyee-server');
    fs.mkdirSync(bundle, { recursive: true });
    expect(findSourceRepo(bundle)).toBe(root);
  });

  it('安装版（附近没有仓库）返回 null', () => {
    const d = path.join(mk(), 'a', 'b');
    fs.mkdirSync(d, { recursive: true });
    expect(findSourceRepo(d)).toBeNull();
  });

  it('设置源码仓库后优先读仓库里的 assets', () => {
    const root = mk();
    repo(root);
    setSourceRepo(root);
    expect(assetDir('browser')).toBe(path.join(root, 'server', 'src', 'browser', 'assets'));
  });
});
