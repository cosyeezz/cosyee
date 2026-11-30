// 上次打开的会话：刷新 / 重开页面后回到它。存在 localStorage（键名 cz-last-session）。
// draft=true 表示停在某个工作空间的空白新会话上（磁盘上没有记录），恢复时只回到那个工作空间的新会话。
export const LAST_SESSION_KEY = 'cz-last-session';

export interface LastSession {
  id: string;
  cwd: string;
  draft: boolean;
}

export function readLastSession(): LastSession | null {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_SESSION_KEY) || 'null') as Partial<LastSession> | null;
    if (!v || typeof v.id !== 'string' || typeof v.cwd !== 'string' || !v.id || !v.cwd) return null;
    return { id: v.id, cwd: v.cwd, draft: v.draft === true };
  } catch {
    return null;
  }
}

export function saveLastSession(s: LastSession | null) {
  try {
    if (!s) localStorage.removeItem(LAST_SESSION_KEY);
    else localStorage.setItem(LAST_SESSION_KEY, JSON.stringify(s));
  } catch { /* 存不下就只在本次生效 */ }
}
