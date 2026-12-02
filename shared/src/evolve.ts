// 内置能力的运行监控 + 问题清单 + 人工发起的自我优化：服务端 ↔ 前端 / 包装脚本的接口类型。
//
// 接口（全部 JSON；/api/evolve/report、/api/evolve/list、/api/evolve/apply、/api/evolve/merge、/api/evolve/revert、/api/evolve/resolve 同时接受 agent token）：
//   GET  /api/evolve/settings                                       → { enabled: boolean }
//   POST /api/evolve/settings    { enabled: boolean }               → { ok: true; enabled: boolean }
//   GET  /api/evolve/issues?status=open|resolved|ignored|archived  → EvolveIssueList
//   POST /api/evolve/issues/:id  { status?, layer? }               → EvolveIssue
//   POST /api/evolve/report      EvolveReportInput                  → { ok: true; issue?: EvolveIssue; ignored?: true } | 400 { error }
//   GET  /api/evolve/list?target=                                   → EvolveListResult（cosyee-evolve list 用）
//   POST /api/evolve/apply       EvolveApplyInput                   → { ok: true; change: EvolveChange } | 400 { error; details? }
//   POST /api/evolve/revert      { changeId }                       → { ok: true } | 400 { error }
//   POST /api/evolve/resolve     { ids: string[]; commit: string }  → { ok: true; issues: EvolveIssue[] }（bug 模式：标记已修复并记录提交）
//   POST /api/evolve/merge       { file; content }                  → { ok: true }（合并出厂更新：写入合并结果并把底稿推进到新出厂版本）
//   POST /api/evolve/promote     { file }                           → { ok: true }（仅源码模式：用户副本回写为出厂版本）
//   GET  /api/evolve/changes                                        → { changes: EvolveChange[] }
//   GET  /api/monitor/stats?sinceMs=                                → MonitorStats
//   POST /api/monitor/kill       { pids: number[] }                 → { ok: true; killed: number[] }
// 推送：ServerMsg { t: 'evolve'; summary: EvolveSummary }

/** 可被优化的内置对象 */
export type EvolveTarget =
  | `skill:${string}`
  | `agent:${string}`
  | 'delegate:guidance'
  | 'delegate:progress'
  | `tool:${string}`
  | 'config:delegate'
  /** 全局注入（偏好 / 经验 / 环境），文件 hello/global.md */
  | 'global:injection'
  /** 某 workspace 的项目知识（docs/hello/**），后缀为 wsKey */
  | `hello:${string}`
  /** 某 workspace 的 memory 收件箱，后缀为 wsKey */
  | `memory:${string}`;

/** 对象的展示名（服务端汇总与前端兜底共用） */
export function evolveTargetLabel(t: string, wsName?: string): string {
  if (t.startsWith('skill:cosyee:')) return `技能: ${t.slice('skill:cosyee:'.length)}`;
  if (t.startsWith('agent:')) return `子代理: ${t.slice('agent:'.length)}`;
  if (t === 'delegate:guidance') return '委派指引';
  if (t === 'delegate:progress') return '进度提醒';
  if (t.startsWith('tool:')) return `工具: ${t.slice('tool:'.length)}`;
  if (t === 'config:delegate') return '委派配置';
  if (t === 'global:injection') return '全局注入';
  if (t.startsWith('hello:')) return `项目知识: ${wsName || t.slice('hello:'.length)}`;
  if (t.startsWith('memory:')) return `记忆收件箱: ${wsName || t.slice('memory:'.length)}`;
  return t;
}

export type IssueKind =
  | 'slow_call'
  | 'stuck'
  | 'repeat_cmd'
  | 'retry_loop'
  | 'redelegated'
  | 'orphan'
  /** 委派子代理当前上下文占用超过 monitor.longContextTokens */
  | 'long_context'
  /** 单次委派任务运行超过 monitor.longJobMs */
  | 'long_job'
  | 'invalid_override'
  | 'verify_mismatch'
  | 'doc_mismatch'
  | 'over_restrictive'
  | 'other';

export const ISSUE_LAYERS = ['text', 'schema', 'config', 'script', 'code'] as const;
export type IssueLayer = (typeof ISSUE_LAYERS)[number];
export type IssueStatus = 'open' | 'resolved' | 'ignored' | 'archived';

export type ToolCallStatus = 'running' | 'ok' | 'error' | 'cancelled' | 'backgrounded';

/** 单次工具调用（主会话或委派子代理，全部后端） */
export interface ToolCallRecord {
  kind?: 'call';
  id: string;
  sessionId: string;
  scope: 'main' | 'delegate';
  jobId?: string;
  conversationId?: string;
  backend?: string;
  agent?: string;
  tool: string;
  /** 命令或标题，≤300 字符 */
  summary: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  status: ToolCallStatus;
  /** 是否已超过 slowCallMs（运行中也会被定时器标上） */
  slow?: boolean;
  /** ≤500 字符 */
  error?: string;
}

/** 委派任务结束记录 */
export interface JobRecord {
  kind: 'job';
  jobId: string;
  sessionId: string;
  agent: string;
  backend: string;
  state: 'done' | 'error' | 'stopped';
  stopBy?: string;
  startedAt?: number;
  durationMs: number;
  retries: number;
  /** 本次运行期间单次请求上下文占用的峰值（token）；后端未上报用量时缺省 */
  peakContextTokens?: number;
  error?: string;
}

export interface Evidence {
  at: number;
  sessionId: string;
  jobId?: string;
  calls?: Pick<ToolCallRecord, 'tool' | 'summary' | 'durationMs' | 'status'>[];
  note?: string;
}

export interface EvolveIssue {
  id: string;
  /** target + kind + 规范化标题，用于去重 */
  key: string;
  target: EvolveTarget;
  kind: IssueKind;
  layer: IssueLayer;
  severe: boolean;
  title: string;
  suggestion?: string;
  count: number;
  firstAt: number;
  lastAt: number;
  status: IssueStatus;
  /** 手动改回未处理的时间；归档期限从这里重新算 */
  reopenedAt?: number;
  /** 最近 5 条 */
  evidence: Evidence[];
  changeId?: string;
  /** bug 模式修复后记录的提交哈希 */
  fixCommit?: string;
}

export interface EvolveReportInput {
  target: string;
  kind: IssueKind;
  title: string;
  layer?: IssueLayer;
  suggestion?: string;
  severe?: boolean;
  evidence_note?: string;
  sessionId?: string;
  jobId?: string;
}

/** 单个对象的汇总（面板左列、提醒） */
export interface EvolveTargetSummary {
  target: EvolveTarget;
  /** 展示名 */
  label: string;
  /** 未处理问题的出现次数合计 */
  count: number;
  severe: boolean;
  /** 达到阈值（count ≥ threshold 或有严重问题） */
  due: boolean;
  /** 对应用户目录文件的字数 / 出厂字数 / 预算上限（出厂 ×1.15） */
  chars?: { current: number; factory: number; limit: number };
  /** 有出厂版本更新待合并的文件（相对 assets 根目录，如 browser/SKILL.md） */
  upstreamPending?: string[];
}

export interface EvolveSummary {
  /** 是否开启自我优化（关闭后不再记录监控与问题，新会话不附带相关提示与工具） */
  enabled: boolean;
  threshold: number;
  targets: EvolveTargetSummary[];
  /** 达到阈值的对象（提醒用；新出现时才推送） */
  due: EvolveTarget[];
  /** 本次推送是由哪个对象触发的（轻提示定位用） */
  trigger?: EvolveTarget;
  /** 是否源码模式（可回写出厂版本） */
  sourceMode: boolean;
  /** 源码模式时为源码仓库绝对路径（「解决 bug」在此开会话） */
  sourceRepo?: string;
}

export interface EvolveIssueList {
  issues: EvolveIssue[];
  summary: EvolveSummary;
}

export interface EvolveWorkspaceInfo {
  wsKey: string;
  name: string;
  path: string;
  hasHello: boolean;
  memoryFiles: number;
}

/** cosyee-evolve list 的结果：问题 + 目标文件当前内容 + 预算 */
export interface EvolveListResult {
  issues: EvolveIssue[];
  files: EvolveFileInfo[];
  /** 未指定 --target 时列出已登记 workspace（worktree 归并到主仓库），供发现 hello:/memory: 对象 */
  workspaces?: EvolveWorkspaceInfo[];
}

export interface EvolveFileInfo {
  target: EvolveTarget;
  /** 相对 assets 根目录的路径，如 delegate/prompts/agents/research.md */
  file: string;
  /** 用户目录里的绝对路径 */
  path: string;
  content: string;
  chars: number;
  factoryChars: number;
  charLimit: number;
  rules: number;
  factoryRules: number;
  ruleLimit: number;
  /** 出厂版本有更新时：底稿（上次同步的出厂原文）与新出厂原文 */
  upstream?: { base: string; next: string };
}

/**
 * file 路径：无前缀 = 相对 assets 根目录；`@hello/<wsKey>/<rel>` = 该 workspace 的 docs/hello/<rel>；
 * `@memory/<wsKey>/<acct>/<rel>` = 该 workspace 的 memory 目录（acct 为 main 或委派账号 id）。
 * 新根允许创建（before='' 且文件不存在）与删除（delete: true，after=''）。
 */
export interface EvolveApplyInput {
  files: { file: string; before: string; after: string; delete?: boolean }[];
  reasons: string[];
  issueIds: string[];
}

export interface EvolveChange {
  id: string;
  at: number;
  /** created：本次新建的文件（回退时删除）；delete：本次删除的文件（回退时按 before 重建） */
  files: { file: string; before: string; after: string; delete?: boolean; created?: boolean }[];
  reasons: string[];
  issueIds: string[];
  revertedAt?: number;
}

export interface MonitorToolStat {
  key: string;
  count: number;
  errors: number;
  p50: number;
  p95: number;
}

export interface OrphanProcess {
  jobId: string;
  sessionId: string;
  at: number;
  procs: { pid: number; ppid: number; cmd: string }[];
}

export interface MonitorStats {
  byTool: MonitorToolStat[];
  byBackend: MonitorToolStat[];
  /** 最近的慢调用（含正在运行的） */
  slow: ToolCallRecord[];
  /** 最近的报错 */
  errors: ToolCallRecord[];
  orphans: OrphanProcess[];
  running: ToolCallRecord[];
}

/** config.json 里的数值配置（白名单，各自有上下限） */
export interface EvolveConfig {
  delegate: { warnAfterMs: number; warnTokens: number; maxJobMs: number };
  monitor: { slowCallMs: number; severeCallMs: number; repeatCount: number; longContextTokens: number; longJobMs: number };
  issues: { threshold: number; archiveDays: number };
}
