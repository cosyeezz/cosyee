import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isBuiltinSkill } from '@cosyee/shared';
import { assetDir, collectFiles } from '../skillAssets.js';
import {
  SKETCH_FULL_SKILL,
  ensureSketchPlugin,
  sketchSkillMarkdown,
  sketchWrapperScript,
} from './skill.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sketch-test-'));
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

describe('内置 cosyee:sketch', () => {
  it('全名与默认模式', () => {
    expect(SKETCH_FULL_SKILL).toBe('cosyee:sketch');
    expect(isBuiltinSkill(SKETCH_FULL_SKILL)).toBe(true);
  });

  it('渲染到临时目录：文件齐全、frontmatter 正确、无占位符残留', () => {
    const pluginDir = mkTmp();
    ensureSketchPlugin({ pluginDir, platform: 'win32', nodePath: 'C:\\Program Files\\node.exe', isElectron: false });
    const target = path.join(pluginDir, 'skills', 'sketch');
    for (const rel of collectFiles(assetDir('sketch')!)) {
      const text = fs.readFileSync(path.join(target, ...rel.split('/')), 'utf8');
      expect(text, rel).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    }
    const md = fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\nname: sketch\ndescription: /);
    expect(md).not.toContain('{{');
    const wrapper = fs.readFileSync(path.join(pluginDir, 'bin', 'cosyee-sketch'), 'utf8');
    expect(wrapper.startsWith('#!/bin/sh\n')).toBe(true);
    expect(wrapper).toContain("'C:/Program Files/node.exe'");
    expect(wrapper).toContain('/skills/sketch/scripts/sketch.mjs');
    expect(md).toContain('/bin/cosyee-sketch');
    // 复用的 lib.mjs 已随渲染复制到 scripts/ 下
    const libPath = path.join(target, 'scripts', 'lib.mjs');
    expect(fs.existsSync(libPath)).toBe(true);

    // 内容没变不重写
    const file = path.join(target, 'SKILL.md');
    fs.utimesSync(file, new Date(1000), new Date(1000));
    fs.utimesSync(libPath, new Date(1000), new Date(1000));
    ensureSketchPlugin({ pluginDir, platform: 'win32', nodePath: 'C:\\Program Files\\node.exe', isElectron: false });
    expect(fs.statSync(file).mtimeMs).toBe(1000);
    expect(fs.statSync(libPath).mtimeMs).toBe(1000);
  });

  it('渲染出的 sketch.mjs 语法正确、--help 与 new 子命令可用', () => {
    const pluginDir = mkTmp();
    ensureSketchPlugin({ pluginDir });
    const entry = path.join(pluginDir, 'skills', 'sketch', 'scripts', 'sketch.mjs');
    execFileSync(process.execPath, ['--check', entry], { encoding: 'utf8' });

    const help = spawnSync(process.execPath, [entry, '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('render');
    expect(help.stdout).toContain('new');

    const tpl = path.join(pluginDir, 'draft', 'demo.html');
    const created = spawnSync(process.execPath, [entry, 'new', tpl], { encoding: 'utf8' });
    expect(created.status, created.stderr).toBe(0);
    expect(JSON.parse(created.stdout).file).toBe(tpl.replace(/\\/g, '/'));
    expect(fs.readFileSync(tpl, 'utf8')).toContain('class="sk"');

    // 不带 --force 不覆盖已有文件
    const dup = spawnSync(process.execPath, [entry, 'new', tpl], { encoding: 'utf8' });
    expect(dup.status).not.toBe(0);
  });

  it('Electron 下包装脚本注入 ELECTRON_RUN_AS_NODE=1', () => {
    const w = sketchWrapperScript({ nodeBin: 'C:/App/app.exe', cliScript: 'C:/p/sketch.mjs', isElectron: true });
    expect(w).toContain('export ELECTRON_RUN_AS_NODE=1');
    expect(w).toContain("exec 'C:/App/app.exe' 'C:/p/sketch.mjs' \"$@\"");
  });

  it('品牌词：SKILL.md、references 与脚本不出现品牌名（允许机器标识）', () => {
    expect(stripAllowed(sketchSkillMarkdown())).not.toMatch(FORBIDDEN);
    const root = assetDir('sketch')!;
    for (const rel of collectFiles(root)) {
      if (rel === 'SKILL.md') continue;
      const text = fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
      expect(stripAllowed(text), rel).not.toMatch(FORBIDDEN);
    }
  });
});
