// 会话 → 主引擎绑定表（sessionId → { engine, accountId?, nativeId? }），落盘 <cosyee 数据目录>/session-engines.json。
// 没有记录 = claude（老会话零影响）。写法参照 SessionAccounts：内存表 + 变更即同步原子落盘。
import fs from 'node:fs';
import path from 'node:path';
import { cosyeeHome } from '../paths.js';
import { writeJsonAtomicSync } from '../state.js';
import type { EngineId } from './types.js';
import type { SessionEngineBinding } from '@cosyee/shared';
export type { SessionEngineBinding } from '@cosyee/shared';

interface StoredBinding {
  engine: string;
  /** Agy、Codex 和 Pi 的账号属于各自的后端，不能写入 Claude 的账号表。 */
  accountId?: string;
  /** Agy 会话 ID、Codex 线程 ID 或 Pi 会话文件路径。Claude 与 sessionId 相同，不记。 */
  nativeId?: string;
}

const ENGINE_IDS: readonly EngineId[] = ['claude', 'agy', 'pi', 'codex'];

export function isEngineId(v: unknown): v is EngineId {
  return typeof v === 'string' && (ENGINE_IDS as readonly string[]).includes(v);
}

export function unavailableEngineReason(engine: string): string {
  return `会话引擎不可用：${engine}`;
}

/** 只有当前版本支持的绑定才能交给执行路径。 */
export function requireKnownBinding(binding: StoredBinding): SessionEngineBinding {
  const { engine } = binding;
  if (!isEngineId(engine)) throw new Error(unavailableEngineReason(engine));
  return { ...binding, engine };
}

export function defaultSessionEnginesFile(): string {
  return path.join(cosyeeHome(), 'session-engines.json');
}

export class SessionEngines {
  private table = new Map<string, StoredBinding>();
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
      if (typeof r.engine !== 'string') continue;
      this.table.set(sid, {
        engine: r.engine,
        ...(typeof r.accountId === 'string' ? { accountId: r.accountId } : {}),
        ...(typeof r.nativeId === 'string' ? { nativeId: r.nativeId } : {}),
      });
    }
  }

  private save(): void {
    writeJsonAtomicSync(this.file, Object.fromEntries(this.table), String(++this.seq));
  }

  /** 会话绑定的引擎；无记录 = claude */
  get(sessionId: string): StoredBinding {
    const b = this.table.get(sessionId);
    return b ? { ...b } : { engine: 'claude' };
  }

  /** 列表协议只接收已知类型，未知绑定省略引擎字段。 */
  knownEngineId(sessionId: string): EngineId | undefined {
    const { engine } = this.get(sessionId);
    return isEngineId(engine) ? engine : undefined;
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
