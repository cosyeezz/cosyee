import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isBuiltinSkill } from '@cosyee/shared';
import { assetDir, collectFiles } from '../skillAssets.js';
import {
  UI_DESIGN_FULL_SKILL,
  ensureUiDesignPlugin,
  uiDesignSkillMarkdown,
  uiDesignWrapperScript,
} from './skill.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-design-test-'));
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

describe('内置 cosyee:ui-design', () => {
  it('全名与默认模式', () => {
    expect(UI_DESIGN_FULL_SKILL).toBe('cosyee:ui-design');
    expect(isBuiltinSkill(UI_DESIGN_FULL_SKILL)).toBe(true);
  });

  it('渲染到临时目录：文件齐全、frontmatter 正确、无占位符残留', () => {
    const pluginDir = mkTmp();
    ensureUiDesignPlugin({ pluginDir, platform: 'win32', nodePath: 'C:\\Program Files\\node.exe', isElectron: false });
    const target = path.join(pluginDir, 'skills', 'ui-design');
    for (const rel of collectFiles(assetDir('uiDesign')!)) {
      const text = fs.readFileSync(path.join(target, ...rel.split('/')), 'utf8');
      expect(text, rel).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    }
    const md = fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\nname: ui-design\ndescription: /);
    expect(md).not.toContain('{{');
    const wrapper = fs.readFileSync(path.join(pluginDir, 'bin', 'cosyee-ui'), 'utf8');
    expect(wrapper.startsWith('#!/bin/sh\n')).toBe(true);
    expect(wrapper).toContain("'C:/Program Files/node.exe'");
    expect(wrapper).toContain('/skills/ui-design/scripts/ui.mjs');
    expect(md).toContain('/bin/cosyee-ui');

    // 内容没变不重写
    const file = path.join(target, 'SKILL.md');
    fs.utimesSync(file, new Date(1000), new Date(1000));
    ensureUiDesignPlugin({ pluginDir, platform: 'win32', nodePath: 'C:\\Program Files\\node.exe', isElectron: false });
    expect(fs.statSync(file).mtimeMs).toBe(1000);
  });

  it('Electron 下包装脚本注入 ELECTRON_RUN_AS_NODE=1', () => {
    const w = uiDesignWrapperScript({ nodeBin: 'C:/App/app.exe', cliScript: 'C:/p/ui.mjs', isElectron: true });
    expect(w).toContain('export ELECTRON_RUN_AS_NODE=1');
    expect(w).toContain("exec 'C:/App/app.exe' 'C:/p/ui.mjs' \"$@\"");
  });

  it('清理旧版内置 skills/sketch（仅当存在 .rendered.json 标记时）', () => {
    // 1. 带 .rendered.json 标记：删除目录及旧包装脚本
    const pluginDir = mkTmp();
    const legacyDir = path.join(pluginDir, 'skills', 'sketch');
    const legacyBin = path.join(pluginDir, 'bin', 'cosyee-sketch');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.mkdirSync(path.dirname(legacyBin), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, '.rendered.json'), '{"files":["SKILL.md"]}\n');
    fs.writeFileSync(path.join(legacyDir, 'SKILL.md'), 'old\n');
    fs.writeFileSync(legacyBin, '#!/bin/sh\n');

    ensureUiDesignPlugin({ pluginDir, platform: 'win32', nodePath: 'C:/node.exe', isElectron: false });
    expect(fs.existsSync(legacyDir)).toBe(false);
    expect(fs.existsSync(legacyBin)).toBe(false);

    // 2. 不带 .rendered.json（非本应用渲染）：保留不动
    const pluginDir2 = mkTmp();
    const customDir = path.join(pluginDir2, 'skills', 'sketch');
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, 'SKILL.md'), 'custom\n');

    ensureUiDesignPlugin({ pluginDir: pluginDir2, platform: 'win32', nodePath: 'C:/node.exe', isElectron: false });
    expect(fs.existsSync(path.join(customDir, 'SKILL.md'))).toBe(true);
  });

  it('品牌词：SKILL.md、references 与脚本不出现品牌名（允许机器标识）', () => {
    expect(stripAllowed(uiDesignSkillMarkdown())).not.toMatch(FORBIDDEN);
    const root = assetDir('uiDesign')!;
    for (const rel of collectFiles(root)) {
      if (rel === 'SKILL.md') continue;
      const text = fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
      expect(stripAllowed(text), rel).not.toMatch(FORBIDDEN);
    }
  });
});
