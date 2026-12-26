import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_MANUAL_SKILLS } from '../capabilities/skillMode.js';
import { assetDir, collectFiles } from '../skillAssets.js';
import {
  ENGINE_ONBOARDING_FULL_SKILL,
  ensureEngineOnboardingPlugin,
  engineOnboardingSkillMarkdown,
} from './skill.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-onboarding-test-'));
  dirs.push(d);
  return d;
}

/** 剥离允许保留的机器标识（skill 全名、命令名、插件目录名）后再查品牌词 */
const stripAllowed = (text: string): string =>
  text
    .replace(/`(?:agy|agy\.exe|cosyee\/ExitPlanMode)`/g, '') // 引擎 id、可执行文件和 ACP 权限请求名
    .replace(/cosyee[:-]/g, '')
    .replace(/claude-plugin/g, '')
    .replace(/\.(cosyee|claude)\b/g, '')
    .replace(/server\/src\/[\w/.-]+/g, '');
const FORBIDDEN = /\b(cosyee|claude|gemini|antigravity|agy)\b/i;

describe('内置 cosyee:engine-onboarding', () => {
  it('全名与默认模式', () => {
    expect(ENGINE_ONBOARDING_FULL_SKILL).toBe('cosyee:engine-onboarding');
    // 默认仅手动：在 BUILTIN_MANUAL_SKILLS 里
    expect(BUILTIN_MANUAL_SKILLS).toContain(ENGINE_ONBOARDING_FULL_SKILL);
  });

  it('渲染到临时目录：文件齐全、frontmatter 正确、无占位符残留', () => {
    const pluginDir = mkTmp();
    ensureEngineOnboardingPlugin({ pluginDir });
    const target = path.join(pluginDir, 'skills', 'engine-onboarding');
    for (const rel of collectFiles(assetDir('engineOnboarding')!)) {
      const text = fs.readFileSync(path.join(target, ...rel.split('/')), 'utf8');
      expect(text, rel).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    }
    const md = fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\nname: engine-onboarding\ndescription: /);
    expect(md).toContain(`node "${pluginDir.replaceAll('\\', '/')}/bin/cosyee-toolkit.mjs" rebuild`);
    expect(md).not.toContain('{{');

    // 内容没变不重写
    const file = path.join(target, 'SKILL.md');
    fs.utimesSync(file, new Date(1000), new Date(1000));
    ensureEngineOnboardingPlugin({ pluginDir });
    expect(fs.statSync(file).mtimeMs).toBe(1000);
  });

  it('品牌词：SKILL.md、references 与脚本不出现品牌名（允许机器标识）', () => {
    expect(stripAllowed(engineOnboardingSkillMarkdown())).not.toMatch(FORBIDDEN);
    const root = assetDir('engineOnboarding')!;
    for (const rel of collectFiles(root)) {
      if (rel === 'SKILL.md') continue;
      const text = fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
      expect(stripAllowed(text), rel).not.toMatch(FORBIDDEN);
    }
  });
});
