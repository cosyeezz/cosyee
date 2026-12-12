// 会话 → 主引擎绑定表（sessionId → { engine, accountId?, nativeId? }），落盘 <cosyee 数据目录>/session-engines.json。
// 没有记录 = claude（老会话零影响）。写法参照 SessionAccounts：内存表 + 变更即同步原子落盘。
import fs from 'node:fs';
import path from 'node:path';
import { cosyeeHome } from '../paths.js';
import { writeJsonAtomicSync } from '../state.js';
import type { EngineId } from './types.js';

export interface SessionEngineBinding {
  engine: EngineId;
  /** agy 和 pi 的账号属于各自的后端，不能写入 Claude 的账号表。 */
  accountId?: string;
  /** 引擎原生会话 id（agy / pi 的会话 id；claude 与 sessionId 相同，不记） */
  nativeId?: string;
}

const ENGINE_IDS: readonly EngineId[] = ['claude', 'agy', 'pi', 'codex'];

export function isEngineId(v: unknown): v is EngineId {
  return typeof v === 'string' && (ENGINE_IDS as readonly string[]).includes(v);
}

export function defaultSessionEnginesFile(): string {
  return path.join(cosyeeHome(), 'session-engines.json');
}

export class SessionEngines {
  private table = new Map<string, SessionEngineBinding>();
  private seq = 0;

  constructor(private readonly file: string = defaultSessionEnginesFile()) {
    this.load();
  }

  private load(): void {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return; // 不存在或损坏：当作空表
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    for (const [sid, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const r = v as Record<string, unknown>;
      if (!isEngineId(r.engine)) continue;
      this.table.set(sid, {
        engine: r.engine,
        ...(typeof r.accountId === 'string' && r.accountId ? { accountId: r.accountId } : {}),
        ...(typeof r.nativeId === 'string' && r.nativeId ? { nativeId: r.nativeId } : {}),
      });
    }
  }

  private save(): void {
    writeJsonAtomicSync(this.file, Object.fromEntries(this.table), String(++this.seq));
  }

  /** 会话绑定的引擎；无记录 = claude */
  get(sessionId: string): SessionEngineBinding {
    const b = this.table.get(sessionId);
    return b ? { ...b } : { engine: 'claude' };
  }

  /** 是否有显式记录 */
  has(sessionId: string): boolean {
    return this.table.has(sessionId);
  }

  set(sessionId: string, binding: SessionEngineBinding): void {
    const next: SessionEngineBinding = {
      engine: binding.engine,
      ...(binding.accountId ? { accountId: binding.accountId } : {}),
      ...(binding.nativeId ? { nativeId: binding.nativeId } : {}),
    };
    const old = this.table.get(sessionId);
    if (old && old.engine === next.engine && old.nativeId === next.nativeId && old.accountId === next.accountId) return;
    this.table.set(sessionId, next);
    this.save();
  }

  delete(sessionId: string): void {
    if (!this.table.delete(sessionId)) return;
    this.save();
  }
}
