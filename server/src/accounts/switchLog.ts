import fs from 'node:fs';
import path from 'node:path';

export interface AccountSwitchLogEntry {
  sessionId: string;
  at: number;
  from: string | null;
  to: string;
  mode: 'once' | 'pin';
  forced: boolean;
  /** 额度用尽后自动换号触发 */
  auto?: true;
}

/** 单个会话账号切换事件日志（落盘为 <stateDir>/account-switches.jsonl，每行一条 JSON） */
export class AccountSwitchLog {
  readonly filePath: string;

  constructor(stateDir: string) {
    this.filePath = path.join(stateDir, 'account-switches.jsonl');
  }

  /** 追加一条账号切换事件 */
  append(entry: AccountSwitchLogEntry): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  }

  /** 读取指定会话的所有账号切换事件（按写入顺序） */
  read(sessionId: string): AccountSwitchLogEntry[] {
    if (!fs.existsSync(this.filePath)) return [];
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return [];
    }
    const out: AccountSwitchLogEntry[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown> | null;
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
        if (obj.sessionId !== sessionId) continue;
        if (typeof obj.at !== 'number' || !Number.isFinite(obj.at)) continue;
        if (obj.from !== null && typeof obj.from !== 'string') continue;
        if (typeof obj.to !== 'string' || !obj.to) continue;
        if (obj.mode !== 'once' && obj.mode !== 'pin') continue;
        if (typeof obj.forced !== 'boolean') continue;
        out.push({
          sessionId: obj.sessionId,
          at: obj.at,
          from: obj.from,
          to: obj.to,
          mode: obj.mode,
          forced: obj.forced,
          ...(obj.auto === true ? { auto: true as const } : {}),
        });
      } catch {
        // 忽略损坏行
      }
    }
    return out;
  }
}
