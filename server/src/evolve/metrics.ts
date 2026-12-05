// 面板「指标」页的计算：hello 知识库的使用率 / 叶子准确率 / 首次修改前检索数，以及各子代理的任务指标。
// computeMetrics 是纯函数（输入都由 EvolveService 准备好），staleLeafCount 读 git 历史。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentMetrics,
  AgentMetricWindow,
  EvolveIssue,
  EvolveMetrics,
  HelloEvent,
  HelloMetricWindow,
  HelloWsMetrics,
  JobRecord,
  ToolCallRecord,
} from '@cosyee/shared';
import { isWriteTool, jobEndAt } from './monitor.js';

const DAY = 86_400_000;
export const METRIC_WINDOWS = [7, 30] as const;
/** read 事件之后多久内的 Read/Edit 算「按叶子去找文件」 */
export const LEAF_FOLLOW_MS = 30 * 60_000;

const SEARCH_TOOLS = new Set(['grep', 'glob', 'read']);
const FILE_TOOLS = new Set(['read', 'edit', 'write', 'multiedit', 'notebookedit', 'read_file', 'edit_file', 'write_file']);

export interface MetricsWorkspace {
  wsKey: string;
  name: string;
  /** 工作区根目录（把 Read/Edit 的绝对路径换成相对路径用） */
  root: string;
  staleLeaves?: number;
}

export interface MetricsInput {
  now: number;
  /** 最近 30 天的调用与任务记录 */
  calls: ToolCallRecord[];
  jobs: JobRecord[];
  helloEvents: HelloEvent[];
  issues: EvolveIssue[];
  workspaces: MetricsWorkspace[];
  /** 会话所属工作区的 wsKey；为 null 表示拿不到会话 cwd，此时只按 hello 事件归属会话 */
  wsOfSession: ((sessionId: string) => string | null) | null;
}

const ratio = (a: number, b: number): number | null => (b > 0 ? a / b : null);
const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const toolKey = (t: string): string => t.trim().toLowerCase();
const isSearch = (c: ToolCallRecord): boolean => c.scope === 'main' && SEARCH_TOOLS.has(toolKey(c.tool));

/** Read/Edit 摘要里的文件路径（去掉读取范围后缀），换成相对工作区根的正斜杠路径 */
export function callFile(summary: string, root: string): string {
  const raw = summary.replace(/\s+\[[^\]]*\]$/, '').trim();
  const abs = path.isAbsolute(raw) ? raw : null;
  let rel = abs && root ? path.relative(root, abs) : raw;
  // 不在工作区根下（比如 worktree 里的会话）就保留绝对路径，由 pathCovers 按路径段后缀匹配
  if (abs && (!root || rel.startsWith('..') || path.isAbsolute(rel))) rel = abs;
  rel = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? rel.toLowerCase() : rel;
}

/** 叶子 paths 的一项是否覆盖该相对路径（目录前缀；带通配符的只取通配符前面的部分） */
export function pathCovers(pattern: string, rel: string): boolean {
  let p = pattern.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  const star = p.search(/[*?[{]/);
  if (star >= 0) p = p.slice(0, star);
  if (process.platform === 'win32') p = p.toLowerCase();
  if (!p) return false;
  const covers = (r: string): boolean =>
    r === p.replace(/\/$/, '') || r.startsWith(p.endsWith('/') ? p : `${p}/`) || (star >= 0 && r.startsWith(p));
  if (covers(rel)) return true;
  // 绝对路径：任一「/段」起点之后的部分被覆盖即可
  if (/^(?:[a-z]:)?\//i.test(rel)) {
    for (let i = rel.indexOf('/'); i >= 0; i = rel.indexOf('/', i + 1)) if (covers(rel.slice(i + 1))) return true;
  }
  return false;
}

interface SessionData {
  calls: ToolCallRecord[];
  events: HelloEvent[];
}

function helloWindow(
  ws: MetricsWorkspace,
  sessions: Map<string, SessionData>,
  events: HelloEvent[],
  since: number,
  issues: EvolveIssue[],
): HelloMetricWindow {
  const evts = events.filter((e) => e.at >= since);
  let total = 0;
  let helloFirst = 0;
  const withHello: number[] = [];
  const noHello: number[] = [];
  for (const s of sessions.values()) {
    const calls = s.calls.filter((c) => c.startedAt >= since);
    const ev = s.events.filter((e) => e.at >= since);
    const searches = calls.filter(isSearch);
    if (!searches.length && !ev.length) continue;
    total++;
    const firstHello = ev[0]?.at;
    if (firstHello !== undefined && (!searches.length || firstHello <= searches[0]!.startedAt)) helloFirst++;
    // 首次修改前的检索数：用过 hello 的从第一次 hello 起算，没用过的从会话第一次调用起算；之后没改文件的会话不计
    const start = firstHello ?? calls[0]?.startedAt;
    if (start === undefined) continue;
    const firstWrite = calls.find((c) => c.scope === 'main' && c.startedAt >= start && isWriteTool(c.tool));
    if (!firstWrite) continue;
    const n = searches.filter((c) => c.startedAt >= start && c.startedAt < firstWrite.startedAt).length;
    (firstHello !== undefined ? withHello : noHello).push(n);
  }

  // 叶子准确率：read 事件之后 30 分钟内（遇到同会话下一次 hello 事件就截止）的 Read/Edit 至少一个落在事件 paths 里
  let reads = 0;
  let readHits = 0;
  for (const e of evts) {
    if (e.cmd !== 'read' || !e.hit || !e.paths.length || !e.sessionId) continue;
    const s = sessions.get(e.sessionId);
    if (!s) continue;
    const next = s.events.find((x) => x.at > e.at)?.at ?? Infinity;
    const end = Math.min(e.at + LEAF_FOLLOW_MS, next);
    const files = s.calls
      .filter((c) => c.startedAt > e.at && c.startedAt < end && FILE_TOOLS.has(toolKey(c.tool)))
      .map((c) => callFile(c.summary, ws.root));
    if (!files.length) continue;
    reads++;
    if (files.some((f) => e.paths.some((p) => pathCovers(p, f)))) readHits++;
  }

  return {
    events: evts.length,
    missRate: ratio(pointHits(issues, `hello:${ws.wsKey}`, 'hello.miss', since), evts.length),
    sessions: total,
    helloFirstSessions: helloFirst,
    usageRate: ratio(helloFirst, total),
    reads,
    readHits,
    leafAccuracy: ratio(readHits, reads),
    searchesBeforeEditHello: mean(withHello),
    searchesBeforeEditNoHello: mean(noHello),
  };
}

/** 「对象 + 上报点」在 [since, ∞) 的命中次数；legacy 记录不进任何指标 */
export function pointHits(issues: EvolveIssue[], target: string, point: string, since: number): number {
  let n = 0;
  for (const i of issues) {
    if (i.point === 'legacy' || i.target !== target || i.point !== point) continue;
    n += (i.hits ?? [i.lastAt]).filter((t) => t >= since).length;
  }
  return n;
}

function agentWindow(agent: string, jobs: JobRecord[], callsByJob: Map<string, number>, issues: EvolveIssue[], since: number): AgentMetricWindow {
  const js = jobs.filter((j) => jobEndAt(j) >= since);
  const n = js.length;
  const peaks = js.map((j) => j.peakContextTokens).filter((x): x is number => typeof x === 'number' && x > 0);
  const target = `agent:${agent}`;
  return {
    jobs: n,
    successRate: ratio(js.filter((j) => j.state === 'done').length, n),
    avgRetries: mean(js.map((j) => j.retries ?? 0)),
    avgDurationMs: mean(js.map((j) => j.durationMs)),
    avgToolCalls: mean(js.map((j) => callsByJob.get(j.jobId) ?? 0)),
    medianPeakContextTokens: median(peaks),
    redelegatedRate: ratio(pointHits(issues, target, 'sys.redelegated', since), n),
    outOfScopeRate: ratio(pointHits(issues, target, 'sys.out_of_scope', since), n),
    jobErrorRate: ratio(pointHits(issues, target, 'sys.job_error', since), n),
  };
}

export function computeMetrics(input: MetricsInput): EvolveMetrics {
  const { now } = input;
  const sinceOf = (days: number): number => now - days * DAY;
  const calls = [...input.calls].sort((a, b) => a.startedAt - b.startedAt);
  const events = [...input.helloEvents].sort((a, b) => a.at - b.at);

  // 会话 → 工作区：优先会话 cwd，拿不到时用该会话 hello 事件里的 wsKey
  const evWs = new Map<string, string>();
  for (const e of events) if (e.sessionId && !evWs.has(e.sessionId)) evWs.set(e.sessionId, e.wsKey);
  const wsCache = new Map<string, string | null>();
  const wsOf = (sid: string): string | null => {
    if (!wsCache.has(sid)) wsCache.set(sid, input.wsOfSession?.(sid) ?? evWs.get(sid) ?? null);
    return wsCache.get(sid)!;
  };

  const perWs = new Map<string, Map<string, SessionData>>();
  const sessionOf = (ws: string, sid: string): SessionData => {
    let m = perWs.get(ws);
    if (!m) perWs.set(ws, (m = new Map()));
    let s = m.get(sid);
    if (!s) m.set(sid, (s = { calls: [], events: [] }));
    return s;
  };
  for (const c of calls) {
    const ws = wsOf(c.sessionId);
    // 拿不到会话 cwd 时只统计有 hello 事件的会话
    if (ws) sessionOf(ws, c.sessionId).calls.push(c);
  }
  for (const e of events) if (e.sessionId) sessionOf(e.wsKey, e.sessionId).events.push(e);

  const known = new Map(input.workspaces.map((w) => [w.wsKey, w]));
  const wsKeys = new Set([...input.workspaces.map((w) => w.wsKey), ...events.map((e) => e.wsKey)]);
  const hello: HelloWsMetrics[] = [];
  for (const wsKey of wsKeys) {
    const ws = known.get(wsKey) ?? { wsKey, name: wsKey, root: '' };
    const sessions = perWs.get(wsKey) ?? new Map<string, SessionData>();
    const wsEvents = events.filter((e) => e.wsKey === wsKey);
    const [d7, d30] = METRIC_WINDOWS.map((d) => helloWindow(ws, sessions, wsEvents, sinceOf(d), input.issues));
    // 没有任何活动的工作区不列出
    if (!d30!.sessions && !d30!.events) continue;
    hello.push({
      wsKey,
      name: ws.name,
      d7: d7!,
      d30: d30!,
      staleLeaves: ws.staleLeaves ?? 0,
      kbMiss: pointHits(input.issues, `hello:${wsKey}`, 'hello.miss', sinceOf(30)),
      helloOnlySample: !input.wsOfSession,
    });
  }
  hello.sort((a, b) => b.d30.sessions - a.d30.sessions || a.name.localeCompare(b.name));

  const callsByJob = new Map<string, number>();
  for (const c of calls) if (c.jobId) callsByJob.set(c.jobId, (callsByJob.get(c.jobId) ?? 0) + 1);
  const byAgent = new Map<string, JobRecord[]>();
  for (const j of input.jobs) {
    if (!j.agent) continue;
    const list = byAgent.get(j.agent) ?? [];
    list.push(j);
    byAgent.set(j.agent, list);
  }
  const agents: AgentMetrics[] = [...byAgent.entries()]
    .map(([agent, jobs]) => {
      const [d7, d30] = METRIC_WINDOWS.map((d) => agentWindow(agent, jobs, callsByJob, input.issues, sinceOf(d)));
      return { agent, d7: d7!, d30: d30! };
    })
    .filter((a) => a.d30.jobs > 0)
    .sort((a, b) => b.d30.jobs - a.d30.jobs || a.agent.localeCompare(b.agent));

  return { at: now, hello, agents };
}

/** docs/hello 下各叶子的 frontmatter paths（只读 `paths:` 列表） */
export function readLeafPaths(root: string): Map<string, string[]> {
  const base = path.join(root, 'docs', 'hello');
  const out = new Map<string, string[]>();
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.md')) {
        const paths = frontmatterPaths(fs.readFileSync(full, 'utf8'));
        if (paths.length) out.set(path.relative(root, full).replace(/\\/g, '/'), paths);
      }
    }
  };
  walk(base);
  return out;
}

export function frontmatterPaths(text: string): string[] {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return [];
  const lines = m[1]!.split(/\r?\n/);
  const at = lines.findIndex((l) => /^paths:\s*$/.test(l));
  if (at < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    const item = /^\s+-\s+(.+?)\s*$/.exec(l);
    if (!item) break;
    out.push(item[1]!.replace(/^['"]|['"]$/g, ''));
  }
  return out;
}

/**
 * 可能过期的叶子数：只看「文件级、且只属于一个叶子」的 paths，文件最近一次提交晚于叶子最近一次提交就算。
 * 一次 git log 拿到最近一年各文件的最后提交时间；不是 git 仓库时返回 0。
 */
export function staleLeafCount(root: string, leaves: Map<string, string[]> = readLeafPaths(root)): number {
  if (!leaves.size) return 0;
  const owners = new Map<string, string[]>();
  for (const [leaf, paths] of leaves) {
    for (const p of paths) {
      if (/[*?[{]/.test(p) || p.endsWith('/')) continue;
      const list = owners.get(p) ?? [];
      list.push(leaf);
      owners.set(p, list);
    }
  }
  const r = spawnSync('git', ['log', '--since=1.year', '--format=>%ct', '--name-only'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) return 0;
  const last = new Map<string, number>();
  let t = 0;
  for (const line of (r.stdout || '').split('\n')) {
    if (line.startsWith('>')) t = Number(line.slice(1)) * 1000;
    else if (line && !last.has(line)) last.set(line, t);
  }
  const stale = new Set<string>();
  for (const [file, ls] of owners) {
    if (ls.length !== 1) continue;
    const leaf = ls[0]!;
    const fileAt = last.get(file);
    const leafAt = last.get(leaf) ?? 0;
    if (fileAt !== undefined && fileAt > leafAt) stale.add(leaf);
  }
  return stale.size;
}
