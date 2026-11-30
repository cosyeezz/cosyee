import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BrowserInstall } from '../browser/install.js';
import { ensureBrowserPlugin } from '../browser/skill.js';
import { ensureShipPlugin } from '../ship/skill.js';
import { ensureTwoFaPlugin } from '../twofa/skill.js';
import { ensureVideoPlugin } from '../video/skill.js';
import {
  DEFAULT_EVOLVE_SKILLS,
  ensureEvolvePlugin,
  EVOLVE_FULL_SKILL,
  EVOLVE_SKILL_NAME,
  evolveFooter,
  evolveSkillMarkdown,
  watchSkillAssets,
} from './skill.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-skill-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('cosyee:skill-evolve 插件', () => {
  it('源码模式生成 skills/skill-evolve/SKILL.md，包含源码目录对照表和复盘段', () => {
    const pluginDir = path.join(dir, 'plugin');
    const repoRoot = path.join(dir, 'repo');
    ensureEvolvePlugin({
      pluginDir,
      repoRoot,
      skills: DEFAULT_EVOLVE_SKILLS,
      platform: 'darwin',
    });

    expect(EVOLVE_SKILL_NAME).toBe('skill-evolve');
    expect(EVOLVE_FULL_SKILL).toBe('cosyee:skill-evolve');

    const mdPath = path.join(pluginDir, 'skills', 'skill-evolve', 'SKILL.md');
    expect(fs.existsSync(mdPath)).toBe(true);
    const md = fs.readFileSync(mdPath, 'utf8');
    expect(md).toMatch(/^---\nname: skill-evolve\ndescription: /);
    expect(md).toContain('cosyee:browser');
    expect(md).toContain('cosyee:video');
    expect(md).toContain('cosyee:ship');
    expect(md).toContain('cosyee:2fa');
    expect(md).toContain('cosyee:skill-evolve');
    expect(md).toContain(path.join(repoRoot, 'server', 'src', 'video', 'assets'));
    expect(md).toContain('## 复盘与自我优化');
  });

  it('服务模式（repoRoot=null）时删除已存在的 skills/skill-evolve/', () => {
    const pluginDir = path.join(dir, 'plugin');
    ensureEvolvePlugin({ pluginDir, repoRoot: path.join(dir, 'repo'), skills: DEFAULT_EVOLVE_SKILLS });
    const skillDir = path.join(pluginDir, 'skills', 'skill-evolve');
    expect(fs.existsSync(skillDir)).toBe(true);

    ensureEvolvePlugin({ pluginDir, repoRoot: null });
    expect(fs.existsSync(skillDir)).toBe(false);
  });

  it('不在参与名单中时不追加复盘段', () => {
    const pluginDir = path.join(dir, 'plugin');
    ensureEvolvePlugin({ pluginDir, repoRoot: path.join(dir, 'repo'), skills: ['cosyee:video'] });
    const md = fs.readFileSync(path.join(pluginDir, 'skills', 'skill-evolve', 'SKILL.md'), 'utf8');
    expect(md).not.toContain('## 复盘与自我优化');
  });

  it('品牌词断言：SKILL.md 与 evolveFooter 不出现品牌名（允许 cosyee: 前缀/技能全名）', () => {
    const stripAllowed = (text: string) => text.replace(/cosyee:[a-z0-9-]*/g, '');
    const forbidden = /\b(cosyee|claude|gemini|antigravity|agy)\b/i;

    const md = stripAllowed(evolveSkillMarkdown('/repo/root', 'darwin'));
    expect(md).not.toMatch(forbidden);

    const footer = stripAllowed(
      evolveFooter({
        pluginDir: '/data/plugin',
        repoRoot: '/repo/root',
        skillDir: 'video',
        platform: 'darwin',
      }),
    );
    expect(footer).not.toMatch(forbidden);
  });

  it('四个内置 skill 的 ensure* 支持按需追加与移除 evolveFooter', () => {
    const pluginDir = path.join(dir, 'plugin');
    const repoRoot = path.join(dir, 'repo');
    const fakeInstall = {
      binPath: () => null,
      skillsDir: () => path.join(dir, 'ab-skills'),
    } as unknown as BrowserInstall;

    ensureBrowserPlugin({
      pluginDir,
      dataDir: path.join(dir, 'browser'),
      install: fakeInstall,
      evolveFooter: evolveFooter({ pluginDir, repoRoot, skillDir: 'browser' }),
    });
    ensureVideoPlugin({ pluginDir, evolveFooter: evolveFooter({ pluginDir, repoRoot, skillDir: 'video' }) });
    ensureShipPlugin({ pluginDir, evolveFooter: evolveFooter({ pluginDir, repoRoot, skillDir: 'ship' }) });
    ensureTwoFaPlugin({ pluginDir, evolveFooter: evolveFooter({ pluginDir, repoRoot, skillDir: 'twofa' }) });

    for (const [name, skillDir] of [['browser', 'browser'], ['video', 'video'], ['ship', 'ship'], ['2fa', 'twofa']] as const) {
      const md = fs.readFileSync(path.join(pluginDir, 'skills', name, 'SKILL.md'), 'utf8');
      expect(md).toContain('## 复盘与自我优化');
      expect(md).toContain(`server/src/${skillDir}/assets`);
    }

    // 服务模式（不传 footer）重渲染后复盘段消失
    ensureBrowserPlugin({ pluginDir, dataDir: path.join(dir, 'browser'), install: fakeInstall });
    ensureVideoPlugin({ pluginDir });
    ensureShipPlugin({ pluginDir });
    ensureTwoFaPlugin({ pluginDir });

    for (const name of ['browser', 'video', 'ship', '2fa']) {
      const md = fs.readFileSync(path.join(pluginDir, 'skills', name, 'SKILL.md'), 'utf8');
      expect(md).not.toContain('## 复盘与自我优化');
    }
  });

  it('watchSkillAssets 监听源码 assets 变化并去抖触发，dispose 后停止', async () => {
    const repoRoot = path.join(dir, 'watch-repo');
    const videoAssets = path.join(repoRoot, 'server', 'src', 'video', 'assets');
    fs.mkdirSync(videoAssets, { recursive: true });
    const targetFile = path.join(videoAssets, 'SKILL.md');
    fs.writeFileSync(targetFile, '# v1\n');

    let calls = 0;
    const dispose = watchSkillAssets(repoRoot, () => { calls++; }, 50);
    try {
      // 连续改两次应合并成一次去抖回调
      fs.writeFileSync(targetFile, '# v2\n');
      fs.writeFileSync(targetFile, '# v3\n');
      await new Promise((r) => setTimeout(r, 200));
      expect(calls).toBe(1);
    } finally {
      dispose();
    }

    // dispose 后再改不再触发
    fs.writeFileSync(targetFile, '# v4\n');
    await new Promise((r) => setTimeout(r, 150));
    expect(calls).toBe(1);
  });
});
