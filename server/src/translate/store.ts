// 选中翻译的译文按会话落盘：<stateDir>/translations/<sessionId>.json（内容为 TranslationMap），同步原子写。
// 翻译的 token 用量按会话追加：<stateDir>/translations/<sessionId>.usage.jsonl（每行一个 CachePoint，同 id 读取时合并）。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isTranslateLang, pushCachePoint, type CachePoint, type ReplySource, type TranslateLang, type TranslationEntry, type TranslationMap } from '@cosyee/shared';
import { isSafeId } from '../engine/shared/pathIds.js';
import { writeJsonAtomicSync } from '../state.js';

/** 每个会话最多保留的译文条数（超出时删最旧的） */
export const TRANSLATION_MAX_PER_SESSION = 500;
/** 单条译文最大字数 */
export const TRANSLATION_TEXT_MAX = 20000;
/** 原文最大字数 */
export const TRANSLATE_SOURCE_MAX = 8000;

const CONTEXT_MAX = 64;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function sanitizeEntry(raw: unknown): TranslationEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const id = str(o.id);
  const msgId = str(o.msgId);
  const exact = str(o.exact);
  const text = str(o.text);
  if (!id || !msgId || !exact || !text) return null;
  if (!isTranslateLang(o.lang)) return null;
  const at = typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : 0;
  const toolUseId = str(o.toolUseId);
  const prefix = str(o.prefix);
  const suffix = str(o.suffix);
  const model = str(o.model);
  return {
    id: id.slice(0, 80),
    msgId,
    ...(toolUseId ? { toolUseId } : {}),
    exact: exact.slice(0, TRANSLATE_SOURCE_MAX),
    ...(prefix ? { prefix: prefix.slice(0, CONTEXT_MAX) } : {}),
    ...(suffix ? { suffix: suffix.slice(0, CONTEXT_MAX) } : {}),
    lang: o.lang,
    text: text.slice(0, TRANSLATION_TEXT_MAX),
    at,
    ...(model ? { model: model.slice(0, 120) } : {}),
  };
}

/** 清洗译文表：丢弃非法项，按 at 升序，整体最多 500 条（保留较新的） */
export function sanitizeTranslationMap(raw: unknown): TranslationMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const all: TranslationEntry[] = [];
  for (const list of Object.values(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const e = sanitizeEntry(item);
      if (e) all.push(e);
    }
  }
  all.sort((a, b) => a.at - b.at);
  const kept = all.length > TRANSLATION_MAX_PER_SESSION ? all.slice(all.length - TRANSLATION_MAX_PER_SESSION) : all;
  const out: TranslationMap = {};
  for (const e of kept) (out[e.msgId] ??= []).push(e);
  return out;
}

const sameSource = (e: TranslationEntry, s: ReplySource): boolean =>
  e.msgId === s.msgId && e.toolUseId === s.toolUseId && e.exact === s.exact && (e.prefix ?? '') === (s.prefix ?? '') && (e.suffix ?? '') === (s.suffix ?? '');

export class TranslationStore {
  readonly dir: string;
  private tmpSeq = 0;

  constructor(stateDir: string) {
    this.dir = path.join(stateDir, 'translations');
  }

  filePath(sessionId: string): string {
    if (!isSafeId(sessionId)) throw new Error(`非法的 sessionId: ${sessionId}`);
    return path.join(this.dir, `${sessionId}.json`);
  }

  usagePath(sessionId: string): string {
    if (!isSafeId(sessionId)) throw new Error(`非法的 sessionId: ${sessionId}`);
    return path.join(this.dir, `${sessionId}.usage.jsonl`);
  }

  /** 追加一个用量点（取消 / 出错时已产生的用量也要记，所以逐点即时写）；写失败静默 */
  appendUsage(sessionId: string, point: CachePoint): void {
    if (!isSafeId(sessionId) || !point.id) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(this.usagePath(sessionId), `${JSON.stringify(point)}\n`, 'utf8');
    } catch { /* 用量只为展示 */ }
  }

  /** 读取会话的全部翻译用量点（同 id 合并，输出取较大值） */
  readUsage(sessionId: string, until?: number): CachePoint[] {
    if (!isSafeId(sessionId)) return [];
    let raw: string;
    try {
      raw = fs.readFileSync(this.usagePath(sessionId), 'utf8');
    } catch {
      return [];
    }
    const points: CachePoint[] = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        const p = JSON.parse(line) as unknown;
        if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
        const o = p as CachePoint;
        if (typeof o.id !== 'string' || !o.id) continue;
        if (until !== undefined && !(typeof o.at === 'number' && o.at > 0 && o.at <= until)) continue;
        pushCachePoint(points, o);
      } catch { /* 跳过坏行 */ }
    }
    return points;
  }

  read(sessionId: string): TranslationMap {
    if (!isSafeId(sessionId)) return {};
    try {
      return sanitizeTranslationMap(JSON.parse(fs.readFileSync(this.filePath(sessionId), 'utf8')));
    } catch {
      return {};
    }
  }

  private write(sessionId: string, map: TranslationMap): void {
    const file = this.filePath(sessionId);
    if (Object.keys(map).length === 0) {
      this.removeFile(file);
      return;
    }
    writeJsonAtomicSync(file, map, String(++this.tmpSeq));
  }

  /**
   * 保存一条译文：同一 (msgId, toolUseId, exact, prefix, suffix) 已有条目则替换（沿用旧 id），否则新增；
   * 超过 500 条时删最旧的。返回实际保存的条目。
   */
  upsert(sessionId: string, src: ReplySource, v: { lang: TranslateLang; text: string; model?: string; at?: number }): TranslationEntry {
    if (!isSafeId(sessionId)) throw new Error(`非法的 sessionId: ${sessionId}`);
    const map = this.read(sessionId);
    const list = map[src.msgId] ?? [];
    const old = list.find((e) => sameSource(e, src));
    const entry: TranslationEntry = {
      id: old?.id ?? randomUUID(),
      msgId: src.msgId,
      ...(src.toolUseId ? { toolUseId: src.toolUseId } : {}),
      exact: src.exact.slice(0, TRANSLATE_SOURCE_MAX),
      ...(src.prefix ? { prefix: src.prefix.slice(0, CONTEXT_MAX) } : {}),
      ...(src.suffix ? { suffix: src.suffix.slice(0, CONTEXT_MAX) } : {}),
      lang: v.lang,
      text: v.text.slice(0, TRANSLATION_TEXT_MAX),
      at: v.at ?? Date.now(),
      ...(v.model ? { model: v.model } : {}),
    };
    map[src.msgId] = [...list.filter((e) => e !== old), entry].sort((a, b) => a.at - b.at);
    const next = sanitizeTranslationMap(map);
    this.write(sessionId, next);
    return entry;
  }

  /** 删除一条译文；不存在返回 false */
  remove(sessionId: string, entryId: string): boolean {
    if (!isSafeId(sessionId)) return false;
    const map = this.read(sessionId);
    let found = false;
    for (const [k, list] of Object.entries(map)) {
      const rest = list.filter((e) => e.id !== entryId);
      if (rest.length !== list.length) {
        found = true;
        if (rest.length) map[k] = rest;
        else delete map[k];
      }
    }
    if (found) this.write(sessionId, map);
    return found;
  }

  /** 删除会话的全部译文（永久删除会话时） */
  delete(sessionId: string): void {
    if (!isSafeId(sessionId)) return;
    this.removeFile(this.filePath(sessionId));
    this.removeFile(this.usagePath(sessionId));
  }

  private removeFile(file: string): void {
    try {
      fs.rmSync(file, { force: true });
    } catch { /* ignore */ }
  }
}
