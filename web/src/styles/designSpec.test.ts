// 设计规范门槛：design/ 下的规范与当前设计完整，且界面代码相对 design/baseline.json 没有新增违规（棘轮，只减不增）。
// 修到违规减少后执行 `node server/src/uiDesign/assets/scripts/ui.mjs spec baseline` 收紧基线。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const uiScript = path.join(root, 'server/src/uiDesign/assets/scripts/ui.mjs');

function spec(...args: string[]) {
  const r = spawnSync(process.execPath, [uiScript, 'spec', ...args, '--root', root], { encoding: 'utf8', timeout: 120_000 });
  return { code: r.status, out: JSON.parse(r.stdout.trim() || '{}'), stderr: r.stderr };
}

describe('设计规范', () => {
  it('规范与当前设计完整', () => {
    const r = spec('validate');
    expect(r.out.errors, r.stderr).toEqual([]);
    expect(r.code).toBe(0);
  });

  it('相对基线没有新增违规', () => {
    const r = spec('lint', '--baseline', '--max', '50');
    const increased = r.out.baseline?.increased ?? [];
    const detail = increased
      .map((x: { rule: string; file: string; base: number; now: number }) => `${x.file} ${x.rule} ${x.base} → ${x.now}`)
      .join('\n');
    expect(increased, `新增违规（改用组件库与规范变量，见 design/ui-spec.md）：\n${detail}`).toEqual([]);
    expect(r.code).toBe(0);
  });
}, 180_000);
