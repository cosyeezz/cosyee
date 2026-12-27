// 定位点解析：上报入库时，按「会话 + 时间 + 命令原文」从自有记录里找出上报命令所在的工具调用。
//   - 主会话：monitor 内存里「进行中」的调用（tool_use_id = monitor 调用 id）
//   - 委派（带 COSYEE_TASK_ID）：<delegates>/<父会话>/<委派 toolUseId>.jsonl 末尾的 tool_use 行
//   - 委派（不带 taskId，acp 系）：遍历进行中的委派记录文件，命令原文唯一命中才绑定
// 任何一步失败都返回 undefined（= 无定位点），不阻断入库。
import fs from 'node:fs';
import path from 'node:path';
import type { IssueAnchor, ToolCallRecord } from '@cosyee/shared';
import { projectsDir } from '../paths.js';
import { isSafeId } from '../engine/shared/pathIds.js';

/** 上报命令执行的时间窗口：定位点必须出现在上报到达前这么久之内 */
export const ANCHOR_WINDOW_MS = 120_000;
/** 只读委派记录文件末尾这么多字节（够覆盖最近 2 分钟的行） */
const TAIL_BYTES = 512 * 1024;
const PROBE_MIN = 4;
const PROBE_MAX = 40;
/** 终态：这些状态的委派任务不再参与 acp 兜底匹配 */
const DONE_STATES = new Set(['done', 'error', 'stopped']);

export interface AnchorInput {
  point: string;
  fields: Record<string, string>;
  sessionId?: string;
  taskId?: string;
}

export interface AnchorDeps {
  /** monitor 内存里进行中的调用 */
  running: () => ToolCallRecord[];
  /** <dataHome>/delegates */
  delegatesDir: string;
  now: () => number;
  windowMs?: number;
  /** 命中零条 / 多条等未绑定的原因 */
  log?: (msg: string) => void;
  /** 取主会话 Claude 原始记录里某个 tool_use 的完整命令（测试可注入） */
  fullCommand?: (sessionId: string, toolUseId: string) => string | null;
}

function norm(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** 命令原文是否是对该上报点的一次上报：统一形态 `report --point <id>`；hello.miss 另认 `cosyee-hello miss` */
export function commandMatchesPoint(text: string, point: string): boolean {
  const t = norm(text);
  if (!t) return false;
  const esc = point.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\breport\\b[^|;&]*--point(?:\\s+|=)["']?${esc}(?![\\w.-])`).test(t)) return true;
  if (point === 'hello.miss' && /\bhello(?:\.mjs)?["']?\s+miss\b/.test(t)) return true;
  return false;
}

/** 上报字段值的指纹：取前 40 字，遇到引号 / 反斜杠 / $ / 反引号截断（它们在命令里会被转义），太短的不用 */
export function fieldProbes(fields: Record<string, string>): string[] {
  const out: string[] = [];
  for (const v of Object.values(fields)) {
    if (typeof v !== 'string') continue;
    const head = norm(v).split(/["'\\`$]/)[0]!.trim().slice(0, PROBE_MAX).trim();
    if (head.length >= PROBE_MIN) out.push(head);
  }
  return out;
}

function hasProbe(text: string, probes: string[]): boolean {
  if (!probes.length) return true;
  const t = norm(text);
  return probes.some((p) => t.includes(p));
}

// ───────────── 主会话 ─────────────

/** 主会话 Claude 原始记录里某个 tool_use 的完整命令；找不到返回 null */
export function claudeToolCommand(sessionId: string, toolUseId: string): string | null {
  const input = claudeToolInput(sessionId, toolUseId);
  return input ? stringValues(input).join('\n') : null;
}

export function claudeToolInput(sessionId: string, toolUseId: string): Record<string, unknown> | null {
  if (!isSafeId(sessionId) || !toolUseId) return null;
  let dirs: string[];
  try {
    dirs = fs.readdirSync(projectsDir());
  } catch {
    return null;
  }
  for (const d of dirs) {
    const file = path.join(projectsDir(), d, `${sessionId}.jsonl`);
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.includes(toolUseId)) continue;
      try {
        const o = JSON.parse(line) as { message?: { content?: unknown } };
        const content = o.message?.content;
        if (!Array.isArray(content)) continue;
        for (const c of content as Array<{ type?: string; id?: string; input?: unknown }>) {
          if (c && c.type === 'tool_use' && c.id === toolUseId && c.input && typeof c.input === 'object') {
            return c.input as Record<string, unknown>;
          }
        }
      } catch {
        /* 半行或非 JSON */
      }
    }
  }
  return null;
}

function stringValues(v: unknown, depth = 0): string[] {
  if (typeof v === 'string') return [v];
  if (depth > 3 || !v || typeof v !== 'object') return [];
  const out: string[] = [];
  for (const x of Object.values(v as Record<string, unknown>)) out.push(...stringValues(x, depth + 1));
  return out;
}

function fromMonitor(input: AnchorInput, deps: AnchorDeps, windowMs: number): IssueAnchor | undefined {
  const sid = input.sessionId;
  if (!sid) return undefined;
  const now = deps.now();
  const cands = deps
    .running()
    .filter((c) => c.scope === 'main' && c.sessionId === sid && now - c.startedAt <= windowMs && commandMatchesPoint(c.summary, input.point));
  if (!cands.length) return undefined;
  let pick = cands;
  if (pick.length > 1) {
    const probes = fieldProbes(input.fields);
    const narrowed = pick.filter((c) => hasProbe(c.summary, probes));
    if (narrowed.length) pick = narrowed;
  }
  if (pick.length > 1) {
    // summary 只有 300 字符：用 Claude 原始记录里的完整命令再核对一次
    const probes = fieldProbes(input.fields);
    const full = deps.fullCommand ?? claudeToolCommand;
    const narrowed = pick.filter((c) => {
      const cmd = full(sid, c.id);
      return cmd ? hasProbe(cmd, probes) : false;
    });
    if (narrowed.length) pick = narrowed;
  }
  if (pick.length !== 1) {
    deps.log?.(`定位点：主会话 ${sid} 有 ${pick.length} 条进行中调用同时命中 ${input.point}，不绑定`);
    return undefined;
  }
  return { sessionId: sid, toolUseId: pick[0]!.id, source: 'monitor' };
}

// ───────────── 委派 ─────────────

interface JobRef {
  conversationId: string;
  toolUseId: string;
  state?: string;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 某个父会话下的委派任务（jobs.json 优先，index.json 补充）；state 缺失表示未知 */
export function delegateJobsOf(delegatesDir: string, sessionId: string): JobRef[] {
  if (!isSafeId(sessionId)) return [];
  const byConv = new Map<string, JobRef>();
  for (const name of ['index.json', 'jobs.json']) {
    const raw = readJson(path.join(delegatesDir, sessionId, name)) as unknown;
    const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { jobs?: unknown }).jobs) ? (raw as { jobs: unknown[] }).jobs : [];
    for (const j of list as Array<Record<string, unknown>>) {
      if (!j || typeof j.conversationId !== 'string' || typeof j.toolUseId !== 'string') continue;
      byConv.set(j.conversationId, { conversationId: j.conversationId, toolUseId: j.toolUseId, ...(typeof j.state === 'string' ? { state: j.state } : {}) });
    }
  }
  return [...byConv.values()];
}

function listDirs(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && isSafeId(d.name)).map((d) => d.name);
  } catch {
    return [];
  }
}

function readTail(file: string): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    // 起点落在行中间时丢掉第一个残行
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

export interface DelegateToolUse {
  id: string;
  name: string;
  at: number;
  /** input 里所有字符串值，换行连接 */
  text: string;
  input: Record<string, unknown>;
}

/** 委派记录文件里的 tool_use 行（只看最近 TAIL_BYTES） */
export function readDelegateToolUses(file: string): DelegateToolUse[] {
  const out: DelegateToolUse[] = [];
  for (const line of readTail(file).split('\n')) {
    if (!line || !line.includes('"tool_use"')) continue;
    try {
      const o = JSON.parse(line) as { timestamp?: string; type?: string; message?: { content?: unknown } };
      if (o.type !== 'assistant' || !Array.isArray(o.message?.content)) continue;
      const at = o.timestamp ? Date.parse(o.timestamp) : NaN;
      for (const c of o.message!.content as Array<{ type?: string; id?: string; name?: string; input?: unknown }>) {
        if (!c || c.type !== 'tool_use' || typeof c.id !== 'string') continue;
        const input = c.input && typeof c.input === 'object' ? (c.input as Record<string, unknown>) : {};
        out.push({ id: c.id, name: typeof c.name === 'string' ? c.name : '', at: Number.isFinite(at) ? at : 0, text: stringValues(input).join('\n'), input });
      }
    } catch {
      /* 半行 */
    }
  }
  return out;
}

function matchesInFile(file: string, input: AnchorInput, now: number, windowMs: number): DelegateToolUse[] {
  const probes = fieldProbes(input.fields);
  return readDelegateToolUses(file).filter((u) => u.at > 0 && now - u.at <= windowMs && u.at <= now + 5_000 && commandMatchesPoint(u.text, input.point) && hasProbe(u.text, probes));
}

function fromTask(input: AnchorInput, deps: AnchorDeps, windowMs: number): IssueAnchor | undefined {
  const taskId = input.taskId!;
  const sessions = input.sessionId ? [input.sessionId] : listDirs(deps.delegatesDir);
  for (const sid of sessions) {
    const job = delegateJobsOf(deps.delegatesDir, sid).find((j) => j.conversationId === taskId);
    if (!job || !isSafeId(job.toolUseId)) continue;
    const hits = matchesInFile(path.join(deps.delegatesDir, sid, `${job.toolUseId}.jsonl`), input, deps.now(), windowMs);
    const last = hits[hits.length - 1];
    if (!last) {
      deps.log?.(`定位点：任务 ${taskId} 的记录里没有命中 ${input.point} 的调用，不绑定`);
      return undefined;
    }
    return { sessionId: sid, taskId, toolUseId: last.id, source: 'delegate' };
  }
  deps.log?.(`定位点：找不到任务 ${taskId} 对应的委派记录，不绑定`);
  return undefined;
}

/** acp 兜底：没有 taskId，遍历进行中委派任务的记录文件，恰好唯一命中才绑定 */
function fromRunningDelegates(input: AnchorInput, deps: AnchorDeps, windowMs: number): IssueAnchor | undefined {
  const now = deps.now();
  const sessions = input.sessionId ? [input.sessionId] : listDirs(deps.delegatesDir);
  const found: Array<{ sid: string; conv?: string; use: DelegateToolUse }> = [];
  for (const sid of sessions) {
    const jobs = delegateJobsOf(deps.delegatesDir, sid);
    let names: string[];
    try {
      names = fs.readdirSync(path.join(deps.delegatesDir, sid));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const toolUseId = name.slice(0, -'.jsonl'.length);
      const job = jobs.find((j) => j.toolUseId === toolUseId);
      // 状态已知且已结束的任务不会再发调用；状态未知时用「最近 N 秒有写入」判断
      if (job?.state && DONE_STATES.has(job.state)) continue;
      const file = path.join(deps.delegatesDir, sid, name);
      try {
        if (now - fs.statSync(file).mtimeMs > windowMs) continue;
      } catch {
        continue;
      }
      for (const use of matchesInFile(file, input, now, windowMs)) found.push({ sid, ...(job ? { conv: job.conversationId } : {}), use });
    }
  }
  if (found.length !== 1) {
    deps.log?.(`定位点：${input.point} 在进行中的委派记录里命中 ${found.length} 条，不绑定`);
    return undefined;
  }
  const f = found[0]!;
  return { sessionId: f.sid, ...(f.conv ? { taskId: f.conv } : {}), toolUseId: f.use.id, source: 'delegate' };
}

/** 解析上报的定位点；任何异常都当作无定位点 */
export function resolveAnchor(input: AnchorInput, deps: AnchorDeps): IssueAnchor | undefined {
  const windowMs = deps.windowMs ?? ANCHOR_WINDOW_MS;
  try {
    if (input.taskId) return fromTask(input, deps, windowMs);
    const main = fromMonitor(input, deps, windowMs);
    if (main) return main;
    return fromRunningDelegates(input, deps, windowMs);
  } catch (e) {
    deps.log?.(`定位点解析失败：${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

/** 系统信号自带 monitor 调用：直接据此生成定位点（sys.* 不走命令匹配） */
export function anchorFromMonitorCall(call: Pick<ToolCallRecord, 'id' | 'sessionId' | 'jobId' | 'conversationId'>): IssueAnchor {
  return {
    ...(call.sessionId ? { sessionId: call.sessionId } : {}),
    ...(call.conversationId ? { taskId: call.conversationId } : {}),
    toolUseId: call.id,
    source: 'monitor',
  };
}
