import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { Sessions } from '../../sessions.js';
import type { CodexProc } from '../../delegate/codexAppServer.js';
import type { Json } from '../../transcript.js';
import { HttpError } from '../../workspaces.js';
import type { TranscriptStore } from '../kit/transcript.js';

function mismatch(): never {
  throw new HttpError(400, '无法对齐 Codex 原生历史与会话转录');
}

export async function historyPoint(proc: CodexProc, threadId: string, store: TranscriptStore, targetId: string) {
  await store.append({});
  const lines = fs.readFileSync(store.file, 'utf8').split('\n').filter(Boolean);
  const rows: Json[] = lines.map(line => JSON.parse(line));
  const users = rows.filter(row => row.type === 'user' && !row.isMeta && typeof row.message.content === 'string');
  const index = users.findIndex(row => row.uuid === targetId);
  if (index < 0) throw new HttpError(400, '在会话记录里找不到这条消息');
  const turns: { id: string; items: Json[] }[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: Json = await proc.request('thread/turns/list', { threadId, sortDirection: 'asc', itemsView: 'full', limit: 100, cursor });
    for (const turn of page.data) {
      if (!turn.id || seen.has(turn.id) || (turn.itemsView && turn.itemsView !== 'full') ||
          !Array.isArray(turn.items) || turn.status === 'inProgress') mismatch();
      seen.add(turn.id);
      turns.push(turn);
    }
    if (page.nextCursor && !page.data.length) mismatch();
    cursor = page.nextCursor;
  } while (cursor);

  const points: { i: number; clientId?: string; steer: boolean }[] = [];
  for (const [i, turn] of turns.entries()) {
    let steer = false;
    for (const item of turn.items) {
      if (item.type !== 'userMessage') continue;
      if (!item.clientId?.startsWith('cosyee-hidden:')) points.push({ i, clientId: item.clientId, steer });
      steer = true;
    }
  }
  if (points.length !== users.length || points.some((p, n) => p.clientId && p.clientId !== users[n].uuid)) mismatch();
  const { i, steer } = points[index];
  if (steer) throw new HttpError(400, 'Codex 只能按整轮分支/回退，插话消息不能作为分支或回退点');
  const cut = rows.indexOf(users[index]);
  return {
    beforeTurnId: turns[i].id, lastTurnId: turns[i - 1]?.id,
    prefillText: users[index].message.content as string,
    keep: lines.filter((_, n) => n < cut || rows[n].type === 'custom-title').map(line => line + '\n').join(''),
  };
}

// 先完成本机可能失败的写入与替换，原生拒绝时原子还原原文件。
export async function revert(proc: CodexProc, threadId: string, file: string, beforeTurnId: string, keep: string) {
  const tmp = file + '.' + randomUUID();
  const backup = tmp + '.bak';
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  try {
    fs.writeFileSync(tmp, keep, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(backup, { force: true });
    throw error;
  }
  try {
    const result = await proc.request('thread/revert', { threadId, beforeTurnId });
    if (result.thread?.id !== threadId) throw new Error('Codex 回退结果缺少原线程');
  } catch (error) {
    fs.renameSync(backup, file);
    throw error;
  }
  Sessions.invalidateHistory(file);
  // 原生回退已提交，清理备份失败不能再回滚单侧历史。
  await fs.promises.rm(backup, { force: true }).catch(() => {});
}
