import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureSocialPlugin } from './skill.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-skill-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('social skill 渲染', () => {
  it('渲染 SKILL.md 与 8 个站点 references，{{W}} 指向浏览器包装脚本且无残留占位符', () => {
    const pluginDir = path.join(dir, 'plugin');
    expect(ensureSocialPlugin({ pluginDir, platform: 'darwin' })).toBe(pluginDir);
    const root = path.join(pluginDir, 'skills', 'social');
    const md = fs.readFileSync(path.join(root, 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\nname: social\ndescription: /);
    expect(md).toContain('只读它对应的那一个文件');
    expect(md).toContain(`node "${path.join(pluginDir, 'bin', 'cosyee-browser.mjs').replace(/\\/g, '/')}"`);

    const refs = fs.readdirSync(path.join(root, 'references')).sort();
    expect(refs).toEqual([
      'bilibili.md', 'douyin.md', 'linuxdo.md', 'tiktok.md', 'wechat-mp.md', 'x-twitter.md', 'xiaohongshu.md', 'youtube.md',
    ]);
    for (const f of ['SKILL.md', ...refs.map((r) => `references/${r}`)]) {
      const text = fs.readFileSync(path.join(root, f), 'utf8');
      expect(text, f).not.toContain('{{');
      expect(md).toContain(f === 'SKILL.md' ? 'name: social' : f);
    }
  });
});
