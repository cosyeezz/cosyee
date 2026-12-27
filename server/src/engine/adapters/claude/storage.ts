import { lstatSync } from 'node:fs';
import path from 'node:path';
import { encodeCwdCandidates, isSessionUuid } from '../../shared/pathIds.js';

export const claudeStorage = {
  kind: 'claude',
  valid: isSessionUuid,
  anchor: (ids: readonly string[]) => ids[0],
  // 写进 stdin 不代表 CLI 已发布历史文件。
  transcript(id: string, cwd: string, home: () => string) {
    if (!isSessionUuid(id)) return;
    for (const name of encodeCwdCandidates(cwd)) {
      const dir = path.join(home(), 'projects', name);
      if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      const file = path.join(dir, id + '.jsonl');
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (info?.isFile() && info.size > 0) return file;
    }
  },
  evidence(entry: { type?: string; uuid?: unknown; attachment?: { source_uuid?: unknown } },
      wanted: (id: unknown) => boolean, state: { user: boolean; complete: boolean; found: boolean }) {
    // 插话写成附件，原消息编号在 source_uuid。
    if (wanted(entry.attachment?.source_uuid)) state.found = true;
    if (entry.type !== 'user') return;
    state.user = true;
    if (typeof entry.uuid !== 'string') state.complete = false;
    if (wanted(entry.uuid)) state.found = true;
  },
} as const;
