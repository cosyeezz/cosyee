import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isBuiltinSkill } from '@cosyee/shared';
import { visibleSkills } from '../systemPrompt/assemble.js';
import { assetDir, collectFiles } from '../skillAssets.js';
import {
  PROMPT_ENGINEERING_FULL_SKILL,
  ensurePromptEngineeringPlugin,
  promptEngineeringSkillMarkdown,
} from './skill.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-engineering-test-'));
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

describe('内置 cosyee:prompt-engineering', () => {
  it('全名与默认模式', () => {
    expect(PROMPT_ENGINEERING_FULL_SKILL).toBe('cosyee:prompt-engineering');
    const name = PROMPT_ENGINEERING_FULL_SKILL;
    expect(isBuiltinSkill(name)).toBe(true);
    const scope = { pluginDir: mkTmp(), configDir: mkTmp() };
    ensurePromptEngineeringPlugin(scope);
    expect(visibleSkills(scope)).toContainEqual(expect.objectContaining({ name, description: expect.stringContaining('涉及模型行为') }));
    expect(visibleSkills({ ...scope, skillOverrides: { [name]: 'off' } }).some(s => s.name === name)).toBe(false);
  });

  it('渲染到临时目录：文件齐全、frontmatter 正确、无占位符残留', () => {
    const pluginDir = mkTmp();
    ensurePromptEngineeringPlugin({ pluginDir });
    const target = path.join(pluginDir, 'skills', 'prompt-engineering');
    for (const rel of collectFiles(assetDir('promptEngineering')!)) {
      const text = fs.readFileSync(path.join(target, ...rel.split('/')), 'utf8');
      expect(text, rel).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    }
    const md = fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\nname: prompt-engineering\ndescription: /);
    expect(md).not.toContain('{{');
    const body = promptEngineeringSkillMarkdown().split('\n---\n')[1]!.trim();
    expect(md).toContain(body);
    expect(body).not.toMatch(/(?:[A-Z]:[\\/]|\/Users\/|\/home\/)/i);
    expect(md).toMatch(/^description: .*涉及模型行为.*不用于通用提示词润色/m);
    for (const task of ['新增', '修改', '审查', '迁移分析']) expect(md).toContain(`**${task}**`);
    for (const doc of ['prompt-authoring-standard', 'prompt-engineering', 'delegation']) {
      expect(md).toContain(`docs/architecture/${doc}.md`);
    }

    // 内容没变不重写
    const file = path.join(target, 'SKILL.md');
    fs.utimesSync(file, new Date(1000), new Date(1000));
    ensurePromptEngineeringPlugin({ pluginDir });
    expect(fs.statSync(file).mtimeMs).toBe(1000);
  });

  it('品牌词：SKILL.md、references 与脚本不出现品牌名（允许机器标识）', () => {
    expect(stripAllowed(promptEngineeringSkillMarkdown())).not.toMatch(FORBIDDEN);
    const root = assetDir('promptEngineering')!;
    for (const rel of collectFiles(root)) {
      if (rel === 'SKILL.md') continue;
      const text = fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
      expect(stripAllowed(text), rel).not.toMatch(FORBIDDEN);
    }
  });
});
