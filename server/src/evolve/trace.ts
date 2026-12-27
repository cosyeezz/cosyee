// 问题溯源：按问题的定位点拉出原始记录前后片段（cosyee-evolve trace <问题id>）。
// 只读自有记录（monitor、delegates）、主会话 Claude 原始记录，以及 ~/.cosyee/trace/<skill>/<日期>.jsonl（CLI 执行日志，第 10 部分写入）；
// 不解析 codex / acp 的原生会话格式。旧记录没有定位点时，只列出证据里的会话与时间供人工查。
import fs from 'node:fs';
import path from 'node:path';
import type { EvolveIssue, ToolCallRecord } from '@cosyee/shared';
import { claudeToolCommand, delegateJobsOf } from './anchor.js';
import { isSafeId } from '../engine/shared/pathIds.js';

/** 定位点前后各取几条 */
export const TRACE_CONTEXT = 5;
const RESULT_MAX = 500;
const CMD_MAX = 400;
/** CLI 执行日志按时间窗口取：定位点（或证据时间）前后各这么久 */
const CLI_LOG_WINDOW_MS = 60_000;

export interface TraceDeps {
  /** <dataHome>/monitor */
  monitorDir: string;
  /** <dataHome>/delegates */
  delegatesDir: string;
  /** ~/.cosyee/trace；缺省不读 CLI 执行日志 */
  traceDir?: string;
  /** 取主会话 Claude 原始记录里的完整命令（测试可注入） */
  fullCommand?: (sessionId: string, toolUseId: string) => string | null;
}

export interface TraceLine {
  /** 时间戳 ms；未知为 0 */
  at: number;
  /** 是否就是定位点所在的调用 */
  anchor?: boolean;
  text: string;
}

export interface TraceSection {
  title: string;
  lines: TraceLine[];
  /** 定位点调用的完整命令（取得到时） */
  fullCommand?: string;
}

export interface IssueTrace {
  id: string;
  point: string;
  /** 有定位点 */
  anchored: boolean;
  sections: TraceSection[];
  /** 无定位点时：证据里的会话与时间，供人工查 */
  evidence?: Array<{ sessionId: string; jobId?: string; at: number }>;
  notes: string[];
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function fmtTime(at: number): string {
  if (!at) return '--:--:--';
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function readLines(file: string): unknown[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: unknown[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* 半行 */
    }
  }
  return out;
}

// ───────────── monitor ─────────────

function monitorSection(sessionId: string, toolUseId: string, deps: TraceDeps, notes: string[]): TraceSection | null {
  if (!isSafeId(sessionId)) return null;
  const calls = (readLines(path.join(deps.monitorDir, `${sessionId}.jsonl`)) as Array<Partial<Omit<ToolCallRecord, 'kind'>> & { kind?: string }>)
    .filter((r) => r && r.kind !== 'job' && typeof r.id === 'string' && typeof r.tool === 'string' && typeof r.startedAt === 'number')
    .sort((a, b) => a.startedAt! - b.startedAt!);
  const idx = calls.findIndex((c) => c.id === toolUseId);
  if (idx < 0) {
    notes.push(`monitor 记录里没有调用 ${toolUseId}（会话 ${sessionId}；调用可能尚未结束或记录已过期）`);
    return null;
  }
  const from = Math.max(0, idx - TRACE_CONTEXT);
  const slice = calls.slice(from, idx + TRACE_CONTEXT + 1);
  const lines: TraceLine[] = slice.map((c) => ({
    at: c.startedAt!,
    ...(c.id === toolUseId ? { anchor: true } : {}),
    text: `${c.tool} [${c.status ?? '?'}${typeof c.durationMs === 'number' ? ` ${c.durationMs}ms` : ''}] ${clip(c.summary ?? '', CMD_MAX)}${c.error ? ` 错误: ${clip(c.error, 200)}` : ''}`,
  }));
  const sec: TraceSection = { title: `主会话 ${sessionId} 的 monitor 记录（定位点 ${toolUseId}）`, lines };
  if (calls[idx]!.scope === 'main' || !calls[idx]!.scope) {
    const full = (deps.fullCommand ?? claudeToolCommand)(sessionId, toolUseId);
    if (full) sec.fullCommand = full;
  }
  return sec;
}

// ───────────── 委派记录 ─────────────

interface DelegateStep {
  id: string;
  at: number;
  name: string;
  command: string;
  result?: string;
  isError?: boolean;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function inputText(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const parts: string[] = [];
  for (const v of Object.values(input as Record<string, unknown>)) if (typeof v === 'string') parts.push(v);
  return parts.join(' ');
}

function delegateSteps(file: string): DelegateStep[] {
  const steps: DelegateStep[] = [];
  const byId = new Map<string, DelegateStep>();
  for (const o of readLines(file) as Array<{ timestamp?: string; type?: string; message?: { content?: unknown } }>) {
    const content = o?.message?.content;
    if (!Array.isArray(content)) continue;
    const at = o.timestamp ? Date.parse(o.timestamp) : NaN;
    for (const c of content as Array<{ type?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean }>) {
      if (!c) continue;
      if (o.type === 'assistant' && c.type === 'tool_use' && typeof c.id === 'string') {
        const s: DelegateStep = { id: c.id, at: Number.isFinite(at) ? at : 0, name: typeof c.name === 'string' ? c.name : '', command: inputText(c.input) };
        steps.push(s);
        byId.set(c.id, s);
      } else if (o.type === 'user' && c.type === 'tool_result' && typeof c.tool_use_id === 'string') {
        const s = byId.get(c.tool_use_id);
        if (s) {
          s.result = resultText(c.content);
          if (c.is_error) s.isError = true;
        }
      }
    }
  }
  return steps;
}

function delegateSection(sessionId: string, taskId: string | undefined, toolUseId: string, deps: TraceDeps, notes: string[]): TraceSection | null {
  if (!isSafeId(sessionId)) return null;
  const job = taskId ? delegateJobsOf(deps.delegatesDir, sessionId).find((j) => j.conversationId === taskId) : undefined;
  let files: string[] = [];
  if (job && isSafeId(job.toolUseId)) files = [path.join(deps.delegatesDir, sessionId, `${job.toolUseId}.jsonl`)];
  else {
    // 没有任务 id（acp 兜底绑定）或任务映射丢失：在该会话的委派记录里找含定位点 id 的文件
    try {
      files = fs
        .readdirSync(path.join(deps.delegatesDir, sessionId))
        .filter((n) => n.endsWith('.jsonl'))
        .map((n) => path.join(deps.delegatesDir, sessionId, n));
    } catch {
      files = [];
    }
  }
  for (const file of files) {
    const steps = delegateSteps(file);
    const idx = steps.findIndex((s) => s.id === toolUseId);
    if (idx < 0) continue;
    const slice = steps.slice(Math.max(0, idx - TRACE_CONTEXT), idx + TRACE_CONTEXT + 1);
    const lines: TraceLine[] = slice.map((s) => ({
      at: s.at,
      ...(s.id === toolUseId ? { anchor: true } : {}),
      text: `${s.name || '工具'} ${clip(s.command, CMD_MAX)}${s.result !== undefined ? `\n      → ${s.isError ? '[错误] ' : ''}${clip(s.result, RESULT_MAX) || '（空）'}` : '\n      → （无结果记录）'}`,
    }));
    const sec: TraceSection = { title: `委派任务 ${taskId ?? path.basename(file, '.jsonl')} 的记录（定位点 ${toolUseId}）`, lines };
    const anchorStep = steps[idx]!;
    if (anchorStep.command) sec.fullCommand = anchorStep.command;
    return sec;
  }
  notes.push(`委派记录里没有找到调用 ${toolUseId}（会话 ${sessionId}${taskId ? `，任务 ${taskId}` : ''}；记录可能已过期或超过单文件上限）`);
  return null;
}

// ───────────── CLI 执行日志（第 10 部分写入；字段：at、sessionId、taskId、cmd） ─────────────

function cliLogSection(deps: TraceDeps, ids: { sessionId?: string; taskId?: string }, centerAt: number): TraceSection | null {
  if (!deps.traceDir || !centerAt || (!ids.sessionId && !ids.taskId)) return null;
  const lines: TraceLine[] = [];
  let skills: string[];
  try {
    skills = fs.readdirSync(deps.traceDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return null;
  }
  const days = new Set<string>();
  for (const t of [centerAt - CLI_LOG_WINDOW_MS, centerAt, centerAt + CLI_LOG_WINDOW_MS]) {
    const d = new Date(t);
    const p = (n: number) => String(n).padStart(2, '0');
    days.add(`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`);
  }
  for (const skill of skills) {
    for (const day of days) {
      for (const r of readLines(path.join(deps.traceDir, skill, `${day}.jsonl`)) as Array<{ at?: number; sessionId?: string; taskId?: string; cmd?: unknown }>) {
        if (!r || typeof r.at !== 'number' || Math.abs(r.at - centerAt) > CLI_LOG_WINDOW_MS) continue;
        const same = (ids.taskId && r.taskId === ids.taskId) || (!ids.taskId && ids.sessionId && r.sessionId === ids.sessionId);
        if (!same) continue;
        lines.push({ at: r.at, text: `[${skill}] ${clip(typeof r.cmd === 'string' ? r.cmd : JSON.stringify(r.cmd ?? ''), CMD_MAX)}` });
      }
    }
  }
  if (!lines.length) return null;
  lines.sort((a, b) => a.at - b.at);
  return { title: 'CLI 执行日志（定位点前后 1 分钟）', lines };
}

// ───────────── 入口 ─────────────

export function traceIssue(issue: EvolveIssue, deps: TraceDeps): IssueTrace {
  const notes: string[] = [];
  const sections: TraceSection[] = [];
  const a = issue.anchor;
  const base = { id: issue.id, point: issue.point };
  if (!a || !a.toolUseId || !a.sessionId) {
    const seen = new Set<string>();
    const evidence: NonNullable<IssueTrace['evidence']> = [];
    for (const e of issue.evidence) {
      const key = `${e.sessionId}|${e.jobId ?? ''}|${e.at}`;
      if (seen.has(key)) continue;
      seen.add(key);
      evidence.push({ sessionId: e.sessionId, ...(e.jobId ? { jobId: e.jobId } : {}), at: e.at });
    }
    const idOnly = a?.sessionId || a?.taskId;
    if (idOnly) notes.push(`只记录了会话 / 任务 id（会话 ${a?.sessionId ?? '-'}，任务 ${a?.taskId ?? '-'}），没有定位到具体调用`);
    const cli = cliLogSection(deps, { ...(a?.sessionId ? { sessionId: a.sessionId } : {}), ...(a?.taskId ? { taskId: a.taskId } : {}) }, issue.lastAt ?? 0);
    if (cli) sections.push(cli);
    return { ...base, anchored: false, sections, evidence, notes };
  }
  const sec =
    a.source === 'delegate'
      ? delegateSection(a.sessionId, a.taskId, a.toolUseId, deps, notes)
      : monitorSection(a.sessionId, a.toolUseId, deps, notes);
  if (sec) sections.push(sec);
  const centerAt = sec?.lines.find((l) => l.anchor)?.at ?? issue.lastAt ?? 0;
  const cli = cliLogSection(deps, { sessionId: a.sessionId, ...(a.taskId ? { taskId: a.taskId } : {}) }, centerAt);
  if (cli) sections.push(cli);
  return { ...base, anchored: true, sections, notes };
}

/** 渲染成 CLI 输出的纯文本 */
export function renderTrace(t: IssueTrace): string {
  const out: string[] = [`问题 ${t.id}（上报点 ${t.point}）：${t.anchored ? '有定位点' : '无定位点'}`];
  for (const s of t.sections) {
    out.push('', `## ${s.title}`);
    for (const l of s.lines) out.push(`${l.anchor ? '>>' : '  '} ${fmtTime(l.at)} ${l.text}`);
    if (s.fullCommand) out.push('', '定位点完整命令：', s.fullCommand);
  }
  if (t.evidence?.length) {
    out.push('', '证据里的会话与时间（请人工到对应记录里查）：');
    for (const e of t.evidence) out.push(`  - 会话 ${e.sessionId || '（空）'}${e.jobId ? `，任务 ${e.jobId}` : ''}，${new Date(e.at).toLocaleString('zh-CN', { hour12: false })}`);
  }
  for (const n of t.notes) out.push('', `注：${n}`);
  return out.join('\n');
}
