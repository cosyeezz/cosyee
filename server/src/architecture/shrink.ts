/**
 * 例外清单缩减命令（只许减少，不许增加）。
 * 用法：在仓库根目录运行 `npx tsx server/src/architecture/shrink.ts`
 * 若检测到新增越界，拒绝更新并退出码 1；新增例外必须手改 exceptions.json 并写明原因。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadExceptions, saveExceptions, shrinkExceptions } from './exceptions.ts';
import { scanArchitecture } from './scanner.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const exceptionsPath = path.join(here, 'exceptions.json');

const scan = scanArchitecture(repoRoot);
const current = loadExceptions(exceptionsPath);
const result = shrinkExceptions(scan, current);

if (!result.ok) {
  console.error('拒绝更新 exceptions.json：检测到新增越界（更新命令只能减少条目，新增必须手改并写原因）：');
  for (const line of result.added) console.error('  - ' + line);
  process.exit(1);
}

if (!result.changed) {
  console.log('exceptions.json 已与现状一致，无需缩减。');
  process.exit(0);
}

saveExceptions(exceptionsPath, result.next);
console.log(`已缩减 exceptions.json（共 ${result.summary.length} 项变更）：`);
for (const line of result.summary) console.log('  - ' + line);
