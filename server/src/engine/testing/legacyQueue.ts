import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 仅给启动迁移测试准备旧版 JSON，不经信箱或运行库写入。 */
export function seedLegacyQueue(state: string, session: string, entries: readonly unknown[]) {
  const dir = join(state, 'queues');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${session}.json`), JSON.stringify(entries));
}
