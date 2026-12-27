import { lstatSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { importPiFile } from '../acp/migrate.js';
import { fault } from '../../contract.js';

function valid(id: string) {
  return /^[\w-][\w.-]{0,233}\.jsonl$/.test(id) && !id.includes('..')
    && !/^(con|aux|nul|prn|com[0-9]|lpt[0-9])\./i.test(id);
}

export const piStorage = {
  kind: 'file', valid,
  name(id: string, native: string | undefined, home: () => string) {
    if (!native) return native;
    if (path.isAbsolute(native)) {
      if (path.dirname(native) !== path.join(home(), 'pi-sessions')) throw fault('INVALID_ARGUMENT', '旧 Pi 会话超出历史目录');
      return path.basename(native);
    }
    return /^[\w-]{1,128}$/.test(native) ? id + '.jsonl' : native;
  },
  legacy(id: string, isNew?: boolean) { return !isNew ? id + '.jsonl' : undefined; },
  importLegacy(importFile: typeof importPiFile, home: string, dir: string, legacy: string,
      cwd: string, accountId: string, sessionId: string, native?: string) {
    const root = path.join(home, 'pi-sessions');
    return importFile(root, dir, path.join(root, legacy), {
      cwd, accountId, id: native && /^[\w-]+$/.test(native) && native !== sessionId ? native : undefined,
    });
  },
  published(dir: string | undefined, id: string) {
    if (!dir || !valid(id)) return false;
    try {
      const sessions = path.join(dir, 'sessions');
      if (!lstatSync(dir).isDirectory() || !lstatSync(sessions).isDirectory()) return false;
      const file = lstatSync(path.join(sessions, id));
      return file.isFile() && file.nlink === 1 && file.size > 0;
    } catch { return false; }
  },
  async file(root: string, id: string) {
    const file = path.join(root, id);
    return (await stat(file)).isFile() ? file : undefined;
  },
} as const;
