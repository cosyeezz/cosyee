import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

it('Cosyee 预设与仓库设计文件逐字一致', () => {
  const source = path.resolve(import.meta.dirname, '../../../design');
  const preset = path.join(import.meta.dirname, 'assets/spec/presets/cosyee');
  const hint = '请运行 node server/scripts/sync-design-preset.mjs';
  const designs = (dir: string) => fs.readdirSync(path.join(dir, 'designs')).filter(f => f.endsWith('.json')).sort();
  const names = designs(source);
  expect(fs.existsSync(path.join(preset, 'designs')), hint).toBe(true);
  expect(designs(preset), hint).toEqual(names);
  for (const file of ['ui-spec.json', 'active.json', ...names.map(f => path.join('designs', f))]) {
    const target = path.join(preset, file);
    expect(fs.existsSync(target), hint).toBe(true);
    expect(fs.readFileSync(target).equals(fs.readFileSync(path.join(source, file))), `${file}：${hint}`).toBe(true);
  }
});
