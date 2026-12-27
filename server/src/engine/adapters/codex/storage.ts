import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const codexStorage = {
  kind: 'thread',
  async file(root: string, id: string) {
    const names = await readdir(root, { recursive: true });
    const paths = names.filter(name => name.endsWith(`-${id}.jsonl`));
    if (!paths.length) return null;
    if (paths.length === 1) return join(root, paths[0]!);
  },
} as const;
