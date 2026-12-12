// 内置能力的运行监控 + 问题清单 + 人工发起的自我优化：服务端 ↔ 前端 / 包装脚本的接口类型。
//
// 接口（全部 JSON；/api/evolve/report、/api/evolve/list、/api/evolve/apply、/api/evolve/merge、/api/evolve/revert、/api/evolve/resolve 同时接受 agent token）：
//   GET  /api/evolve/settings                                       → { enabled: boolean }
//   POST /api/evolve/settings    { enabled: boolean }               → { ok: true; enabled: boolean }
//   GET  /api/evolve/issues?status=open|verifying|resolved|ignored|watching|archived → EvolveIssueList
//   POST /api/evolve/issues/:id  { status?, layer? }               → EvolveIssue
//   POST /api/evolve/report      EvolveReportInput                  → { ok: true; issue?: EvolveIssue; ignored?: true } | 400 { error }（按上报点声明校验；带 kind 或 sys.* 一律 400）
//   GET  /api/evolve/points                                         → { points: EvolvePointInfo[] }（可上报的点）
//   GET  /api/evolve/list?target=                                   → EvolveListResult（cosyee-evolve list 用）
//   POST /api/evolve/apply       EvolveApplyInput                   → { ok: true; change: EvolveChange } | 400 { error; details? }
//   POST /api/evolve/revert      { changeId }                       → { ok: true } | 400 { error }
//   POST /api/evolve/resolve     { ids: string[]; commit: string }  → { ok: true; issues: EvolveIssue[] }（bug 模式：标记已修复并记录提交）
//   POST /api/evolve/triage      EvolveTriageInput                  → { ok: true; issues: EvolveIssue[] } | 400 { error; details? }（优化收尾：转代码层 / 转观察中；同时接受 agent token）
//   GET  /api/evolve/memory                                         → EvolveMemoryView（面板「记忆」页，只读）
//   POST /api/evolve/merge       { file; content }                  → { ok: true }（合并出厂更新：写入合并结果并把底稿推进到新出厂版本）
//   POST /api/evolve/promote     { file }                           → { ok: true }（仅源码模式：用户副本回写为出厂版本）
//   POST /api/evolve/promote     { growth: '<对象目录>/<文件名>' }   → { ok: true }（仅源码模式：用户层 growth/points.json|spec.json 回写为出厂版本）
//   GET  /api/evolve/skills                                         → { skills: EvolveSkillRow[] }（面板专用）
//   GET  /api/evolve/skill-opt?target=                              → SkillOptView（Skill 页五阶段，面板专用）
//   GET  /api/evolve/skill-opt/session?session=                     → { sessionId, cwd, summary: SessionSummary | null }（阶段会话定位；面板点开阶段对话时切到这个隐藏会话）
//   GET  /api/evolve/skill-opt/sessions                              → { sessions: SessionSummary[] }（全部阶段会话摘要，侧栏「自我优化」组按 skill 分组）
//   POST /api/evolve/skill-opt/start  SkillStageStartInput           → { ok: true; view: SkillOptView; sessionId: string; sessionCwd: string }（新建隐藏的阶段会话并发出阶段命令，沿用主会话默认配置）
//   POST /api/evolve/skill-opt/stage  SkillStageActionInput          → { ok: true; view: SkillOptView }（跳过 / 重置 / 采用改动 / 放弃改动）
//   POST /api/evolve/stage-result     SkillStageResultInput          → { ok: true; view: SkillOptView } | 400 { error }（cosyee-evolve stage-result；同时接受 agent token）
//   POST /api/evolve/trigger-eval     SkillTriggerEvalInput          → SkillTriggerEvalResult（cosyee-evolve trigger-eval；同时接受 agent token）
//   GET  /api/evolve/upstream                                       → SkillUpstreamInfo（官方 skill-creator 收录版本）
//   POST /api/evolve/upstream/check                                 → SkillUpstreamInfo（立即检查更新；面板打开时距上次检查超过 24 小时也会自动查）
//   GET  /api/evolve/growth/overview                                → EvolveGrowthOverview（面板专用）
//   GET  /api/evolve/changes                                        → { changes: EvolveChange[] }
//   POST /api/evolve/hello-event HelloEventInput                   → { ok: true }（hello CLI 每次查询后发；同时接受 agent token）
//   GET  /api/evolve/metrics                                        → EvolveMetrics（面板「指标」页，缓存 5 分钟）
//   GET  /api/monitor/stats?sinceMs=                                → MonitorStats
//   POST /api/monitor/kill       { pids: number[] }                 → { ok: true; killed: number[] }
//   GET  /api/evolve/network                                        → NetworkStatus（本服务所在机器看到的 tailnet 路径与诊断）
//   POST /api/evolve/network/optimize { peer?: string }             → NetworkStatus（对一个或全部走中继的 peer 做 disco ping 触发打洞后重采）
//   POST /api/evolve/network/fix     { peer?: string }              → NetworkFixPrompt（「交给模型修复」新建会话的预填内容）
//   POST /api/evolve/network/settings { proxyExits: string[] }      → NetworkStatus（登记已知的代理出口 IP）
// 推送：ServerMsg { t: 'evolve'; summary: EvolveSummary }

import type { Effort, SessionSummary } from './protocol.ts';
import type { ProxyBrief } from './proxy.ts';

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
  /** 工具调用以超时错误结束 */
  | 'timeout'
  /** 只读子代理改了文件 */
  | 'out_of_scope'
  /** 委派任务以错误结束（非用户中止、非额度/鉴权） */
  | 'job_error'
  /** 项目知识库没覆盖要找的内容 */
  | 'kb_miss'
  | 'other';

/** 问题来源：monitor = 运行监控；report = 主动上报；scan = 定时扫描；hello = 知识库 CLI；validation = 覆盖文件校验；job = 委派结束检查 */
export type IssueSource = 'monitor' | 'report' | 'scan' | 'hello' | 'validation' | 'job';

export const ISSUE_LAYERS = ['text', 'schema', 'config', 'script', 'code'] as const;
export type IssueLayer = (typeof ISSUE_LAYERS)[number];
/** watching：优化时判定暂不改、转入观察；再出现 WATCH_REOPEN_COUNT 次或变成严重问题时自动重开 */
/** verifying：改动 / 修复后的验证期（issues.verifyDays 天），期内复发转回 open，期满无复发转 resolved */
export type IssueStatus = 'open' | 'verifying' | 'resolved' | 'ignored' | 'watching' | 'archived';

/** 观察中的问题再出现这么多次就重开 */
export const WATCH_REOPEN_COUNT = 2;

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
  /** 是否已超过 severeCallMs（卡住） */
  stuck?: boolean;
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

/** 问题的定位点：在哪个会话 / 任务 / 工具调用里发生；缺失 = 无定位点（存量数据、系统信号补不出来时） */
export interface IssueAnchor {
  sessionId?: string;
  taskId?: string;
  toolUseId?: string;
  source?: string;
}

/** 迁移后无法归入任何上报点的旧通用上报：只保留素材，不进指标 */
export const LEGACY_POINT = 'legacy';

export interface EvolveIssue {
  id: string;
  /** 对象 + 上报点 id + 去重键，用于去重 */
  key: string;
  target: EvolveTarget;
  /** 上报点 id：sys.<信号> / exec_issue / <对象声明的点，如 hello.miss> / legacy */
  point: string;
  /** 由上报点派生的显示分类（sys.slow_call → slow_call、hello.miss → kb_miss、其余 other） */
  kind: IssueKind;
  /** 最近一次上报的定位点；缺失 = 无定位点 */
  anchor?: IssueAnchor;
  /** point=legacy 的记录迁移前的状态（迁移后状态一律为 archived） */
  legacyStatus?: IssueStatus;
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
  /** 转入观察时的 count；离开 watching 时清除 */
  watchBase?: number;
  /** 转入观察的时间；离开 watching 时清除 */
  watchedAt?: number;
  /** 最近 200 次出现的时间戳（窗口计数用） */
  hits?: number[];
  source?: IssueSource;
  /** 改动后复发的记录 */
  history?: IssueHistoryEntry[];
  /** verifying 状态的验证期截止时间 */
  verifyUntil?: number;
}

export interface IssueHistoryEntry {
  at: number;
  changeId?: string;
  fixCommit?: string;
  outcome: 'regressed';
}

/** 优化收尾：把仍为 open 的问题转代码层（交「解决 bug」）或转入观察；两组不能重叠 */
export interface EvolveTriageInput {
  codeIds?: string[];
  watchIds?: string[];
}

/** 一条记忆文件（不含 MEMORY.md） */
export interface EvolveMemoryEntry {
  /** 账号：main 或委派账号 id */
  account: string;
  /** 相对记忆目录的路径 */
  file: string;
  /** frontmatter name；没有时为空串 */
  name: string;
  description: string;
  /** frontmatter metadata.type（或顶层 type）：user | feedback | project | reference | 其他 / 空串 */
  type: string;
  /** 去掉 frontmatter 后的正文 */
  body: string;
  chars: number;
  mtime: number;
  /** 修改时间晚于上次整理 */
  unorganized: boolean;
  /** 同目录 MEMORY.md 里有指向它的链接 */
  indexed: boolean;
}

export interface EvolveMemoryDir {
  account: string;
  path: string;
  /** MEMORY.md 原文；不存在时为 null */
  index: string | null;
  /** MEMORY.md 里指向不存在文件的链接 */
  danglingLinks: string[];
}

export interface EvolveMemoryWorkspace {
  /** memory:<wsKey> 里的 wsKey */
  wsKey: string;
  name: string;
  path: string;
  /** 上次整理时间；从未整理为 null */
  lastCuratedAt: number | null;
  unorganized: number;
  dirs: EvolveMemoryDir[];
  entries: EvolveMemoryEntry[];
}

export interface EvolveMemoryView {
  workspaces: EvolveMemoryWorkspace[];
  /** 自动上报门槛 */
  thresholds: { count: number; days: number };
}

/** POST /api/evolve/report：按上报点声明上报；带旧的 kind 字段直接 400；sys.* 不接受 */
export interface EvolveReportInput {
  point: string;
  /** 声明的字段（字符串值） */
  fields: Record<string, string>;
  sessionId?: string;
  taskId?: string;
  /** 上报命令所在目录（hello.miss 的 found 相对工作区根目录校验、定位工作区） */
  cwd?: string;
  jobId?: string;
  source?: IssueSource;
}

/** GET /api/evolve/points：CLI 提示可选上报点用 */
export interface EvolvePointInfo {
  id: string;
  trigger: string;
  fields: { name: string; required: boolean; validator: string }[];
}

/** 单个对象的汇总（面板左列、提醒） */
export interface EvolveTargetSummary {
  target: EvolveTarget;
  /** 展示名 */
  label: string;
  /** 未处理问题在窗口期（issues.windowDays）内的出现次数合计 */
  count: number;
  severe: boolean;
  /** 达到阈值（count ≥ threshold 或有严重问题） */
  due: boolean;
  /** 对应用户目录文件的字数 / 出厂字数 / 字数警示线 */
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
  /** skill 对象（内置 / 自装 / evolve 自身）的结构明细：各项实际值与警示线，description 与正文另有拒绝线 */
  skillStructures?: EvolveSkillStructure[];
}

/** 一项可计数的实际值与上限；limit 缺省 = 没有上限 */
export interface EvolveMetric {
  rejectLimit?: number;
  actual: number;
  limit?: number;
  over: boolean;
}

/** 软上限超限项：apply 照常写入，结果与变更记录里标注 */
export interface EvolveOverLimit {
  /** 如 `description`、`SKILL.md`、`## 节名`、`references/a.md`、`硬性规则`、`token:正文` */
  item: string;
  actual: number;
  limit: number;
}

export type EvolveSkillSpecType = 'single' | 'guide' | 'domain' | 'conditional';

/** `growth/<对象目录>/spec.json` 规范配置 */
export interface EvolveSkillSpec {
  type: EvolveSkillSpecType;
  descriptionReject?: number;
  skillMdReject?: number;
  descriptionMax?: number;
  /** SKILL.md 正文字数警示线，不含 frontmatter。 */
  skillMdMax?: number;
  sectionMax?: number;
  referenceMax?: number;
  /** 按条件才用内容占比阈值（0–1，人工评估用，程序不判） */
  conditionalRatio?: number;
  hardRuleMax?: number;
}

export interface EvolveSkillStructure {
  target: string;
  /** 是否有 spec.json（false = 用全局默认） */
  hasSpec: boolean;
  specType?: EvolveSkillSpecType;
  conditionalRatio?: number;
  description: EvolveMetric;
  skillMd: EvolveMetric;
  /** 按 `##` 切分；第一个 `##` 之前的内容记为「（前言）」 */
  sections: ({ name: string } & EvolveMetric)[];
  references: ({ file: string } & EvolveMetric)[];
  hardRules: EvolveMetric;
  overLimits: EvolveOverLimit[];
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
  /** 本次写入后 skill 对象的软上限超限项（不拒绝写入，留到优化时处理） */
  overLimits?: EvolveOverLimit[];
  revertedAt?: number;
  /** 验证期内复发的问题 */
  regressions?: { issueId: string; at: number }[];
  /** 效果结论；老记录缺省，列表接口按 pending 补 */
  verdict?: ChangeVerdict;
  /** 改动前后各 RATE_WINDOW_DAYS 天：关联问题出现次数与对象活动量（活动量为 null = 对象不计活动量） */
  rates?: { before: ChangeRate; after: ChangeRate };
  /** 回放评测结论（/evolve replay 手动跑，cosyee-evolve replay-result 写入；再跑覆盖） */
  replay?: ChangeReplay;
}

/** 回放评测：同一批题目各派一个带 / 不带项目知识的子代理定位文件，对比两组 */
export interface ChangeReplay {
  at: number;
  /** 题数（抽取的功能提交数） */
  questions: number;
  withHello: ReplayArm;
  withoutHello: ReplayArm;
  /** 一句话结论 */
  note?: string;
}

export interface ReplayArm {
  /** 平均召回率 0–1：答到的提交改动文件 / 提交改动文件 */
  recall: number;
  /** 平均工具调用次数 */
  avgToolCalls: number;
  /** 平均 token 用量 */
  avgTokens: number;
}

/** pending：验证期内；effective：期满无复发且活动量足够；regressed：期内复发；insufficient：期满无复发但活动量不足 */
export type ChangeVerdict = 'pending' | 'effective' | 'regressed' | 'insufficient';

export interface ChangeRate {
  hits: number;
  activity: number | null;
}

/** 变更效果结论：期满后活动量至少这么多才算有效 */
export const VERDICT_MIN_ACTIVITY = 10;
/** 出现率对比的窗口（天） */
export const RATE_WINDOW_DAYS = 7;

export interface MonitorToolStat {
  key: string;
  count: number;
  errors: number;
  p50: number;
  p95: number;
}

export interface OrphanProcess {
  jobId: string;
  /** 任务自有 id（dlg_...，即 COSYEE_TASK_ID）；定位点用 */
  conversationId?: string;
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
  monitor: {
    slowCallMs: number;
    severeCallMs: number;
    /** Bash 类工具单独的慢 / 卡住阈值（前台 Bash 约 2 分钟就超时） */
    shellSlowMs: number;
    shellSevereMs: number;
    repeatCount: number;
    longContextTokens: number;
    longJobMs: number;
    /** 委派任务运行这么久仍无工具调用和输出时报「长时间无动作」 */
    silentJobMs: number;
  };
  issues: { threshold: number; archiveDays: number; windowDays: number; verifyDays: number };
}

// ───────── 自我优化「网络」页：本机 tailnet 直连诊断 ─────────

/** 当前路径：直连 / 对端中继 / DERP 中继 / 闲置（没有流量，路径未建立）/ 离线 */
export type NetPathKind = 'direct' | 'peer-relay' | 'derp' | 'idle' | 'offline';

export type NetProbeKind = 'direct' | 'derp' | 'peer-relay' | 'timeout';

/** 最近一次探测记录（超过 10 分钟后不再覆盖当前路径，仍作为上次结果展示） */
export interface NetLastProbe {
  path: NetProbeKind;
  endpoint: string;
  at: number;
}

export interface NetPeerPath {
  /** StableID */
  id: string;
  /** MagicDNS 短名 */
  name: string;
  dns: string;
  hostName: string;
  os: string;
  ip: string;
  online: boolean;
  active: boolean;
  path: NetPathKind;
  /** 直连地址（ip:port），没有时为空 */
  curAddr: string;
  /** 首选 DERP 区域代码 */
  relay: string;
  /** 对端中继地址（ip:port:vni:n），没有时为空 */
  peerRelay: string;
  lastHandshake: string | null;
  lastSeen: string | null;
  rxBytes: number;
  txBytes: number;
  keyExpiry: string | null;
  expired: boolean;
  /** 对端上报的候选端点（debug netmap） */
  endpoints: string[];
  /** 最近一次 disco ping 的结果 */
  probe?: { at: number; kind: NetProbeKind; via: string; latencyMs: number | null };
  /** 持久化的最近一次探测结果（闲置且超过 10 分钟时作为「上次结果」展示） */
  lastProbe?: NetLastProbe;
  /** 后台巡检连续几轮仍在中继（有流量且在线时才计） */
  relayRounds: number;
  /** 保活观察到的近 1 小时路径切换次数（直连 ↔ 中继，或直连地址变化）；没在保活时为 0 */
  flips?: number;
  /** 保活观察到当前路径的起始时间；没在保活或还没观察到时为 null */
  pathSince?: number | null;
}

export interface NetcheckInfo {
  udp: boolean;
  ipv4?: { ip: string; port: number };
  mappingVariesByDestIP?: boolean;
  portMapping: string[];
  at: number;
}

export interface NetRelayCandidate {
  id: string;
  name: string;
  ip: string;
  curAddr: string;
  os: string;
  /** managed = 对端 7879 可达、可一键开启；manual = 给命令行指引 */
  mode: 'managed' | 'manual';
  command?: string;
  hint?: string;
  /** 授权该节点当中继的 ACL grant，没有 policy_file 权限时让用户自己粘贴 */
  grantText: string;
}

export interface NetBypassAutoOff {
  at: number;
  reason: string;
}

export type NetVerdict =
  | 'offline'
  | 'key_expired'
  | 'direct_lan'
  | 'direct_wan'
  | 'peer_relay'
  | 'idle'
  /** 与本机是同一台机器的重复节点 */
  | 'duplicate'
  | 'no_public'
  | 'proxy_exit'
  | 'same_exit'
  /** 同一台机器的另一实例能直连，这个实例却从别的公网出口出去（UDP 被代理接走） */
  | 'twin_exit'
  /** 对端同一公网 IP 出现多个不同端口（对称 NAT，常见于蜂窝网络） */
  | 'peer_symmetric_nat'
  | 'local_udp_proxied'
  /** 近 1 小时直连和中继来回切换（多半是对端入站 UDP 没放行，映射一过期就掉） */
  | 'unstable'
  | 'unknown';

export interface NetDiagnosis {
  verdict: NetVerdict;
  /** 一句话结论 */
  title: string;
  /** 依据 */
  detail: string;
  /** 处置建议，按顺序做 */
  advice: string[];
  /** 问题在哪台机器：local = 当前服务所在机器（可以交给模型修），peer = 对端，none = 无需处理 */
  scope: 'local' | 'peer' | 'none';
  /** 与它是同一台物理机的另一个节点（内网候选相同） */
  sameMachine?: string;
  /** 后台巡检连续 3 轮以上仍是中继 */
  persistent?: boolean;
  /** 可选的对端中继候选节点（自愈失败且对端为对称 NAT 时附带） */
  relayCandidates?: NetRelayCandidate[];
}

export interface NetSelfInfo {
  name: string;
  dns: string;
  ip: string;
  os: string;
  version: string;
  backendState: string;
  /** 本机候选端点（ip:port） */
  addrs: string[];
  /** 首选 DERP 区域代码 */
  derp: string;
  /** 本机「绕开代理 TUN」开关状态（仅 Windows 有效，组件不支持时为 null） */
  bypassTun?: boolean | null;
}

export interface NetworkStatus {
  /** 本机有可用的系统级 tailscaled */
  available: boolean;
  /** available 为 false 时的原因 */
  reason?: string;
  /** 用的哪个 tailscale 命令行 */
  cli: string;
  self: NetSelfInfo | null;
  peers: (NetPeerPath & { diagnosis: NetDiagnosis })[];
  /** 已知的代理出口 IP（用户登记 + 本机候选里与代理有关的） */
  proxyExits: string[];
  /** 本机正在运行的代理软件进程名 */
  proxyProcs: string[];
  /** 最近一次采集时间 */
  at: number;
  /** 后台巡检最近一轮时间；巡检没开或还没跑完第一轮时为 null */
  watchedAt: number | null;
  /** 后台巡检是否开着 */
  watching: boolean;
  /** 正在做 disco ping 的 peer id */
  optimizing: string[];
  /** 直连保活是否开着（设置开着且后台巡检在跑） */
  keepAlive: boolean;
  /** 设置里的保活开关 */
  keepAliveSetting: boolean;
  /** 本机最近一次 tailscale netcheck 结果 */
  netcheck?: NetcheckInfo | null;
  /** 绕开代理 TUN 因 UDP 探测失败自动关闭时的记录 */
  bypassAutoOff?: NetBypassAutoOff | null;
  /** 内置代理简要状态（服务端启用了代理模块时才有） */
  proxy?: ProxyBrief;
}

export interface NetworkFixPrompt {
  text: string;
}

/** hello CLI 的查询命令 */
export type HelloEventCmd = 'root' | 'open' | 'read' | 'section' | 'miss' | 'check';

/** hello CLI 每次查询后发的事件 */
export interface HelloEventInput {
  sessionId?: string;
  wsKey: string;
  cmd: HelloEventCmd;
  /** 查询参数（叶子名、--path、miss 的查询词等） */
  args?: string;
  /** 本次返回的叶子（相对 docs/hello 的路径） */
  leaves: string[];
  /** 这些叶子 frontmatter paths 的并集 */
  paths: string[];
  /** 是否命中了叶子 */
  hit: boolean;
  /** cmd=check 时：超过字数上限的索引文件（服务端据此内部记 sys.index_overflow，不当作查询事件） */
  over?: { rel: string; chars: number }[];
}

export interface HelloEvent extends HelloEventInput {
  at: number;
  /** 上报点 id（旧文件没有；hello 查询事件为 hello.use） */
  point?: string;
  /** 事件所属对象（旧文件没有；hello 事件为 hello:<wsKey>） */
  target?: string;
}

/** 上报点命中事件（与 hello 查询事件同文件；没有 wsKey，hello 指标读不到它） */
export interface PointHitEvent {
  at: number;
  point: string;
  target: string;
  sessionId?: string;
  taskId?: string;
  type: 'hit';
}

/** 一个工作区在一个时间窗口内的 hello 指标；比例与均值在样本为 0 时为 null */
export interface HelloMetricWindow {
  /** hello 事件数 */
  events: number;
  /** hello.miss 命中数 / hello 事件数 */
  missRate: number | null;
  /** 窗口内有检索调用（Grep/Glob/Read）或 hello 事件的会话数 */
  sessions: number;
  /** 其中在第一次 Grep/Glob/Read 之前用过 hello 的会话数 */
  helloFirstSessions: number;
  usageRate: number | null;
  /** read 事件数，及其后 30 分钟内同会话 Read/Edit 至少命中 1 个 paths 前缀的次数 */
  reads: number;
  readHits: number;
  leafAccuracy: number | null;
  /** 从会话开始（用 hello 的从第一次 hello 起）到第一次写工具之间 Grep/Glob/Read 次数的均值：用过 / 没用过 hello 的会话 */
  searchesBeforeEditHello: number | null;
  searchesBeforeEditNoHello: number | null;
}

export interface HelloWsMetrics {
  wsKey: string;
  name: string;
  d7: HelloMetricWindow;
  d30: HelloMetricWindow;
  /** 可能过期的叶子数（只属于一个叶子的文件比叶子提交得晚；低权重提示，不记问题） */
  staleLeaves: number;
  /** 近 30 天 hello.miss 命中数 */
  kbMiss: number;
  /** 拿不到会话 cwd 时为 true：样本只含用过 hello 的会话 */
  helloOnlySample: boolean;
}

export interface AgentMetricWindow {
  jobs: number;
  successRate: number | null;
  avgRetries: number | null;
  avgDurationMs: number | null;
  avgToolCalls: number | null;
  medianPeakContextTokens: number | null;
  /** 每个任务平均出现几次：被重新委派、越界改文件、任务出错 */
  redelegatedRate: number | null;
  outOfScopeRate: number | null;
  jobErrorRate: number | null;
}

export interface AgentMetrics {
  agent: string;
  d7: AgentMetricWindow;
  d30: AgentMetricWindow;
}

export interface EvolveMetrics {
  at: number;
  hello: HelloWsMetrics[];
  agents: AgentMetrics[];
}

/** GET /api/evolve/skills：面板 Skill 页的一行（全部内置 + 自装 skill） */
export interface EvolveSkillRow {
  /** 对象 id，如 skill:cosyee:hello、skill:user:foo、evolve */
  target: string;
  /** 展示名（skill 短名） */
  name: string;
  kind: 'builtin' | 'user';
  /** 是否在纳入成长名单里 */
  included: boolean;
  /** 能否纳入成长（isGrowthCandidate） */
  candidate: boolean;
  /** 读不到文件时为 null（如自装 skill 已删除） */
  structure: EvolveSkillStructure | null;
  /** 未处理问题数（open + verifying） */
  openIssues: number;
  /** SKILL.md 正文 token 估算（读不到文件时为 null） */
  tokens: number | null;
  /** 五阶段的展示状态（按 SKILL_STAGES 顺序，含「已过期」） */
  stages: SkillStageView[];
  /** 五阶段的完成时间（毫秒；未完成为 null） */
  stageAt: (number | null)[];
  /** 因后续阶段（improve / trigger）已采用改动导致的待复评来源 */
  staleBy?: Partial<Record<SkillStageKey, SkillStageKey>>;
  /** 结构模式（结构检查阶段由模型判定后写回；没判过不带） */
  pattern?: SkillPattern;
}

/** 一个上报点在一个窗口内的统计；比率在使用次数为 0 时为 null */
export interface EvolvePointStat {
  target: string;
  point: string;
  trigger: string;
  hits7: number;
  uses7: number;
  hits30: number;
  uses30: number;
  rate30: number | null;
  /** 使用次数的来源：hello 事件 / CLI 执行日志 / 无来源 */
  usesFrom: 'hello' | 'trace' | 'none';
}

/** 经验库里一个对象的汇总 */
export interface EvolveNoteGroup {
  skill: string;
  object: string;
  /** 有效条数（未过期） */
  valid: number;
  expired: number;
  top: { text: string; score: number; verifiedAt?: number }[];
}

/** 知识库（growth 层）里一个对象目录 */
export interface EvolveKnowledgeEntry {
  target: string;
  /** growth 下的目录名（对象 id 的 `:` 编码为 `__`）；写入出厂时用 `<dir>/<文件名>` */
  dir: string;
  files: {
    /** 如 points.json、spec.json */
    name: string;
    /** 用户层是否有覆盖 */
    user: boolean;
    /** 用户层与出厂层内容不同（可写入出厂） */
    differs: boolean;
    mtime?: number;
  }[];
}

/** GET /api/evolve/growth/overview：自成长页 */
export interface EvolveGrowthOverview {
  points: EvolvePointStat[];
  notes: EvolveNoteGroup[];
  knowledge: EvolveKnowledgeEntry[];
  /** 是否源码模式（决定能否写入出厂） */
  sourceMode: boolean;
}

// ───── Skill 优化五阶段（官方 skill-creator 流程 + Cosyee 适配） ─────

/** 阶段顺序固定：结构检查 → 准备用例 → 效果评估 → 改进正文 → 触发评估 */
export const SKILL_STAGES = ['struct', 'cases', 'effect', 'improve', 'trigger'] as const;
export type SkillStageKey = (typeof SKILL_STAGES)[number];
export const SKILL_STAGE_LABEL: Record<SkillStageKey, string> = {
  struct: '结构检查',
  cases: '准备用例',
  effect: '效果评估',
  improve: '改进正文',
  trigger: '触发评估',
};
/** 存盘状态：未做 / 进行中 / 通过 / 有问题 / 已跳过 */
export type SkillStageStatus = 'todo' | 'run' | 'pass' | 'issue' | 'skip';
/** 展示状态：完成后 skill 内容哈希变了显示「已过期」 */
export type SkillStageView = SkillStageStatus | 'stale';
/** 官方 best-practices 的结构模式 */
export type SkillPattern = 'single' | 'guide' | 'domain' | 'conditional';
export interface SkillTypeLimits {
  descWarn: number;
  descReject: number;
  bodyWarn: number;
  bodyReject: number;
  refWarn: number;
}
export const DESC_TOTAL_BUDGET = 2500;
const commonLimits = { descWarn: 100, descReject: 200, refWarn: 3000 };
export const SKILL_TYPE_LIMITS: Record<SkillPattern, SkillTypeLimits> = {
  domain: { ...commonLimits, bodyWarn: 500, bodyReject: 1000 },
  guide: { ...commonLimits, bodyWarn: 1500, bodyReject: 2500 },
  conditional: { ...commonLimits, bodyWarn: 2000, bodyReject: 3000 },
  single: { ...commonLimits, bodyWarn: 5000, bodyReject: 8000 },
};
export const SKILL_PATTERN_LABEL: Record<SkillPattern, string> = {
  single: '单文件型',
  guide: '指引引用型',
  domain: '分领域型',
  conditional: '条件加载型',
};

/** 结构检查的一项；by=program 由服务端程序判定，by=model 由阶段会话写回 */
export interface SkillCheck {
  id: string;
  rule: string;
  by: 'program' | 'model';
  ok: boolean | 'warn';
  /** 实测值或说明，如「186 行」「effect-catalog.md 214 行」 */
  value: string;
  /** 相关文件（相对 skill 目录，正斜杠），抽屉里展示全文 */
  file?: string;
  /** struct 阶段已过期时，服务端给 by=model 的检查项标 true，面板降级显示「待重新检查」 */
  stale?: boolean;
}
export interface SkillCase {
  id: number;
  prompt: string;
  expectations: string[];
  /** 来源：历史上报 / 按官方补 / 用户补 */
  source: 'report' | 'official' | 'user';
  issueId?: string;
  /** 用例划分：dev=开发集（效果评估用，缺省）；holdout=留出集（仅改进正文验收用） */
  split?: 'dev' | 'holdout';
}
export interface SkillEffectRun {
  caseId: number;
  /** 带 skill 通过的期望条数 / 对照（不带 skill）通过条数 / 期望总数 */
  withPass: number;
  basePass: number;
  total: number;
  /** grader 逐条判定（展示在抽屉） */
  grading?: string;
}
export interface SkillEffectResult {
  model?: string;
  runsPerCase: number;
  runs: SkillEffectRun[];
  withTokens?: number;
  baseTokens?: number;
  withSeconds?: number;
  baseSeconds?: number;
  /** 盲评（可选）：带 skill 对不带 skill 的胜平负 */
  blind?: { win: number; tie: number; lose: number };
}
export interface SkillImproveFile {
  /** 相对 skill 目录，正斜杠 */
  path: string;
  before: string;
  after: string;
}
/** 留出集验收结论（存在 holdout 用例时由 improve 阶段写回） */
export interface SkillHoldoutResult {
  pass: number;
  total: number;
  baselinePass?: number;
  passed: boolean;
  note?: string;
  runs?: SkillEffectRun[];
}
export interface SkillImproveResult {
  iteration: number;
  files: SkillImproveFile[];
  note?: string;
  /** 模型判定是否保留改动 */
  keep?: boolean;
  /** 判定理由（尤其是 keep=false 或留出集未通过时） */
  reason?: string;
  /** 留出集验收结果 */
  holdout?: SkillHoldoutResult;
  /** 自动写入后对应的 EvolveChange id，用于面板撤销 */
  changeId?: string;
  /** pending=等人决定（仅 evolve 自身）；applied=已自动采用/已采用；discarded=不保留/已放弃；reverted=已撤销 */
  decision: 'pending' | 'applied' | 'discarded' | 'reverted';
}
/** 触发评估整体通过门槛（测试集准确率 >= 80%） */
export const TRIGGER_PASS_BAR = 0.8;

export interface SkillTriggerResult {
  stolen?: { query: string; by: string; count: number; runs: number }[];
  queries: number;
  train: number;
  test: number;
  runsPerQuery: number;
  threshold: number;
  /** 整体通过门槛（缺省 0.8） */
  passBar?: number;
  /** 是否达到整体门槛 */
  passed?: boolean;
  /** 当前 description 与最佳候选在测试集上的准确率（0–1） */
  baseScore?: number;
  bestScore?: number;
  descBefore?: string;
  descAfter?: string;
  /** 模型判定是否保留新 description */
  keep?: boolean;
  /** 判定理由（尤其是 keep=false 时） */
  reason?: string;
  /** 自动写入后对应的 EvolveChange id，用于面板撤销 */
  changeId?: string;
  decision?: 'pending' | 'applied' | 'discarded' | 'reverted';
}

/** 一个阶段的存盘记录 */
export interface SkillStageRecord {
  status: SkillStageStatus;
  startedAt?: number;
  finishedAt?: number;
  /** 兼容旧记录的整体内容哈希（根 SKILL.md + 顶层 references + scripts） */
  hash?: string;
  /** 完成时的正文哈希（去 description 后的 SKILL.md + 任意层级 SKILL.md + 路径段含 references/scripts 的文件） */
  bodyHash?: string;
  /** 完成时的 description 哈希（规范化后的 frontmatter description） */
  descHash?: string;
  /** 阶段会话（隐藏，不进左侧会话列表） */
  sessionId?: string;
  sessionCwd?: string;
  summary?: string;
  checks?: SkillCheck[];
  cases?: SkillCase[];
  effect?: SkillEffectResult;
  /** 上一轮正文版本的效果评估结果（重跑 effect 且 bodyHash 变化时保留，用于前后对比） */
  prevEffect?: SkillEffectResult;
  improve?: SkillImproveResult;
  trigger?: SkillTriggerResult;
}
export interface SkillOptHistoryItem {
  at: number;
  stage: SkillStageKey;
  text: string;
  /** 如「6.1k → 6.3k」「通过率 64% → 87%」 */
  delta?: string;
  sessionId?: string;
  sessionCwd?: string;
}
/** 存盘：<数据目录>/evolve/skill-opt/<对象目录>/state.json */
export interface SkillOptState {
  target: string;
  pattern?: SkillPattern;
  stages: Record<SkillStageKey, SkillStageRecord>;
  /** 新的在前 */
  history: SkillOptHistoryItem[];
}
/** GET /api/evolve/skill-opt：存盘 + 派生的展示状态与依赖锁 */
export interface SkillOptView extends SkillOptState {
  /** 当前 skill 整体内容哈希（兼容旧记录） */
  hash: string;
  /** 当前 skill 正文哈希 */
  bodyHash: string;
  /** 当前 skill description 哈希 */
  descHash: string;
  view: Record<SkillStageKey, SkillStageView>;
  /** 某阶段为 stale 且其后有 improve / trigger 已采用改动（finishedAt 晚于该阶段），记为被该阶段更新 */
  staleBy?: Partial<Record<SkillStageKey, SkillStageKey>>;
  /** 硬依赖未满足时的说明：effect 需 cases 通过（或已过期）；improve 需 struct 做过（通过 / 有问题 / 已过期）或 effect 有问题 */
  locks: Partial<Record<SkillStageKey, string>>;
}
export interface SkillStageStartInput {
  target: string;
  stage: SkillStageKey;
  /** 用户补充要求，追加在阶段命令后 */
  note?: string;
  /** 效果评估：是否加盲评 */
  blind?: boolean;
}
export interface SkillStageActionInput {
  target: string;
  stage: SkillStageKey;
  action: 'skip' | 'reset' | 'apply' | 'discard' | 'revert';
}
/** cosyee-evolve stage-result 的写回体；status 只能是 pass / issue（进行中由 start 置，跳过由面板置） */
export interface SkillStageResultInput {
  target: string;
  stage: SkillStageKey;
  status: 'pass' | 'issue';
  summary: string;
  pattern?: SkillPattern;
  /** struct：只写 by=model 的项，程序项由服务端在写回时重算并合并 */
  checks?: SkillCheck[];
  cases?: SkillCase[];
  effect?: SkillEffectResult;
  /** improve：只给 path + after，before 由服务端读当前文件填；keep 决定是否自动写入 */
  improve?: {
    iteration: number;
    files: { path: string; after: string }[];
    note?: string;
    keep: boolean;
    reason?: string;
    holdout?: SkillHoldoutResult;
  };
  trigger?: SkillTriggerResult;
  /** 记入优化记录的一行 */
  history?: { text: string; delta?: string };
}
export interface SkillTriggerQuery {
  query: string;
  shouldTrigger: boolean;
}
export interface SkillTriggerEvalInput {
  target: string;
  /** 候选 description；不给用当前的 */
  description?: string;
  queries: SkillTriggerQuery[];
  runsPerQuery?: number;
  threshold?: number;
}
export interface SkillTriggerEvalResult {
  description: string;
  results: { query: string; shouldTrigger: boolean; picked?: Record<string, number>; triggers: number; runs: number; rate: number; pass: boolean }[];
  passed: number;
  total: number;
  /** 整体准确率（passed / total） */
  accuracy: number;
  /** 整体通过门槛（0.8） */
  passBar: number;
  /** 是否达到整体门槛（accuracy >= passBar） */
  meetsBar: boolean;
}
/** 官方 skill-creator 收录状态 */
export interface SkillUpstreamInfo {
  /** 当前生效版本的提交号（短） */
  commit: string;
  /** 生效层：数据目录 upstream 层 / 随包出厂 */
  source: 'upstream' | 'bundled';
  /** 当前生效的上游 skill-creator 目录绝对路径 */
  dir?: string;
  checkedAt?: number;
  updatedAt?: number;
  /** 远端更新的提交号（校验没过时保留旧版） */
  latest?: string;
  error?: string;
}

/** GET /api/evolve/skill-opt/session?session= 响应：阶段隐藏会话的定位信息（面板点开阶段对话时切到主会话视图） */
export interface SkillOptSessionRef {
  sessionId: string;
  cwd: string;
  /** 会话摘要（标题 / 配置 / 账号）；会话还没写出记录时为 null */
  summary: SessionSummary | null;
}

export interface SkillConflictReport {
  at: number;
  source: 'session' | 'default';
  sessionId?: string;
  totalDescChars: number;
  descBudget: number;
  totalDescLevel?: 'ok' | 'warn';
  skills: { name: string; target?: string; descChars: number; level: 'ok' | 'warn' | 'reject' }[];
  pairs: { a: string; b: string; aTarget?: string; bTarget?: string; reason: string; confirmed: boolean;
    queries: { query: string; owner: string | null; picks: Record<string, number>; runs: number }[] }[];
}

export interface SkillConflictJob {
  status: 'idle' | 'running' | 'failed';
  done: number;
  total: number;
  phase?: 'scan' | 'confirm';
  startedAt?: number;
  error?: string;
  last?: SkillConflictReport;
}
