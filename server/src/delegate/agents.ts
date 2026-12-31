// 委派智能体定义：内置（Explore / Plan / general-purpose / research / verify / implement / ui-review）+ 磁盘自定义（项目 / 用户 / 插件）。
// 智能体正文只注入后端会话的系统提示词，不进主会话。读取 name / description / body / model / effort / tools / disallowedTools / omitClaudeMd。
import fs from 'node:fs';
import path from 'node:path';
import type { Effort, PromptSegment, SubagentTypeInfo } from '@cosyee/shared';
import { frontmatterDescription, splitFrontmatter } from '../skillsDisk.js';
import { readGlobalInjection } from '../hello/global.js';
import { agentPromptText, execIssueText, systemNotesText } from './texts.js';
import { eventText } from '../promptEngineering/catalog.js';
import { assembleDelegatePrompt, joinPromptSegments } from '../systemPrompt/assemble.js';

export interface DelegateAgent {
  name: string;
  description: string;
  deliverables?: string;
  requiredCapabilities?: string[];
  optionalCapabilities?: string[];
  /** body: system prompt text for the backend session */
  prompt: string;
  source: 'builtin' | 'projectSettings' | 'userSettings' | 'plugin';
  /** 磁盘自定义智能体定义文件路径；内置智能体不填 */
  path?: string;
  model?: string;
  effort?: Effort;
  /** frontmatter tools:（白名单；不含 '*' 时在 Claude 后端传 --tools） */
  tools?: string[];
  /** frontmatter disallowedTools:（黑名单；在 Claude 后端合并进 --disallowedTools） */
  disallowedTools?: string[];
  /** frontmatter skills:（每次新会话都带给子代理的 skill 名） */
  skills?: string[];
  omitClaudeMd: boolean;
  omitGitStatus: boolean;
  /** 跨机协同远端机器代理（仅服务端使用）：路由时走 RemoteBackend */
  remote?: { machine: string };
}

export interface AgentScope {
  configDir: string;
  cwd: string;
  disabled: readonly string[];
}

const EFFORT_SET = new Set<string>(['low', 'medium', 'high', 'xhigh', 'max']);
const MAX_AGENT_FILE_BYTES = 512 * 1024;
const MAX_DESC_CHARS = 300;

const EMPTY_BODY_FALLBACK =
  "You are an agent that completes a task assigned by another agent. Given the task message, use the tools available to complete the task. Complete the task fully—don't gold-plate, but don't leave it half-done. When you complete the task, respond with a concise report covering what was done and any key findings — the caller will relay this to the user, so it only needs the essentials.";

/** 内置智能体。prompt 每次访问时从委派资源读取（按 mtime 缓存），改了文件下一个任务就用新内容 */
export const BUILTIN_AGENTS: DelegateAgent[] = [
  {
    name: 'Explore',
    description:
      'Read-only investigation agent: finds, reads and explains code — tracing logic, locating the cause of a bug, mapping how a feature works — and reports conclusions with file:line evidence. Specify thoroughness: "quick", "medium" or "very thorough".',
    get prompt() {
      return agentPromptText('Explore');
    },
    source: 'builtin',
    omitClaudeMd: true,
    omitGitStatus: true,
  },
  {
    name: 'Plan',
    description:
      'Software architect agent for designing implementation plans. Returns step-by-step plans, identifies critical files, and considers architectural trade-offs. Read-only.',
    get prompt() {
      return agentPromptText('Plan');
    },
    source: 'builtin',
    omitClaudeMd: true,
    omitGitStatus: true,
  },
  {
    name: 'general-purpose',
    description:
      'Agent for tasks that change things or need running: editing files, implementing features, running tests or scripts to verify, and multi-step work that mixes investigation with changes.',
    get prompt() {
      return agentPromptText('general-purpose');
    },
    source: 'builtin',
    omitClaudeMd: false,
    omitGitStatus: false,
  },
  {
    name: 'research',
    description:
      'Read-only deep research: traces cross-module call chains and cross-checks multiple leads. For each finding give the exact repository-relative path, start and end lines, relationships and unknowns.',
    get prompt() {
      return agentPromptText('research');
    },
    source: 'builtin',
    omitClaudeMd: true,
    omitGitStatus: true,
  },
  {
    name: 'verify',
    description:
      'Independently reviews the diff and tests functionality and regressions against acceptance criteria. For performance-sensitive changes report conditions, scale, baseline, target and before/after measurements. List untested items. No fixes.',
    get prompt() {
      return agentPromptText('verify');
    },
    source: 'builtin',
    omitClaudeMd: false,
    omitGitStatus: true,
  },
  {
    name: 'implement',
    description:
      'Executes the supplied plan, including UI edits, and self-tests against acceptance criteria. Returns key diffs and evidence.',
    get prompt() {
      return agentPromptText('implement');
    },
    source: 'builtin',
    omitClaudeMd: false,
    omitGitStatus: false,
  },
  {
    name: 'ui-review',
    description:
      'Read-only visual review in a fresh conversation: given a target description, overview sheet path and quality checklist, reports target verdict, top 3 gaps and broken issues. Optional before delivering a major redesign. Does not take screenshots, read the implementation or fix anything.',
    get prompt() {
      return agentPromptText('ui-review');
    },
    source: 'builtin',
    omitClaudeMd: true,
    omitGitStatus: true,
  },
];

const BUILTIN_NAMES = new Set(BUILTIN_AGENTS.map((a) => a.name));

/** 内置的只读智能体（Explore / Plan / research / ui-review）；同名磁盘自定义定义视为可写 */
export function isReadOnlyAgent(a: DelegateAgent): boolean {
  return a.source === 'builtin' && (a.name === 'Explore' || a.name === 'Plan' || a.name === 'research' || a.name === 'ui-review');
}

/** 不改代码的内置角色（只读 + verify），不算并行写冲突的写入方 */
export function isNonWritingAgent(a: DelegateAgent): boolean {
  return isReadOnlyAgent(a) || (a.source === 'builtin' && a.name === 'verify');
}

/** 调度与恢复复核同一角色资格，不能用历史占位角色或机器名获得执行权。 */
export function permittedAgent(agent: DelegateAgent, readOnly?: boolean): boolean {
  return (!readOnly || isNonWritingAgent(agent)) && !agent.remote && !agent.requiredCapabilities?.length;
}

export function toSubagentTypeInfo(a: DelegateAgent): SubagentTypeInfo {
  return {
    name: a.name,
    description: a.description,
    source: a.source,
    ...(isReadOnlyAgent(a) ? { readOnly: true } : {}),
    ...(a.model ? { model: a.model } : {}),
    ...(a.effort ? { effort: a.effort } : {}),
  };
}

function unquote(s: string): string {
  return s.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
}

/** 解析 frontmatter 里的工具列表：支持逗号分隔、内联数组 [A, B] 和多行 YAML 列表 */
function parseFrontmatterList(head: string, key: string): string[] | undefined {
  const lines = head.split(/\r?\n/);
  const re = new RegExp(`^${key}\\s*:(.*)$`);
  const idx = lines.findIndex((l) => re.test(l));
  if (idx < 0) return undefined;
  const rest = re.exec(lines[idx]!)![1]!.trim();
  if (rest) {
    if (rest.startsWith('[') && rest.endsWith(']')) {
      const inner = rest.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(',').map(unquote).filter(Boolean);
    }
    const u = unquote(rest);
    if (!u) return [];
    return u.split(',').map(unquote).filter(Boolean);
  }
  const items: string[] = [];
  for (const l of lines.slice(idx + 1)) {
    if (l.trim() && !/^\s/.test(l)) break;
    const m = /^\s*-\s+(.+)$/.exec(l);
    if (m?.[1]) {
      const v = unquote(m[1]);
      if (v) items.push(v);
    }
  }
  return items.length ? items : undefined;
}

const AGENTS_CACHE_TTL_MS = 5_000;
const AGENTS_CACHE_MAX = 64;

function parseAgentEntry(
  fileName: string,
  text: string,
  prefix: string,
  source: Exclude<DelegateAgent['source'], 'builtin'>,
  out: Map<string, DelegateAgent>,
  filePath?: string,
): void {
  const { head, body } = splitFrontmatter(text);
  const description = frontmatterDescription(head);
  if (!description) return;
  const nameMatch = /^name\s*:\s*(.+)$/m.exec(head);
  const raw = unquote(nameMatch?.[1] ?? fileName.slice(0, -3));
  if (!raw) return;
  const name = prefix + raw;
  if (out.has(name)) return;
  const modelMatch = /^model\s*:\s*(.+)$/m.exec(head);
  const rawModel = modelMatch?.[1] ? unquote(modelMatch[1]) : '';
  const model = rawModel || undefined;
  const effortMatch = /^effort\s*:\s*(.+)$/m.exec(head);
  const rawEffort = effortMatch?.[1] ? unquote(effortMatch[1]) : '';
  const effort = EFFORT_SET.has(rawEffort) ? (rawEffort as Effort) : undefined;
  const deliverables = unquote(/^deliverables\s*:\s*(.+)$/m.exec(head)?.[1] ?? '');
  const requiredCapabilities = parseFrontmatterList(head, 'requiredCapabilities');
  const optionalCapabilities = parseFrontmatterList(head, 'optionalCapabilities');
  const tools = parseFrontmatterList(head, 'tools');
  const disallowedTools = parseFrontmatterList(head, 'disallowedTools');
  const skills = parseFrontmatterList(head, 'skills');
  const omitMatch = /^omitClaudeMd\s*:\s*(.+)$/m.exec(head);
  const omitClaudeMd = omitMatch?.[1] ? unquote(omitMatch[1]) === 'true' : false;
  out.set(name, {
    name,
    description,
    ...(deliverables ? { deliverables } : {}),
    ...(requiredCapabilities?.length ? { requiredCapabilities } : {}),
    ...(optionalCapabilities?.length ? { optionalCapabilities } : {}),
    prompt: body.trim() ? body : EMPTY_BODY_FALLBACK,
    source,
    ...(filePath ? { path: filePath } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(disallowedTools?.length ? { disallowedTools } : {}),
    ...(skills?.length ? { skills } : {}),
    omitClaudeMd,
    omitGitStatus: false,
  });
}

function scanAgentsDir(
  root: string,
  prefix: string,
  source: Exclude<DelegateAgent['source'], 'builtin'>,
  out: Map<string, DelegateAgent>,
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.name.endsWith('.md') || e.name.startsWith('.')) continue;
    const file = path.join(root, e.name);
    let text: string;
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > MAX_AGENT_FILE_BYTES) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    parseAgentEntry(e.name, text, prefix, source, out, file);
  }
}

async function scanAgentsDirAsync(
  root: string,
  prefix: string,
  source: Exclude<DelegateAgent['source'], 'builtin'>,
  out: Map<string, DelegateAgent>,
): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  const mdEntries = entries.filter((e) => e.name.endsWith('.md') && !e.name.startsWith('.'));
  if (!mdEntries.length) return;
  const loaded = await Promise.all(
    mdEntries.map(async (e) => {
      const file = path.join(root, e.name);
      try {
        const st = await fs.promises.stat(file);
        if (!st.isFile() || st.size > MAX_AGENT_FILE_BYTES) return null;
        const text = await fs.promises.readFile(file, 'utf8');
        return { name: e.name, text, file };
      } catch {
        return null;
      }
    }),
  );
  // 保持目录顺序插入，同名先到先得
  for (const item of loaded) {
    if (item) parseAgentEntry(item.name, item.text, prefix, source, out, item.file);
  }
}

function scanDiskAgents(configDir: string, cwd: string): Map<string, DelegateAgent> {
  const out = new Map<string, DelegateAgent>();
  if (cwd) scanAgentsDir(path.join(cwd, '.claude', 'agents'), '', 'projectSettings', out);
  if (!configDir) return out;
  scanAgentsDir(path.join(configDir, 'agents'), '', 'userSettings', out);
  let json: { plugins?: Record<string, { installPath?: unknown }[]> } = {};
  try {
    json = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'));
  } catch {
    /* 没装插件 */
  }
  for (const [key, installs] of Object.entries(json.plugins ?? {})) {
    const plugin = key.split('@')[0] ?? '';
    if (!plugin || !Array.isArray(installs)) continue;
    for (const inst of installs) {
      if (typeof inst?.installPath === 'string') {
        scanAgentsDir(path.join(inst.installPath, 'agents'), `${plugin}:`, 'plugin', out);
      }
    }
  }
  return out;
}

async function scanDiskAgentsAsync(configDir: string, cwd: string): Promise<Map<string, DelegateAgent>> {
  const out = new Map<string, DelegateAgent>();
  // 项目 > 用户 > 插件；分别并发读取目录内容后再按优先级合并，不阻塞事件循环
  const projectMap = new Map<string, DelegateAgent>();
  const userMap = new Map<string, DelegateAgent>();
  const pluginDirs: Array<{ dir: string; prefix: string }> = [];

  await Promise.all([
    cwd ? scanAgentsDirAsync(path.join(cwd, '.claude', 'agents'), '', 'projectSettings', projectMap) : Promise.resolve(),
    configDir ? scanAgentsDirAsync(path.join(configDir, 'agents'), '', 'userSettings', userMap) : Promise.resolve(),
    (async () => {
      if (!configDir) return;
      try {
        const raw = await fs.promises.readFile(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8');
        const json = JSON.parse(raw) as { plugins?: Record<string, { installPath?: unknown }[]> };
        for (const [key, installs] of Object.entries(json.plugins ?? {})) {
          const plugin = key.split('@')[0] ?? '';
          if (!plugin || !Array.isArray(installs)) continue;
          for (const inst of installs) {
            if (typeof inst?.installPath === 'string') {
              pluginDirs.push({ dir: path.join(inst.installPath, 'agents'), prefix: `${plugin}:` });
            }
          }
        }
      } catch {
        /* 没装插件 */
      }
    })(),
  ]);

  const pluginMaps = await Promise.all(
    pluginDirs.map(async ({ dir, prefix }) => {
      const m = new Map<string, DelegateAgent>();
      await scanAgentsDirAsync(dir, prefix, 'plugin', m);
      return m;
    }),
  );

  for (const m of [projectMap, userMap, ...pluginMaps]) {
    for (const [k, v] of m) {
      if (!out.has(k)) out.set(k, v);
    }
  }
  return out;
}

interface DiskAgentsCacheEntry {
  at: number;
  map: Map<string, DelegateAgent>;
  refreshing: Promise<Map<string, DelegateAgent>> | null;
}

const diskAgentsCache = new Map<string, DiskAgentsCacheEntry>();
const diskAgentsInflight = new Map<string, Promise<Map<string, DelegateAgent>>>();

function setAgentsCache(key: string, entry: DiskAgentsCacheEntry): void {
  diskAgentsCache.delete(key);
  diskAgentsCache.set(key, entry);
  if (diskAgentsCache.size > AGENTS_CACHE_MAX) {
    const oldest = diskAgentsCache.keys().next().value;
    if (oldest !== undefined) diskAgentsCache.delete(oldest);
  }
}

export function clearAgentsCache(): void {
  diskAgentsCache.clear();
  diskAgentsInflight.clear();
}

export async function waitForAgentsRefresh(): Promise<void> {
  const pending: Promise<unknown>[] = [...diskAgentsInflight.values()];
  for (const e of diskAgentsCache.values()) {
    if (e.refreshing) pending.push(e.refreshing);
  }
  if (pending.length) await Promise.allSettled(pending);
}

async function getDiskAgentsAsync(
  configDir: string,
  cwd: string,
  opts: { ttlMs?: number; now?: () => number } = {},
): Promise<Map<string, DelegateAgent>> {
  const ttlMs = opts.ttlMs ?? AGENTS_CACHE_TTL_MS;
  const now = opts.now ?? Date.now;
  const key = `${configDir}\0${cwd}`;
  const hit = diskAgentsCache.get(key);
  if (hit) {
    if (now() - hit.at < ttlMs) return hit.map;
    // 过期：stale-while-revalidate，先返回缓存，后台异步刷新（并发去重）
    if (!hit.refreshing) {
      const p = scanDiskAgentsAsync(configDir, cwd)
        .then((map) => {
          setAgentsCache(key, { at: now(), map, refreshing: null });
          return map;
        })
        .catch(() => {
          hit.refreshing = null;
          return hit.map;
        });
      hit.refreshing = p;
    }
    return hit.map;
  }
  const existing = diskAgentsInflight.get(key);
  if (existing) return existing;
  const p = scanDiskAgentsAsync(configDir, cwd)
    .then((map) => {
      setAgentsCache(key, { at: now(), map, refreshing: null });
      return map;
    })
    .finally(() => {
      if (diskAgentsInflight.get(key) === p) diskAgentsInflight.delete(key);
    });
  diskAgentsInflight.set(key, p);
  return p;
}

function mergeBuiltinAndDisk(disk: Map<string, DelegateAgent>): DelegateAgent[] {
  const out: DelegateAgent[] = [];
  for (const b of BUILTIN_AGENTS) {
    out.push(disk.get(b.name) ?? b);
  }
  for (const a of disk.values()) {
    if (BUILTIN_NAMES.has(a.name)) continue;
    out.push(a);
  }
  return out;
}

let remoteAgentsProvider: (() => DelegateAgent[]) | null = null;

/** 注册动态远端代理提供方（如 CollabPeers）；传 null 清除 */
export function setRemoteAgentsProvider(fn: (() => DelegateAgent[]) | null): void {
  remoteAgentsProvider = fn;
}

function appendRemoteAgents(base: DelegateAgent[]): DelegateAgent[] {
  if (!remoteAgentsProvider) return base;
  let extra: DelegateAgent[];
  try {
    extra = remoteAgentsProvider();
  } catch {
    return base;
  }
  if (!extra.length) return base;
  const seen = new Set(base.map((a) => a.name));
  const out = [...base];
  for (const a of extra) {
    if (!a.name || seen.has(a.name)) continue;
    seen.add(a.name);
    out.push(a);
  }
  return out;
}

/** 列出全部代理类型（含已关闭的）：内置（被磁盘同名覆盖则用磁盘的）+ 磁盘自定义 + 动态远端机器 */
export function listAllAgents(scope: Omit<AgentScope, 'disabled'>): DelegateAgent[] {
  return appendRemoteAgents(mergeBuiltinAndDisk(scanDiskAgents(scope.configDir, scope.cwd)));
}

/** 仅列出本地（内置 + 磁盘自定义）代理类型名，不含动态注入的远端机器代理（供机器发现判断重名，避免循环依赖） */
export function listLocalAgentNames(scope: Omit<AgentScope, 'disabled'>): string[] {
  return mergeBuiltinAndDisk(scanDiskAgents(scope.configDir, scope.cwd)).map((a) => a.name);
}

/** 异步列出全部代理类型（带短 TTL + stale-while-revalidate 缓存，HTTP 请求路径使用） */
export async function listAllAgentsAsync(
  scope: Omit<AgentScope, 'disabled'>,
  opts?: { ttlMs?: number; now?: () => number },
): Promise<DelegateAgent[]> {
  const disk = await getDiskAgentsAsync(scope.configDir, scope.cwd, opts);
  return appendRemoteAgents(mergeBuiltinAndDisk(disk));
}

export function listAgents(scope: AgentScope): DelegateAgent[] {
  const disabled = new Set(scope.disabled);
  return listAllAgents(scope).filter((a) => !disabled.has(a.name));
}

/** Only the host knows which combinations are authorized. Machine routing aliases are not roles. */
export function agentRoles(agents: readonly DelegateAgent[]): DelegateAgent[] {
  const roles = new Map<string, DelegateAgent>();
  for (const agent of agents) {
    if (!agent.remote && agent.name.trim() && !roles.has(agent.name)) roles.set(agent.name, agent);
  }
  return [...roles.keys()].sort().map(name => roles.get(name)!);
}

export function roleFacts(agent: DelegateAgent): string {
  return [
    collapseDesc(agent.description),
    agent.deliverables && `Deliverables: ${collapseDesc(agent.deliverables)}`,
    agent.requiredCapabilities?.length && `Requires: ${agent.requiredCapabilities.join(', ')}`,
    agent.optionalCapabilities?.length && `Optional if available: ${agent.optionalCapabilities.join(', ')}`,
    agent.tools?.length && `Tool scope (subject to authorization): ${agent.tools.join(', ')}`,
    agent.disallowedTools?.length && `Prohibited: ${agent.disallowedTools.join(', ')}`,
  ].filter(Boolean).join(' ');
}

function collapseDesc(desc: string): string {
  const one = desc.replace(/\s+/g, ' ').trim();
  return one.length > MAX_DESC_CHARS ? one.slice(0, MAX_DESC_CHARS - 1) + '…' : one;
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n]!;
}

export function resolveAgent(scope: AgentScope, name: string | undefined): DelegateAgent | { error: string } {
  const agents = listAgents(scope);
  const target = name?.trim() ?? '';
  if (!target) {
    return { error: `agent is required for a new task. Available agents:\n${formatAgentList(agents)}` };
  }
  const exact = agents.find((a) => a.name === target);
  if (exact) return exact;
  const lower = target.toLowerCase();
  const ci = agents.find((a) => a.name.toLowerCase() === lower);
  if (ci) return ci;
  // 远端机器代理改名为 remote-<机器名> 后，也允许直接填机器名
  const byMachine = agents.find((a) => a.remote?.machine.toLowerCase() === lower);
  if (byMachine) return byMachine;
  // 用户停用的：说清楚是停用，免得模型以为名字写错去试别的写法
  const off = scope.disabled.find((n) => n.toLowerCase() === lower);
  if (off) return { error: `Agent "${off}" is turned off in settings. Do not dispatch to disabled agents. Report the blocker if a required capability is unavailable.` };

  const ranked = [...agents]
    .map((a) => {
      const al = a.name.toLowerCase();
      const sub = al.includes(lower) || lower.includes(al) ? 0 : 1;
      const dist = editDistance(lower, al);
      return { a, sub, dist };
    })
    .sort((x, y) => x.sub - y.sub || x.dist - y.dist)
    .slice(0, 3)
    .map((x) => `- ${x.a.name}: ${collapseDesc(x.a.description)}`);

  const closest = ranked.length ? ` Closest:\n${ranked.join('\n')}\n` : ' ';
  return { error: `Unknown agent "${target}".${closest}Call AgentList for the full list.` };
}

export function formatAgentList(agents: DelegateAgent[], query?: string, details?: (agent: DelegateAgent) => string): string {
  const q = query?.trim() ?? '';
  let list = agents;
  if (q) {
    const ql = q.toLowerCase();
    list = agents.filter((a) => a.name.toLowerCase().includes(ql) || a.description.toLowerCase().includes(ql));
    if (list.length === 0) {
      const names = agents.map((a) => a.name).join(', ');
      return `No agents matching "${q}". Available: ${names || '(none)'}`;
    }
  }
  if (list.length === 0) return '(no agents available)';
  return list.map((a) => `- ${roleDescription(a, 'main')}${details?.(a) ?? ''}`).join('\n');
}

function roleDescription(agent: DelegateAgent, audience: 'main' | 'child') {
  const summary = roleFacts(agent);
  return summary ? eventText('roles/description', 'role', audience, { 'fact:name': agent.name, 'fact:summary': summary }) : `${agent.name}: `;
}

/** evolveCli：自我优化开启且包装脚本已生成时传入，末尾追加「问题上报」段（见 execIssueText）；backend 仅面板预览时传入（如 'agy'） */
export function agentPromptSegments(agent: DelegateAgent, evolveCli?: string | null, backend?: string): PromptSegment[] {
  const agentSource =
    agent.source === 'builtin'
      ? { kind: 'factory' as const, ref: `delegate/prompts/agents/${agent.name}.md` }
      : { kind: 'user' as const, ref: agent.path ?? agent.name };
  return assembleDelegatePrompt({
    agentName: agent.name,
    agentPrompt: agent.prompt.trim() ? eventText('roles/assignment', 'role', 'child', {
      'fact:description': roleDescription(agent, 'child'), 'fact:body': agent.prompt,
    }) : roleDescription(agent, 'child'),
    agentSource,
    notes: systemNotesText(),
    global: readGlobalInjection('sub'),
    report: evolveCli ? execIssueText('sub', evolveCli) : '',
    ...(backend ? { backend } : {}),
  });
}

/** evolveCli：自我优化开启且包装脚本已生成时传入，末尾追加「问题上报」段（见 execIssueText） */
export function agentSystemPrompt(agent: DelegateAgent, evolveCli?: string | null): string {
  return joinPromptSegments(agentPromptSegments(agent, evolveCli));
}
