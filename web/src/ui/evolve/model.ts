// 自我优化面板的纯逻辑：文案、响应校验、行级 diff、「优化 / 解决 bug」预填命令。不依赖 React，方便单测。
import { evolveTargetLabel } from '@cosyee/shared';
import type {
  ChangeRate,
  ChangeVerdict,
  EvolveChange,
  EvolveIssue,
  EvolveMemoryEntry,
  EvolveMemoryView,
  EvolveMetrics,
  EvolveSummary,
  EvolveTarget,
  IssueKind,
  IssueLayer,
  MonitorStats,
} from '@cosyee/shared';

export const KIND_LABEL: Record<IssueKind, string> = {
  slow_call: '调用过慢',
  stuck: '卡住',
  repeat_cmd: '重复命令',
  retry_loop: '反复重试',
  redelegated: '重复委派',
  orphan: '孤儿进程',
  long_context: '上下文超长',
  long_job: '运行过久',
  invalid_override: '无效覆盖',
  verify_mismatch: '核验不一致',
  doc_mismatch: '文档不符',
  over_restrictive: '限制过严',
  timeout: '调用超时',
  out_of_scope: '越界改动',
  job_error: '任务出错',
  kb_miss: '知识库未命中',
  other: '其他',
};

export const LAYER_ORDER: IssueLayer[] = ['text', 'schema', 'config', 'script', 'code'];
export const LAYER_LABEL: Record<IssueLayer, string> = {
  text: '文本',
  schema: '参数定义',
  config: '配置',
  script: '脚本',
  code: '源码',
};

/** 一级 tab：Skill / Prompt / 自成长 / 记忆 / 运行 / 问题（问题是全部对象的汇总，放最后） */
export const STATUS_TAB = ['skills', 'prompt', 'growth', 'memory', 'run', 'issues'] as const;
export type EvolveTab = (typeof STATUS_TAB)[number];
export const TAB_LABEL: Record<EvolveTab, string> = {
  skills: 'Skill',
  prompt: 'Prompt',
  growth: '自成长',
  memory: '记忆',
  run: '运行',
  issues: '问题',
};

/** 「Prompt」页的子页：主代理（主会话系统提示词里本应用注入的部分）/ 子代理 / 工具 */
export const PROMPT_TAB = ['main', 'sub', 'tool'] as const;
export type PromptTab = (typeof PROMPT_TAB)[number];
export const PROMPT_TAB_LABEL: Record<PromptTab, string> = {
  main: '主代理',
  sub: '子代理',
  tool: '工具',
};
/** 主代理分组的对象（委派指引、进度提醒、全局注入、委派配置），按展示顺序 */
export const PROMPT_MAIN_TARGETS = ['delegate:guidance', 'delegate:progress', 'global:injection', 'config:delegate'] as const;
/** 内置子代理与自有 MCP 工具（与 server/src/evolve/targets.ts 的 BUILTIN_AGENT_NAMES / OWN_TOOL_NAMES 一致；有问题的新对象另由 summary 补进列表） */
export const PROMPT_SUB_TARGETS = ['agent:research', 'agent:verify', 'agent:implement', 'agent:ui-review', 'agent:general-purpose', 'agent:Explore', 'agent:Plan'] as const;
export const PROMPT_TOOL_TARGETS = ['tool:delegate', 'tool:delegate_send', 'tool:delegate_result', 'tool:delegate_stop', 'tool:delegate_agents', 'tool:request_compaction'] as const;
export const PROMPT_TARGETS: Record<PromptTab, readonly string[]> = {
  main: PROMPT_MAIN_TARGETS,
  sub: PROMPT_SUB_TARGETS,
  tool: PROMPT_TOOL_TARGETS,
};
/** Prompt 页对象的一句话用途 */
export function promptTargetDesc(target: string): string {
  if (target === 'delegate:guidance') return '主会话的委派分工指引，连同前置给子代理的角色说明与末尾的系统说明';
  if (target === 'delegate:progress') return '子代理运行中发给主代理的进度提醒';
  if (target === 'global:injection') return '按 [主] / [子] 标记注入主会话与子代理的全局偏好、经验与环境';
  if (target === 'config:delegate') return '委派、监控与问题窗口的数值阈值（配置，不是提示词正文）';
  if (target.startsWith('agent:')) return `子代理「${target.slice('agent:'.length)}」的系统提示词正文`;
  if (target.startsWith('tool:')) return `自有 MCP 工具 ${target.slice('tool:'.length)} 的描述与参数说明覆盖（只改提示，不改结构）`;
  return '';
}
/** Prompt 页对象的短名（列表里不重复「子代理: / 工具:」前缀） */
export function promptTargetName(target: string): string {
  if (target.startsWith('agent:')) return target.slice('agent:'.length);
  if (target.startsWith('tool:')) return target.slice('tool:'.length);
  return displayTarget(target);
}
/** 对象属于 Prompt 页哪一组；不属于 Prompt 页返回 null */
export function promptSection(target: string): PromptTab | null {
  if ((PROMPT_MAIN_TARGETS as readonly string[]).includes(target)) return 'main';
  if (target.startsWith('agent:')) return 'sub';
  if (target.startsWith('tool:')) return 'tool';
  return null;
}
/** 对象的问题归到哪个一级页：skill → Skill，提示词类 → Prompt，其余（项目知识、记忆收件箱）→ 问题 */
export function tabForTarget(target: string | null | undefined): EvolveTab {
  if (!target) return 'skills';
  if (target.startsWith('skill:') || target.startsWith('cosyee:') || !target.includes(':')) return 'skills';
  if (promptSection(target)) return 'prompt';
  return 'issues';
}

/** 「问题」页顶部的状态筛选 */
export const ISSUE_STATUS = ['open', 'verifying', 'resolved', 'watching', 'ignored', 'archived'] as const;
export type IssueListStatus = (typeof ISSUE_STATUS)[number];
export const ISSUE_STATUS_LABEL: Record<IssueListStatus, string> = {
  open: '待处理',
  verifying: '验证中',
  resolved: '已解决',
  watching: '观察中',
  ignored: '已忽略',
  archived: '已归档',
};

/** 「运行」页顶部的子页 */
export const RUN_TAB = ['metrics', 'monitor', 'network'] as const;
export type RunTab = (typeof RUN_TAB)[number];
export const RUN_TAB_LABEL: Record<RunTab, string> = {
  metrics: '指标',
  monitor: '监控',
  network: '网络',
};

/** 展示名：优先用服务端给的 label */
/** 对象展示名：共享函数没覆盖的自装 skill（skill:user:<名>）显示为「自装技能: <名>」 */
export function displayTarget(target: string): string {
  if (target.startsWith('skill:user:')) return `自装技能: ${target.slice('skill:user:'.length)}`;
  return evolveTargetLabel(target);
}

export function targetLabel(summary: EvolveSummary | null, target: string): string {
  return summary?.targets.find((t) => t.target === target)?.label ?? displayTarget(target);
}

export function isSummary(v: unknown): v is EvolveSummary {
  const s = v as EvolveSummary | null;
  return (
    !!s &&
    typeof s === 'object' &&
    typeof s.enabled === 'boolean' &&
    Array.isArray(s.targets) &&
    Array.isArray(s.due) &&
    typeof s.threshold === 'number'
  );
}

export function isIssueList(v: unknown): v is { issues: EvolveIssue[]; summary: EvolveSummary } {
  const r = v as { issues?: unknown; summary?: unknown } | null;
  return !!r && Array.isArray(r.issues) && isSummary(r.summary);
}

export function isStats(v: unknown): v is MonitorStats {
  const s = v as MonitorStats | null;
  return !!s && typeof s === 'object' && Array.isArray(s.byTool) && Array.isArray(s.byBackend)
    && Array.isArray(s.slow) && Array.isArray(s.errors) && Array.isArray(s.orphans);
}

export function isMemoryView(v: unknown): v is EvolveMemoryView {
  const m = v as EvolveMemoryView | null;
  return (
    !!m &&
    typeof m === 'object' &&
    Array.isArray(m.workspaces) &&
    !!m.thresholds &&
    typeof m.thresholds.count === 'number' &&
    typeof m.thresholds.days === 'number'
  );
}

export function isMetrics(v: unknown): v is EvolveMetrics {
  const m = v as EvolveMetrics | null;
  return !!m && typeof m === 'object' && typeof m.at === 'number' && Array.isArray(m.hello) && Array.isArray(m.agents);
}

/** 0~1 的比例显示成百分比；null 显示 - */
export function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '-';
  const p = v * 100;
  return `${p >= 10 || p === 0 ? p.toFixed(0) : p.toFixed(1)}%`;
}

/** 均值显示：null 显示 -，保留一位小数 */
export function fmtAvg(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '-';
  return Number.isInteger(v) ? String(v) : v.toFixed(digits);
}

export const MEMORY_TYPE_ORDER = ['user', 'feedback', 'project', 'reference', 'other'] as const;
export type MemoryGroupKey = (typeof MEMORY_TYPE_ORDER)[number];
export const MEMORY_TYPE_LABEL: Record<MemoryGroupKey, string> = {
  user: '用户',
  feedback: '反馈',
  project: '项目',
  reference: '参考',
  other: '其他',
};

export function memoryGroupKey(type: string): MemoryGroupKey {
  const t = type.trim().toLowerCase();
  if (t === 'user' || t === 'feedback' || t === 'project' || t === 'reference') return t;
  return 'other';
}

export function groupMemoryEntries(entries: EvolveMemoryEntry[]): { key: MemoryGroupKey; label: string; entries: EvolveMemoryEntry[] }[] {
  const buckets = new Map<MemoryGroupKey, EvolveMemoryEntry[]>();
  for (const k of MEMORY_TYPE_ORDER) buckets.set(k, []);
  for (const e of entries) buckets.get(memoryGroupKey(e.type))!.push(e);
  const out: { key: MemoryGroupKey; label: string; entries: EvolveMemoryEntry[] }[] = [];
  for (const k of MEMORY_TYPE_ORDER) {
    const list = buckets.get(k)!;
    if (list.length > 0) {
      list.sort((a, b) => b.mtime - a.mtime);
      out.push({ key: k, label: MEMORY_TYPE_LABEL[k], entries: list });
    }
  }
  return out;
}

/** 更新时间倒序 */
export const byLastAt = (a: EvolveIssue, b: EvolveIssue) => b.lastAt - a.lastAt;

/** 变更涉及哪些对象：按 issueIds 反查问题的 target；查不到时为空 */
export function changeTargets(change: EvolveChange, issues: EvolveIssue[]): EvolveTarget[] {
  const out = new Set<EvolveTarget>();
  for (const id of change.issueIds) {
    const it = issues.find((i) => i.id === id);
    if (it) out.add(it.target);
  }
  return [...out];
}

export type DiffOp = { t: 'same' | 'add' | 'del'; text: string };

/** 行级 diff（LCS）；超大文本退化成整段替换，避免卡住界面 */
export function diffLines(before: string, after: string): DiffOp[] {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ma = a.slice(head, a.length - tail);
  const mb = b.slice(head, b.length - tail);
  const ops: DiffOp[] = a.slice(0, head).map((text) => ({ t: 'same', text }));
  if (ma.length * mb.length > 250_000) {
    for (const text of ma) ops.push({ t: 'del', text });
    for (const text of mb) ops.push({ t: 'add', text });
  } else {
    const w = mb.length + 1;
    const dp = new Uint32Array((ma.length + 1) * w);
    for (let i = ma.length - 1; i >= 0; i--) {
      for (let j = mb.length - 1; j >= 0; j--) {
        dp[i * w + j] = ma[i] === mb[j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < ma.length && j < mb.length) {
      if (ma[i] === mb[j]) { ops.push({ t: 'same', text: ma[i]! }); i++; j++; }
      else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) ops.push({ t: 'del', text: ma[i++]! });
      else ops.push({ t: 'add', text: mb[j++]! });
    }
    while (i < ma.length) ops.push({ t: 'del', text: ma[i++]! });
    while (j < mb.length) ops.push({ t: 'add', text: mb[j++]! });
  }
  for (const text of a.slice(a.length - tail)) ops.push({ t: 'same', text });
  return ops;
}

/** 只保留改动行及其上下各 ctx 行；省略的部分用 gap 表示行数 */
export function collapseDiff(ops: DiffOp[], ctx = 2): (DiffOp | { t: 'gap'; n: number })[] {
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((o, i) => {
    if (o.t === 'same') return;
    for (let k = Math.max(0, i - ctx); k <= Math.min(ops.length - 1, i + ctx); k++) keep[k] = true;
  });
  const out: (DiffOp | { t: 'gap'; n: number })[] = [];
  let skipped = 0;
  ops.forEach((o, i) => {
    if (keep[i]) {
      if (skipped) out.push({ t: 'gap', n: skipped });
      skipped = 0;
      out.push(o);
    } else skipped++;
  });
  if (skipped) out.push({ t: 'gap', n: skipped });
  return out;
}

export type DiffRow = DiffOp | { t: 'gap'; n: number };

/**
 * 解析统一 diff 字符串：按 `+` / `-` / 空格前缀分行；`---`、`+++` 行跳过；`@@` 行变成 gap（n = 0，只画省略号）。
 * 连续的 `@@` 只留一个；开头的 `@@` 不画。
 */
export function parseUnifiedDiff(diff: string): DiffRow[] {
  const out: DiffRow[] = [];
  let pendingGap = false;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('@@')) {
      pendingGap = out.length > 0;
      continue;
    }
    const c = line[0];
    if (c !== '+' && c !== '-' && c !== ' ') continue;
    if (pendingGap) {
      out.push({ t: 'gap', n: 0 });
      pendingGap = false;
    }
    out.push({ t: c === '+' ? 'add' : c === '-' ? 'del' : 'same', text: line.slice(1) });
  }
  return out;
}

export interface WordSeg {
  text: string;
  /** 这一段是改动的部分 */
  changed: boolean;
}

/** 分词：连续空白 / 单个 CJK 字 / 连续单词字符 / 单个其他符号 */
export function wordTokens(s: string): string[] {
  return s.match(/\s+|\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|\w+|[^\s\w]/gu) ?? [];
}

const WORD_LIMIT = 400;

function mergeSegs(tokens: string[], changedAt: boolean[]): WordSeg[] {
  const out: WordSeg[] = [];
  tokens.forEach((text, i) => {
    const changed = changedAt[i]!;
    const last = out[out.length - 1];
    if (last && last.changed === changed) last.text += text;
    else out.push({ text, changed });
  });
  return out;
}

/**
 * 词级 diff：对一对「删除行 / 新增行」按 token 做 LCS，返回两侧各自的片段（changed = 该侧独有的 token）。
 * 任一侧超过 400 个 token 时退化为整行改动。
 */
export function wordDiff(a: string, b: string): { a: WordSeg[]; b: WordSeg[] } {
  const ta = wordTokens(a);
  const tb = wordTokens(b);
  if (ta.length > WORD_LIMIT || tb.length > WORD_LIMIT) {
    return { a: a ? [{ text: a, changed: true }] : [], b: b ? [{ text: b, changed: true }] : [] };
  }
  const w = tb.length + 1;
  const dp = new Uint16Array((ta.length + 1) * w);
  for (let i = ta.length - 1; i >= 0; i--) {
    for (let j = tb.length - 1; j >= 0; j--) {
      dp[i * w + j] = ta[i] === tb[j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
    }
  }
  const ca = new Array<boolean>(ta.length).fill(true);
  const cb = new Array<boolean>(tb.length).fill(true);
  let i = 0;
  let j = 0;
  while (i < ta.length && j < tb.length) {
    if (ta[i] === tb[j]) { ca[i] = false; cb[j] = false; i++; j++; }
    else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) i++;
    else j++;
  }
  return { a: mergeSegs(ta, ca), b: mergeSegs(tb, cb) };
}

export function diffStat(ops: DiffOp[]): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const o of ops) {
    if (o.t === 'add') add++;
    else if (o.t === 'del') del++;
  }
  return { add, del };
}

/** 一个源码层问题的任务描述（「解决 bug」预填时逐条拼进去）；带上编号，修复后 evolve 用它标记已解决 */
export function taskText(issue: EvolveIssue, label: string): string {
  const lines = [
    `需要修改源码的问题：${issue.title}`,
    `编号：${issue.id}`,
    `对象：${label}（${issue.target}）`,
    `类型：${KIND_LABEL[issue.kind]}，已出现 ${issue.count} 次${issue.severe ? '，属于严重问题' : ''}`,
  ];
  if (issue.suggestion) lines.push(`建议：${issue.suggestion}`);
  const ev = issue.evidence.slice(0, 3);
  if (ev.length) {
    lines.push('证据：');
    for (const e of ev) {
      const calls = (e.calls ?? []).slice(0, 3).map((c) => `${c.tool} ${c.summary}`.trim()).join('；');
      lines.push(`- 会话 ${e.sessionId}${e.jobId ? ` / 任务 ${e.jobId}` : ''}${calls ? `：${calls}` : ''}${e.note ? `（${e.note}）` : ''}`);
    }
  }
  return lines.join('\n');
}

/** 「优化」预填的命令：不带对象 = 整理全部（内置能力、全局注入、项目知识、记忆收件箱、去重、出厂合并） */
export const EVOLVE_COMMAND = '/cosyee:evolve';

/** 「解决 bug」要处理的问题：所有未处理且层级为源码的，严重的在前，其余按更新时间倒序 */
export function bugIssues(open: EvolveIssue[]): EvolveIssue[] {
  return open
    .filter((i) => i.status === 'open' && i.layer === 'code')
    .sort((a, b) => Number(b.severe) - Number(a.severe) || byLastAt(a, b));
}

/** 「解决 bug」预填的文字：第一行命令，之后每个问题一段，段间空一行 */
export function bugCommand(issues: EvolveIssue[], label: (target: string) => string): string {
  return [`${EVOLVE_COMMAND} bug`, ...issues.map((i) => taskText(i, label(i.target)))].join('\n\n');
}

export const VERDICT_LABEL: Record<ChangeVerdict, string> = {
  pending: '验证中',
  effective: '有效',
  regressed: '复发',
  insufficient: '样本不足',
};

export const VERDICT_TITLE: Record<ChangeVerdict, string> = {
  pending: '验证期内，期满后给出结论',
  effective: '验证期内没有复发，且相关对象有足够的使用量',
  regressed: '验证期内关联问题又出现了',
  insufficient: '验证期内没有复发，但相关对象用得太少，无法确认',
};

/** 改动前后的出现率：有活动量时为「每 10 次活动出现几次」，否则只给次数 */
export function fmtChangeRate(r: ChangeRate): string {
  if (r.activity === null) return `出现 ${r.hits} 次`;
  if (r.activity === 0) return r.hits ? `出现 ${r.hits} 次（无活动）` : '无活动';
  const per10 = (r.hits / r.activity) * 10;
  return `每 10 次 ${per10 >= 10 ? Math.round(per10) : Number(per10.toFixed(1))} 次（${r.hits}/${r.activity}）`;
}

/** 修复提交的短哈希（7 位） */
export const shortHash = (h: string) => h.trim().slice(0, 7);

export function fmtMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '-';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  return `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`;
}

export function fmtRate(errors: number, count: number): string {
  if (!count) return '-';
  const p = (errors / count) * 100;
  return `${p >= 10 || p === 0 ? p.toFixed(0) : p.toFixed(1)}%`;
}
