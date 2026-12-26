import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_MANUAL_SKILLS } from '../capabilities/skillMode.js';
import { assetDir, collectFiles } from '../skillAssets.js';
import {
  BUILTIN_SKILL_CREATOR_FULL_SKILL,
  ensureBuiltinSkillCreatorPlugin,
  builtinSkillCreatorSkillMarkdown,
} from './skill.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'builtin-skill-creator-test-'));
  dirs.push(d);
  return d;
}

/** 剥离允许保留的机器标识（skill 全名、命令名、插件目录名）后再查品牌词 */
const stripAllowed = (text: string): string =>
  text
    .replace(/cosyee[:-]/g, '')
    .replace(/claude-plugin/g, '')
    .replace(/\.(cosyee|claude)\b/g, '')
    .replace(/server\/src\/[\w/.-]+/g, '');
const FORBIDDEN = /\b(cosyee|claude|gemini|antigravity|agy)\b/i;

describe('内置 cosyee:builtin-skill-creator', () => {
  it('全名与默认模式', () => {
    expect(BUILTIN_SKILL_CREATOR_FULL_SKILL).toBe('cosyee:builtin-skill-creator');
    // 默认仅手动：在 BUILTIN_MANUAL_SKILLS 里
    expect(BUILTIN_MANUAL_SKILLS).toContain(BUILTIN_SKILL_CREATOR_FULL_SKILL);
  });

  it('渲染到临时目录：文件齐全、frontmatter 正确、无占位符残留', () => {
    const pluginDir = mkTmp();
    ensureBuiltinSkillCreatorPlugin({ pluginDir });
    const target = path.join(pluginDir, 'skills', 'builtin-skill-creator');
    for (const rel of collectFiles(assetDir('builtinSkillCreator')!)) {
      const text = fs.readFileSync(path.join(target, ...rel.split('/')), 'utf8');
      expect(text, rel).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    }
    const md = fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\nname: builtin-skill-creator\ndescription: /);
    expect(md).not.toContain('{{');

    // 内容没变不重写
    const file = path.join(target, 'SKILL.md');
    fs.utimesSync(file, new Date(1000), new Date(1000));
    ensureBuiltinSkillCreatorPlugin({ pluginDir });
    expect(fs.statSync(file).mtimeMs).toBe(1000);
  });

  it('品牌词：SKILL.md、references 与脚本不出现品牌名（允许机器标识）', () => {
    expect(stripAllowed(builtinSkillCreatorSkillMarkdown())).not.toMatch(FORBIDDEN);
    const root = assetDir('builtinSkillCreator')!;
    for (const rel of collectFiles(root)) {
      // scaffold.mjs 生成的是源码与测试（含禁用词正则、包名），不是模型可见文本
      if (rel === 'SKILL.md' || rel === 'scripts/scaffold.mjs') continue;
      const text = fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
      expect(stripAllowed(text), rel).not.toMatch(FORBIDDEN);
    }
  });

  it('scaffold 在仓库里生成骨架：只新建不覆盖，占位符保留给渲染时替换', () => {
    const root = mkTmp();
    const src = path.join(root, 'server', 'src');
    fs.mkdirSync(path.join(src, 'browser'), { recursive: true });
    fs.writeFileSync(path.join(src, 'skillAssets.ts'), '');
    fs.writeFileSync(path.join(src, 'browser', 'skill.ts'), "export const PLUGIN_NAME = 'cosyee';\n");
    const script = path.join(assetDir('builtinSkillCreator')!, 'scripts', 'scaffold.mjs');
    const run = (...args: string[]) => execFileSync(process.execPath, [script, ...args, '--root', root], { encoding: 'utf8' });

    const out = run('demo-thing', 'demoThing', '--scripts', '--cmd', 'demo');
    expect(out).toContain("renderSafely('demo-thing'");
    expect(out).toContain('BUILTIN_SKILLS');
    const base = path.join(src, 'demoThing');
    const md = fs.readFileSync(path.join(base, 'assets', 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\nname: \{\{SKILL_NAME\}\}\n/);
    expect(md).toContain('{{DEMO}} <子命令>');
    expect(fs.existsSync(path.join(base, 'assets', 'scripts', 'demo.mjs'))).toBe(true);
    const ts = fs.readFileSync(path.join(base, 'skill.ts'), 'utf8');
    expect(ts).toContain('export function ensureDemoThingPlugin(');
    expect(ts).toContain("const entry = path.join(target, 'scripts', 'demo.mjs');");
    expect(ts).toContain("p.replace(/\\\\/g, '/')");
    expect(fs.readFileSync(path.join(base, 'skill.test.ts'), 'utf8')).toContain('isBuiltinSkill(DEMO_THING_FULL_SKILL)');

    // 再跑一次不覆盖
    fs.writeFileSync(path.join(base, 'skill.ts'), 'mine');
    expect(run('demo-thing', 'demoThing', '--manual')).toContain('已存在、未覆盖');
    expect(fs.readFileSync(path.join(base, 'skill.ts'), 'utf8')).toBe('mine');

    // --manual 脚手架指向 capabilities/skillMode.ts，不再指向 claude/manager.ts
    const manualOut = run('manual-thing', 'manualThing', '--manual');
    expect(manualOut).toContain('server/src/capabilities/skillMode.ts BUILTIN_MANUAL_SKILLS');
    expect(manualOut).toContain('server/src/capabilities/skillMode.ts BUILTIN_OVERLAP_SKILLS');
    expect(manualOut).not.toContain('claude/manager.ts');
    const manualTest = fs.readFileSync(path.join(src, 'manualThing', 'skill.test.ts'), 'utf8');
    expect(manualTest).toContain("import { BUILTIN_MANUAL_SKILLS } from '../capabilities/skillMode.js';");
    expect(manualTest).not.toContain('claude/manager.js');
  });

  it('scaffold 拒绝非法名字与仓库外目录', () => {
    const script = path.join(assetDir('builtinSkillCreator')!, 'scripts', 'scaffold.mjs');
    const fail = (...args: string[]) => {
      try {
        execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe' });
        return '';
      } catch (e) {
        return String((e as { stderr?: string }).stderr);
      }
    };
    expect(fail('Bad_Name', 'x')).toContain('kebab-case');
    expect(fail('ok', 'Bad-Dir')).toContain('camelCase');
    expect(fail('ok', 'okDir', '--root', mkTmp())).toContain('skillAssets.ts');
  });
});
