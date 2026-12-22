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
    .replace(/--preset cosyee|默认 cosyee|可选值：cosyee|'cosyee'|"name": "cosyee"/g, '')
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
    expect(md).toContain(`node "${target.replace(/\\/g, '/')}/scripts/ui.mjs"`);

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

  it('小改可直接做，方向稿可单独委派，深度调研仍必须委派', () => {
    const text = uiDesignSkillMarkdown();
    expect(text).toMatch(/局部小改和常规验证可以直接做.*深度调研必须委派.*可只委派一步/);
    expect(text).toContain('几行小改可省略本步骤。');
    const directions = fs.readFileSync(path.join(assetDir('uiDesign')!, 'references/static-ui.md'), 'utf8');
    expect(directions).toContain('主代理或受委派的实现角色');
    expect(text).not.toContain('原生模式');
    expect(text).not.toMatch(/所有代码探索|分工不变|几行小改也一样/);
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
