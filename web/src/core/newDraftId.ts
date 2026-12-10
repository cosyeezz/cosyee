// 每个工作空间「还没发出首条消息的新会话」的 id：再点「新建」/ 刷新后回到这个工作空间的新会话时沿用它，
// 输入框草稿（按会话 id 存，见 ui/composer/draft.ts）才能找回来。存在 localStorage（键名 cz-new-draft-ids），值为 { [目录键]: 会话 id }。
// 首条消息发出后调用 forgetNewDraftId，下次新建才分配新 id。

export const NEW_DRAFT_IDS_KEY = 'cz-new-draft-ids';

/** 目录键：与 samePath 同一套规则（不区分大小写、忽略末尾分隔符） */
const dirKey = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase();

function readMap(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(NEW_DRAFT_IDS_KEY) || 'null') as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, string> = {};
    for (const [k, id] of Object.entries(v as Record<string, unknown>)) if (typeof id === 'string' && id) out[k] = id;
    return out;
  } catch {
    return {};
  }
}

function writeMap(map: Record<string, string>): void {
  try {
    if (Object.keys(map).length === 0) localStorage.removeItem(NEW_DRAFT_IDS_KEY);
    else localStorage.setItem(NEW_DRAFT_IDS_KEY, JSON.stringify(map));
  } catch { /* 存不下就只在本次生效 */ }
}

/** 取该目录未发出的新会话 id；没有就用 newId 分配一个并记下 */
export function newDraftId(cwd: string, newId: () => string): string {
  const map = readMap();
  const key = dirKey(cwd);
  const hit = map[key];
  if (hit) return hit;
  const id = newId();
  map[key] = id;
  writeMap(map);
  return id;
}

/** 把某目录的新会话 id 换成指定 id（分支时预填了原文的新草稿） */
export function setNewDraftId(cwd: string, id: string): void {
  const map = readMap();
  map[dirKey(cwd)] = id;
  writeMap(map);
}

/** 这个 id 的会话已发出首条消息：不再作为新会话沿用 */
export function forgetNewDraftId(id: string): void {
  const map = readMap();
  let changed = false;
  for (const [k, v] of Object.entries(map)) {
    if (v === id) {
      delete map[k];
      changed = true;
    }
  }
  if (changed) writeMap(map);
}
