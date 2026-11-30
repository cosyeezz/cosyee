import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isBuiltinSkill } from '@cosyee/shared';
import { readSkillAsset } from './skillAssets.js';
import { SHIP_FULL_SKILL, ensureShipPlugin, shipSkillMarkdown } from './ship/skill.js';

const SHIP_PY = readSkillAsset('ship', 'scripts/ship.py');

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('内置 ship skill', () => {
  it('是锁定的内置 skill：cosyee:ship', () => {
    expect(SHIP_FULL_SKILL).toBe('cosyee:ship');
    expect(isBuiltinSkill(SHIP_FULL_SKILL)).toBe(true);
  });

  it('写出 SKILL.md 与 scripts/ship.py，SKILL.md 里是脚本的绝对路径（Windows 正斜杠）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-ship-'));
    dirs.push(dir);
    ensureShipPlugin({ pluginDir: dir, platform: 'win32' });
    const script = path.join(dir, 'skills', 'ship', 'scripts', 'ship.py');
    expect(fs.readFileSync(script, 'utf8')).toBe(SHIP_PY);
    const md = fs.readFileSync(path.join(dir, 'skills', 'ship', 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\nname: ship\ndescription: /);
    expect(md).toContain(`python '${script.replace(/\\/g, '/')}' pull`);
    expect(md).not.toContain('<本 skill 目录>');

    // 内容没变不重写
    const before = fs.statSync(script).mtimeMs;
    ensureShipPlugin({ pluginDir: dir, platform: 'win32' });
    expect(fs.statSync(script).mtimeMs).toBe(before);
  });

  it('脚本正文完整：带入口与结果行', () => {
    expect(SHIP_PY.startsWith('#!/usr/bin/env python3')).toBe(true);
    expect(SHIP_PY).toContain('RESULT: ');
    expect(SHIP_PY).toContain("if __name__ == \"__main__\":");
  });

  it('路径里的单引号被转义', () => {
    expect(shipSkillMarkdown("/a/it's/ship.py")).toContain(`python '/a/it'\\''s/ship.py' status`);
  });

});
