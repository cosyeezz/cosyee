// 内置 skill 登记一致性：新增内置 skill 要改多处登记，这里兜底防漏
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BUILTIN_SKILLS } from '@cosyee/shared';
import { BUILTIN_MANUAL_SKILLS } from './capabilities/skillMode.js';
import { EVOLVE_SKILL_DIRS } from './evolve/skill.js';
import { SKILL_DIR_BY_NAME } from './evolve/targets.js';
import { ASSET_DIRS } from './evolve/userAssets.js';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const SERVER_TS = fs.readFileSync(path.join(SRC, 'server.ts'), 'utf8');
const KNOWN = new Set<string>([...BUILTIN_SKILLS, ...BUILTIN_MANUAL_SKILLS]);

describe('内置 skill 登记一致性', () => {
  for (const [name, dir] of Object.entries(SKILL_DIR_BY_NAME)) {
    const full = `cosyee:${name}`;
    it(`${full} 各处都已登记`, () => {
      expect(ASSET_DIRS, 'evolve/userAssets.ts ASSET_DIRS').toContain(dir);
      expect(EVOLVE_SKILL_DIRS[full], 'evolve/skill.ts EVOLVE_SKILL_DIRS').toBe(dir);
      expect(KNOWN.has(full), 'BUILTIN_SKILLS 或 BUILTIN_MANUAL_SKILLS').toBe(true);
      expect(SERVER_TS.includes(`'${full}'`), 'server.ts 渲染调用').toBe(true);
      expect(fs.existsSync(path.join(SRC, dir, 'assets', 'SKILL.md')), `${dir}/assets/SKILL.md`).toBe(true);
    });
  }

  it('EVOLVE_SKILL_DIRS 与 SKILL_DIR_BY_NAME 一一对应', () => {
    expect(Object.keys(EVOLVE_SKILL_DIRS).sort()).toEqual(Object.keys(SKILL_DIR_BY_NAME).map((n) => `cosyee:${n}`).sort());
  });

  it('不会同时默认开启与默认手动', () => {
    for (const n of BUILTIN_MANUAL_SKILLS) expect(BUILTIN_SKILLS).not.toContain(n);
  });

  it('server/src 下凡有 assets/SKILL.md 的目录都已登记（evolve 除外）', () => {
    const dirs = new Set(Object.values(SKILL_DIR_BY_NAME));
    const withSkill = fs
      .readdirSync(SRC, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(SRC, e.name, 'assets', 'SKILL.md')))
      .map((e) => e.name)
      .filter((d) => d !== 'evolve');
    for (const d of withSkill) expect(dirs.has(d), `${d} 未登记到 SKILL_DIR_BY_NAME`).toBe(true);
  });
});
