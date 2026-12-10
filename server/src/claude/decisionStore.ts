// 主会话讨论定稿持久化：每会话一个文件 <state目录>/decisions/<sessionId>.json，内容 { items: Decision[] }。
// 使用 writeJsonAtomicSync 同步原子落盘，items 为空时删除文件；压缩后通过 renderDecisions 重新注入上下文。
import fs from 'node:fs';
import path from 'node:path';
import type { Decision, DecisionSource } from '@cosyee/shared';
import { isSafeId } from '../paths.js';
import { writeJsonAtomicSync } from '../state.js';

export const MAX_DECISIONS_PER_SESSION = 200;
export const MAX_DECISION_LEN = 1000;
export const MAX_REASON_LEN = 300;

const VALID_SOURCES: readonly DecisionSource[] = ['model', 'correction', 'user'];

function sanitizeDecision(raw: unknown): Decision | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.n !== 'number' || !Number.isInteger(r.n) || r.n < 1) return null;
  if (typeof r.decision !== 'string' || !r.decision.trim()) return null;
  if (typeof r.reason !== 'string') return null;
  const source = VALID_SOURCES.includes(r.source as DecisionSource) ? (r.source as DecisionSource) : 'model';
  const at = typeof r.at === 'number' && Number.isFinite(r.at) ? r.at : 0;
  const item: Decision = {
    n: r.n,
    at,
    decision: r.decision.trim().slice(0, MAX_DECISION_LEN),
    reason: r.reason.trim().slice(0, MAX_REASON_LEN),
    source,
  };
  if (typeof r.replaces === 'number' && Number.isInteger(r.replaces) && r.replaces >= 1) {
    item.replaces = r.replaces;
  }
  if (r.edited === true) item.edited = true;
  return item;
}

function sanitizeItems(raw: unknown): Decision[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const list = (raw as { items?: unknown }).items;
  if (!Array.isArray(list)) return [];
  const out: Decision[] = [];
  const seen = new Set<number>();
  for (const entry of list) {
    const clean = sanitizeDecision(entry);
    if (!clean || seen.has(clean.n)) continue;
    seen.add(clean.n);
    out.push(clean);
  }
  out.sort((a, b) => a.n - b.n);
  return out;
}

/**
 * 将讨论定稿渲染为压缩后重注入的上下文段落；被后续条目 replaces 的条目省略。
 * 没有有效条目时返回空串。
 */
export function renderDecisions(items: readonly Decision[]): string {
  if (items.length === 0) return '';
  const replaced = new Set<number>();
  for (const item of items) {
    if (typeof item.replaces === 'number') replaced.add(item.replaces);
  }
  const active = items.filter((item) => !replaced.has(item.n));
  if (active.length === 0) return '';
  const lines = active.map((item) => {
    const meta: string[] = [];
    if (item.reason) meta.push(item.reason);
    if (typeof item.replaces === 'number') meta.push(`取代 #${item.replaces}`);
    return meta.length > 0 ? `#${item.n} ${item.decision}（${meta.join('；')}）` : `#${item.n} ${item.decision}`;
  });
  return ['【讨论定稿】（压缩前记录的结论，仍然有效；被取代的已省略）', ...lines].join('\n');
}

export interface AddDecisionInput {
  decision: string;
  reason: string;
  replaces?: number;
  source: DecisionSource;
  at?: number;
  /** true 时要求 reason 非空（模型工具调用）；默认 false */
  requireReason?: boolean;
}

export type AddDecisionResult =
  | { ok: true; item: Decision; items: Decision[] }
  | { ok: false; error: string };

export type UpdateDecisionResult =
  | { ok: true; item: Decision; items: Decision[] }
  | { ok: false; error: string; notFound?: boolean };

export type RemoveDecisionResult =
  | { ok: true; items: Decision[] }
  | { ok: false; error: string; notFound?: boolean };

export class DecisionStore {
  readonly dir: string;
  private tmpSeq = 0;

  constructor(stateDir: string) {
    this.dir = path.join(stateDir, 'decisions');
  }

  filePath(sessionId: string): string {
    if (!isSafeId(sessionId)) throw new Error(`非法的 sessionId: ${sessionId}`);
    return path.join(this.dir, `${sessionId}.json`);
  }

  list(sessionId: string): Decision[] {
    if (!isSafeId(sessionId)) return [];
    const file = this.filePath(sessionId);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return sanitizeItems(raw);
    } catch {
      return [];
    }
  }

  private write(sessionId: string, items: Decision[]): void {
    if (!isSafeId(sessionId)) return;
    const file = this.filePath(sessionId);
    if (items.length === 0) {
      this.removeFile(file);
      return;
    }
    writeJsonAtomicSync(file, { items }, String(++this.tmpSeq));
  }

  add(sessionId: string, input: AddDecisionInput): AddDecisionResult {
    if (!isSafeId(sessionId)) return { ok: false, error: '非法的 sessionId' };
    const decision = typeof input.decision === 'string' ? input.decision.trim() : '';
    if (!decision) return { ok: false, error: '结论不能为空' };
    if (decision.length > MAX_DECISION_LEN) {
      return { ok: false, error: `结论不能超过 ${MAX_DECISION_LEN} 字` };
    }
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (input.requireReason && !reason) return { ok: false, error: '理由不能为空' };
    if (reason.length > MAX_REASON_LEN) {
      return { ok: false, error: `理由不能超过 ${MAX_REASON_LEN} 字` };
    }
    const items = this.list(sessionId);
    if (items.length >= MAX_DECISIONS_PER_SESSION) {
      return { ok: false, error: `讨论定稿已达上限（${MAX_DECISIONS_PER_SESSION} 条）` };
    }
    let replaces: number | undefined;
    if (input.replaces !== undefined) {
      if (typeof input.replaces !== 'number' || !Number.isInteger(input.replaces) || input.replaces < 1) {
        return { ok: false, error: 'replaces 必须是正整数' };
      }
      if (!items.some((x) => x.n === input.replaces)) {
        return { ok: false, error: `取代的条目 #${input.replaces} 不存在` };
      }
      replaces = input.replaces;
    }
    const nextN = items.reduce((m, x) => Math.max(m, x.n), 0) + 1;
    const item: Decision = {
      n: nextN,
      at: input.at ?? Date.now(),
      decision,
      reason,
      ...(replaces !== undefined ? { replaces } : {}),
      source: input.source,
    };
    const next = [...items, item];
    this.write(sessionId, next);
    return { ok: true, item, items: next };
  }

  update(sessionId: string, n: number, patch: { decision?: string; reason?: string }): UpdateDecisionResult {
    if (!isSafeId(sessionId)) return { ok: false, error: '非法的 sessionId' };
    if (!Number.isInteger(n) || n < 1) return { ok: false, error: '条目编号不合法' };
    const items = this.list(sessionId);
    const idx = items.findIndex((x) => x.n === n);
    if (idx < 0) return { ok: false, error: `条目 #${n} 不存在`, notFound: true };
    const cur = items[idx]!;
    let nextDecision = cur.decision;
    let nextReason = cur.reason;
    if (patch.decision !== undefined) {
      if (typeof patch.decision !== 'string' || !patch.decision.trim()) {
        return { ok: false, error: '结论不能为空' };
      }
      nextDecision = patch.decision.trim();
      if (nextDecision.length > MAX_DECISION_LEN) {
        return { ok: false, error: `结论不能超过 ${MAX_DECISION_LEN} 字` };
      }
    }
    if (patch.reason !== undefined) {
      if (typeof patch.reason !== 'string') {
        return { ok: false, error: '理由不合法' };
      }
      nextReason = patch.reason.trim();
      if (nextReason.length > MAX_REASON_LEN) {
        return { ok: false, error: `理由不能超过 ${MAX_REASON_LEN} 字` };
      }
    }
    const updated: Decision = { ...cur, decision: nextDecision, reason: nextReason, edited: true };
    const next = items.slice();
    next[idx] = updated;
    this.write(sessionId, next);
    return { ok: true, item: updated, items: next };
  }

  remove(sessionId: string, n: number): RemoveDecisionResult {
    if (!isSafeId(sessionId)) return { ok: false, error: '非法的 sessionId' };
    if (!Number.isInteger(n) || n < 1) return { ok: false, error: '条目编号不合法' };
    const items = this.list(sessionId);
    const idx = items.findIndex((x) => x.n === n);
    if (idx < 0) return { ok: false, error: `条目 #${n} 不存在`, notFound: true };
    const next = items.filter((_, i) => i !== idx);
    this.write(sessionId, next);
    return { ok: true, items: next };
  }

  delete(sessionId: string): void {
    if (!isSafeId(sessionId)) return;
    this.removeFile(this.filePath(sessionId));
  }

  private removeFile(file: string): void {
    try {
      fs.rmSync(file, { force: true });
    } catch { /* ignore */ }
  }
}
