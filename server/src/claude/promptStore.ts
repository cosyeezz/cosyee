// 主会话待回应请求（AskUserQuestion）与待送达一次性提示（pendingNotes）持久化：
// 每会话一个文件 <state目录>/prompts/<sessionId>.json，内容 { prompts, notes }。
// 使用 writeJsonAtomicSync 同步原子落盘，prompts 与 notes 均为空时删除文件，确保服务重启后待确认的问答与待附送提示不丢。
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { PendingPrompt } from '@cosyee/shared';
import { sanitizeQuestions } from '../engine/shared/questionReply.js';
import { isSafeId } from '../engine/shared/pathIds.js';
import { writeJsonAtomicSync } from '../state.js';

export type PersistedPromptKind = 'question';

export interface PersistedPrompt {
  id: string;
  kind: PersistedPromptKind;
  toolUseId?: string;
  /** 工具原始输入（问题列表等原样保留） */
  input: Record<string, unknown>;
  createdAt: number;
}

export interface PersistedPromptState {
  prompts: PersistedPrompt[];
  notes: string[];
}

// 旧文件中的一次性批准提示不能作为下一轮的执行授权重放。
const LEGACY_APPROVAL = 'The plan was approved. Permission mode is now auto: you can edit files and run commands.';

function sanitizePrompt(raw: unknown): PersistedPrompt | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id) return null;
  if (r.kind !== 'question') return null;
  const input =
    r.input && typeof r.input === 'object' && !Array.isArray(r.input)
      ? ({ ...(r.input as Record<string, unknown>) })
      : {};
  const toolUseId = typeof r.toolUseId === 'string' && r.toolUseId.length > 0 ? r.toolUseId : undefined;
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0;
  return {
    id: r.id,
    kind: r.kind,
    ...(toolUseId ? { toolUseId } : {}),
    input,
    createdAt,
  };
}

function sanitizeNotes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item || item.trim() === LEGACY_APPROVAL) continue;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function sanitizeState(raw: unknown): PersistedPromptState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { prompts: [], notes: [] };
  const r = raw as Record<string, unknown>;
  const prompts: PersistedPrompt[] = [];
  const seen = new Set<string>();
  if (Array.isArray(r.prompts)) {
    for (const item of r.prompts) {
      const clean = sanitizePrompt(item);
      if (!clean || seen.has(clean.id)) continue;
      seen.add(clean.id);
      prompts.push(clean);
    }
  }
  const notes = sanitizeNotes(r.notes);
  return { prompts, notes };
}

/** 将磁盘上的 PersistedPrompt 转为发往前端的 PendingPrompt；输入畸形时返回 null */
export function toPendingPrompt(p: PersistedPrompt, opts?: { stale?: boolean }): PendingPrompt | null {
  const stale = opts?.stale === true ? { stale: true as const } : {};
  const toolUseId = p.toolUseId ? { toolUseId: p.toolUseId } : {};
  if (p.kind === 'question') {
    const rawQuestions = Array.isArray(p.input.questions) ? p.input.questions : [];
    const questions = sanitizeQuestions(rawQuestions);
    if (questions.length === 0) return null;
    return {
      kind: 'question',
      id: p.id,
      ...toolUseId,
      questions,
      at: p.createdAt,
      ...stale,
    };
  }
  return null;
}

export class PromptStore {
  readonly dir: string;
  private tmpSeq = 0;

  constructor(stateDir: string) {
    this.dir = path.join(stateDir, 'prompts');
  }

  /** 指定会话的 prompt 持久化文件绝对路径 */
  filePath(sessionId: string): string {
    if (!isSafeId(sessionId)) throw new Error(`非法的 sessionId: ${sessionId}`);
    return path.join(this.dir, `${sessionId}.json`);
  }

  /** 列出磁盘上存在 prompt 文件的全部会话 id */
  listSessions(strict = false): string[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch (error) {
      if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return [];
    }
    const out: string[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (isSafeId(id)) out.push(id);
    }
    return out;
  }

  /** 仅冷启动核对原始卡片，不改写文件，也不让上轮遗留卡阻止新轮续接。 */
  hasRetiredPrompt(sessionId: string, since?: number): boolean {
    if (!isSafeId(sessionId)) return false;
    try {
      const file = this.filePath(sessionId);
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(raw?.prompts)) return true;
      const cards = raw.prompts.filter((p: unknown) => p && typeof p === 'object' && 'kind' in p && p.kind === 'plan');
      // 仅剩批准通知时以文件时间为界；有旧卡则优先使用卡片自身的时间。
      if (!cards.length) return Array.isArray(raw.notes) &&
        raw.notes.some((n: unknown) => typeof n === 'string' && n.trim() === LEGACY_APPROVAL) &&
        (since === undefined || fs.statSync(file).mtimeMs >= since);
      return cards.some((p: Record<string, unknown>) => {
        if (since === undefined) return true;
        const at = typeof p.createdAt === 'number' && p.createdAt > 0 ? p.createdAt : fs.statSync(file).mtimeMs;
        return at >= since;
      });
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }

  /** 恢复授权不能把坏文件当作无待答。界面读取仍沿用下面的容错路径。 */
  recoveryPrompts(sessionId: string) {
    if (!isSafeId(sessionId)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath(sessionId), 'utf8'));
      if (!Array.isArray(raw?.prompts)) throw new SyntaxError('待答记录损坏');
      // 仅忽略已退役的记录；损坏、未知或重复的问答仍拒绝自动恢复。
      raw.prompts = raw.prompts.filter((p: unknown) => !(p && typeof p === 'object' && 'kind' in p && p.kind === 'plan'));
      const prompts = sanitizeState(raw).prompts;
      if (prompts.length !== raw.prompts.length) throw new SyntaxError('待答记录损坏');
      return prompts;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  /** 读取会话的持久化 prompts 与 notes（不存在或损坏返回空结构） */
  read(sessionId: string): PersistedPromptState {
    if (!isSafeId(sessionId)) return { prompts: [], notes: [] };
    const file = this.filePath(sessionId);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return sanitizeState(raw);
    } catch {
      return { prompts: [], notes: [] };
    }
  }

  /** 整体同步原子落盘；prompts 与 notes 均为空时删除文件 */
  write(sessionId: string, state: PersistedPromptState): void {
    if (!isSafeId(sessionId)) return;
    const file = this.filePath(sessionId);
    const clean = sanitizeState(state);
    if (clean.prompts.length === 0 && clean.notes.length === 0) {
      this.removeFile(file);
      return;
    }
    try {
      writeJsonAtomicSync(file, clean, String(++this.tmpSeq));
    } catch (e) {
      console.warn(`[promptStore] 写入 ${path.basename(file)} 失败:`, e instanceof Error ? e.message : e);
    }
  }

  /** 按 id 去重写入或更新一条待回应请求并同步落盘 */
  upsertPrompt(sessionId: string, prompt: PersistedPrompt): PersistedPromptState {
    if (!isSafeId(sessionId)) return { prompts: [], notes: [] };
    const clean = sanitizePrompt(prompt);
    const cur = this.read(sessionId);
    if (!clean) return cur;
    const idx = cur.prompts.findIndex((p) => p.id === clean.id);
    if (idx >= 0) cur.prompts[idx] = clean;
    else cur.prompts.push(clean);
    this.write(sessionId, cur);
    return cur;
  }

  /** 按 id 删除一条待回应请求并同步落盘（为空时删文件）；返回被移除的条目或 null */
  removePrompt(sessionId: string, promptId: string, expectedQuestion?: PersistedPrompt): PersistedPrompt | null {
    if (!isSafeId(sessionId) || !promptId) return null;
    const cur = this.read(sessionId);
    const idx = cur.prompts.findIndex((p) => p.id === promptId);
    if (idx < 0) return null;
    const current = cur.prompts[idx];
    if (expectedQuestion && (current?.kind !== 'question' || !isDeepStrictEqual(current, expectedQuestion))) return null;
    const [removed] = cur.prompts.splice(idx, 1);
    this.write(sessionId, cur);
    return removed ?? null;
  }

  /** 清空该会话的全部待回应请求（保留 notes）；两者均空时删文件 */
  clearPrompts(sessionId: string): void {
    if (!isSafeId(sessionId)) return;
    const cur = this.read(sessionId);
    if (cur.prompts.length === 0) return;
    this.write(sessionId, { prompts: [], notes: cur.notes });
  }

  /** 追加一条待送达一次性提示（按内容去重）并同步落盘 */
  addNote(sessionId: string, note: string): void {
    if (!isSafeId(sessionId) || !note) return;
    const cur = this.read(sessionId);
    if (cur.notes.includes(note)) return;
    cur.notes.push(note);
    this.write(sessionId, cur);
  }

  /** 移除指定内容的一条待送达一次性提示并同步落盘（prompts 与 notes 均空时删文件） */
  removeNote(sessionId: string, note: string): void {
    if (!isSafeId(sessionId) || !note) return;
    const cur = this.read(sessionId);
    if (!cur.notes.includes(note)) return;
    this.write(sessionId, { prompts: cur.prompts, notes: cur.notes.filter((n) => n !== note) });
  }

  /** 整体替换该会话的待送达一次性提示并同步落盘（prompts 与 notes 均空时删文件） */
  setNotes(sessionId: string, notes: readonly string[]): void {
    if (!isSafeId(sessionId)) return;
    const cur = this.read(sessionId);
    const clean = sanitizeNotes(notes);
    if (cur.notes.length === clean.length && cur.notes.every((n, i) => n === clean[i])) return;
    this.write(sessionId, { prompts: cur.prompts, notes: clean });
  }

  /** 取出并清空该会话的全部待送达一次性提示（同步落盘；若 prompts 也空则删文件） */
  takeNotes(sessionId: string): string[] {
    if (!isSafeId(sessionId)) return [];
    const cur = this.read(sessionId);
    if (cur.notes.length === 0) return [];
    const taken = [...cur.notes];
    this.write(sessionId, { prompts: cur.prompts, notes: [] });
    return taken;
  }

  /** 删除指定会话的持久化文件 */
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
