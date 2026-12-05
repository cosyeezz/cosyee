// 画布改动的暂存与带回：
// - 每个草图块按「会话 id + 原文哈希」存当前改后的源码，刷新页面后画布仍显示改后的样子；
// - 改过但还没发出去的块记在待带回列表里，下次发消息时以 ```sketch 块追加到消息末尾，并上报一条 evolve 问题。
// 会话 id 取自 FlowMeta.sessionId；预览浮窗等没有会话的地方为空，改动只留在内存里。
import { api } from '../../core/api';

const EDIT_PREFIX = 'cz-sketch:';
const PENDING_PREFIX = 'cz-sketch-pending:';

export interface PendingSketch {
  /** 原文哈希 */
  hash: string;
  /** 改后的完整源码 */
  src: string;
  /** 做过的操作：move / label */
  ops: string[];
}

export function hashSrc(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36) + s.length.toString(36);
}

function read<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    if (value == null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 存储不可用时只在内存里改 */
  }
}

/** 读某个块改后的源码；没改过返回 null */
export function loadEdited(session: string | null, hash: string): string | null {
  if (!session) return null;
  return read<{ src: string }>(`${EDIT_PREFIX}${session}:${hash}`)?.src ?? null;
}

export function loadPending(session: string): PendingSketch[] {
  return read<PendingSketch[]>(PENDING_PREFIX + session) ?? [];
}

/**
 * 记录一次画布改动。src 等于原文（还原）时清掉改后源码并移出待带回列表。
 */
export function saveEdit(session: string | null, hash: string, original: string, src: string, op: string | null): void {
  if (!session) return;
  const pending = loadPending(session).filter((p) => p.hash !== hash);
  const prevOps = loadPending(session).find((p) => p.hash === hash)?.ops ?? [];
  if (src === original) {
    write(`${EDIT_PREFIX}${session}:${hash}`, null);
  } else {
    write(`${EDIT_PREFIX}${session}:${hash}`, { src, at: Date.now() });
    const ops = op && !prevOps.includes(op) ? [...prevOps, op] : prevOps;
    pending.push({ hash, src, ops });
  }
  write(PENDING_PREFIX + session, pending.length ? pending : null);
  for (const fn of listeners) fn(session);
}

const listeners = new Set<(session: string) => void>();
export function onPendingChange(fn: (session: string) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 草图类型标签：layout，或 idea/<第一行构图关键字> */
export function sketchKind(src: string): string {
  const lines = src.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const mode = /^sketch\s+(layout|idea)\b/.exec(lines[0] ?? '')?.[1] ?? '?';
  if (mode !== 'idea') return mode;
  const comp = (lines[1] ?? '').split(/\s+/)[0];
  return comp ? `idea/${comp}` : 'idea';
}

export interface SketchCarry {
  text: string;
  reports: { title: string; suggestion: string }[];
}

/**
 * 发消息前调用：把会话里待带回的草图追加到消息末尾并清空列表。没有待带回的返回原文、reports 为空。
 */
export function takeSketchEdits(session: string | null | undefined, text: string): SketchCarry {
  if (!session) return { text, reports: [] };
  const pending = loadPending(session);
  if (!pending.length) return { text, reports: [] };
  write(PENDING_PREFIX + session, null);
  for (const fn of listeners) fn(session);
  const blocks = pending.map((p) => '```sketch\n' + p.src.replace(/\n+$/, '') + '\n```').join('\n\n');
  const head = text.trim() ? `${text.replace(/\s+$/, '')}\n\n` : '';
  return {
    text: `${head}我在画布上改了草图：\n\n${blocks}`,
    reports: pending.map((p) => ({
      title: `用户调整草图：${sketchKind(p.src)}：${p.ops.join('+') || 'edit'}`,
      suggestion: '用户在画布上手动拖动或改字，说明自动排版或措辞没达到预期；对比改后源码里的 move 行和文字，看引擎排版或 skill 写法哪里可以改进。',
    })),
  };
}

/** 发消息时用：带上待带回的草图，并为每块上报一条 evolve 问题（失败不影响发送） */
export function carrySketchEdits(session: string | null | undefined, text: string): string {
  const r = takeSketchEdits(session, text);
  for (const rep of r.reports) {
    api
      .evolveReport({ point: 'exec_issue', fields: { target: 'skill:cosyee:sketch', what: rep.title, evidence: rep.suggestion || rep.title }, sessionId: session ?? undefined, source: 'report' })
      .catch(() => {});
  }
  return r.text;
}

/** 流式输出时末尾还没闭合的 ```sketch 块先不画，换成占位文字 */
export function hideOpenSketch(text: string): string {
  if (!text.includes('```sketch') && !text.includes('~~~sketch')) return text;
  const lines = text.split('\n');
  let open: { at: number; fence: string; sketch: boolean } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const m = /^ {0,3}(`{3,}|~{3,})\s*([\w-]*)/.exec(lines[i]!);
    if (!m) continue;
    if (!open) open = { at: i, fence: m[1]!, sketch: m[2] === 'sketch' };
    else if (m[1]![0] === open.fence[0] && m[1]!.length >= open.fence.length && !m[2]) open = null;
  }
  if (!open || !open.sketch) return text;
  return [...lines.slice(0, open.at), '*（草图绘制中…）*'].join('\n');
}
