// get_context_usage 响应 -> 前端的 ContextUsage（换算规则见 shared/src/protocol.ts 与 spike/FINDINGS2.md B1 §4）。
// skills / mcpServers 另外合并 system/init 的 skills、get_settings 的 effective.skillOverrides 与 mcp_status。
import { SESSION_SEND_TOOL } from './collab/sessionMsg.js';
import { CONFIRM_INTENT_TOOL, DELEGATE_AUX_TOOL_NAMES, DELEGATE_TOOL_NAME, DELEGATE_TOOLS, MCP_SERVER, RECORD_DECISION_TOOL, REQUEST_COMPACTION_TOOL } from './delegate/mcp.js';
import type { DiskSkill } from './skillsDisk.js';
import { engineToolLoad, type EngineExposure } from './engine/kit/catalog.js';
import type { EngineId } from './engine/types.js';
import { allocateLargestRemainder, classifyTools, STATIC_DEFERRED_TOOLS, type TranscriptToolState, weightOfTool } from './toolLoad.js';
import { compareSkills, correctAgentTokens, isCosyeeSkill, skillBase, type ContextMcpServer, type ContextSkill, type ContextUsage, type SkillMode, type SubagentMode, type ToolLoadEntry, type ToolLoadSource, type ToolTokenEntry } from '@cosyee/shared';

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const SKILL_NAME_RE = /^[A-Za-z0-9._:@+/-]{1,200}$/;
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export interface ContextExtra {
  /** 最近一次 system/init 的 skills（带插件前缀；不含已关闭的） */
  initSkills?: string[] | null;
  /** get_settings 的 effective.skillOverrides（用户设置与 Cosyee 下发的合并结果） */
  overrides?: Record<string, unknown> | null;
  /** Cosyee 自己保存的 skill 状态；已关闭的 skill 不在 init 里，靠它留在列表上 */
  cosyeeOverrides?: Record<string, SkillMode> | null;
  /** 磁盘扫描到的全部 skill（含没加载 / 已关闭的）：保证它们都列在面板上，并标出哪些能移除 */
  diskSkills?: DiskSkill[] | null;
  /** 云端同步到磁盘的 skill 名（只用于判断能否打开文件位置，不额外增行也不影响可移除性） */
  syncedSkills?: ReadonlySet<string> | null;
  /** 刚被移除或被服务端固定隐藏的 skill 名（带插件前缀时，若磁盘无同名自建 skill，也会一并藏掉同名裸名遗留键） */
  hidden?: string[] | null;
  /** 被内置 skill 整合、按短名（skillBase）整组隐藏的非 cosyee: skill */
  hiddenBases?: string[] | null;
  /** 新出现（不在基线、用户也没设过）的外部 skill 名：面板上标「新」 */
  newSkills?: ReadonlySet<string> | null;
  /** mcp_status 的响应 */
  mcpStatus?: Raw | null;
  /** Cosyee 保存的已停用内置工具 */
  disabledTools?: string[] | null;
  /** Cosyee 保存的已关闭智能体（按模式分开） */
  disabledAgents?: Record<SubagentMode, readonly string[]> | null;
  /** 本会话当前运行模式下实际生效的已关闭智能体名单（用于修正 Custom agents 统计；缺省时回退到 disabledAgents 对应模式） */
  sessionDisabledAgents?: readonly string[] | null;
  /** Cosyee 保存的「原生子代理」开关 */
  nativeAgents?: boolean | null;
  /** 内置工具名（init.tools 去掉 mcp__ 工具） */
  tools?: string[] | null;
  /** 斜杠命令名（system/init 的 slash_commands 或 initialize 的 commands） */
  slashCommands?: string[] | null;
  /** Cosyee 保存的自动压缩窗口（null = 不覆盖） */
  compactWindow?: number | null;
  /** 闲置预压缩设置（全局） */
  idleCompact?: { enabled: boolean; minTokens: number } | null;
  /** skill 名 → 描述原文（键为完整名或去掉插件前缀的名字） */
  skillDescriptions?: ReadonlyMap<string, string> | null;
  /** 智能体名 → 描述原文 */
  agentDescriptions?: ReadonlyMap<string, string> | null;
  engine?: EngineId;
  exposure?: EngineExposure;
  /** 本会话记录解析出的工具加载状态（常驻/懒加载/已加载/实时权重） */
  sessionToolLoad?: TranscriptToolState | null;
  /** state.json 缓存的上次观测到的懒加载工具名单（兜底用） */
  cachedDeferredTools?: readonly string[] | null;
  /** 本会话运行中被停用、但定义仍在 wire 上占上下文的工具名（实时生效后、重建进程前） */
  liveDisabled?: readonly string[] | null;
  /** 等下一次压缩完成、会话空闲时重建进程以释放被停用工具的占用 */
  resetPending?: boolean | null;
  /** 本会话早先学到的单工具精确 token 数（用于补回运行中停用后 CLI 漏计的常驻 MCP 工具） */
  learnedToolTokens?: ReadonlyMap<string, number> | null;
}

/** 描述原文的长度上限（防止异常大的 frontmatter 撑大每次下发的上下文数据） */
export const DESC_MAX = 4000;
const clip = (s: string): string => (s.length > DESC_MAX ? `${s.slice(0, DESC_MAX)}…` : s);

export { skillBase };

/** CLI 拼 MCP 工具名时对服务器名的规范化（mcp__<server>__<tool>） */
export const normMcpName = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, '_');

const toMode = (v: unknown): SkillMode | null =>
  v === 'off' ? 'off' : v === 'user-invocable-only' ? 'user-invocable-only' : v === 'on' || v === 'name-only' ? 'on' : null;

function buildSkills(raw: Raw, extra: ContextExtra): ContextSkill[] {
  const fm: Raw[] = Array.isArray(raw.skills?.skillFrontmatter) ? raw.skills.skillFrontmatter : [];
  const overrides: Record<string, unknown> = {
    ...(extra.overrides && typeof extra.overrides === 'object' ? extra.overrides : {}),
    ...(extra.cosyeeOverrides ?? {}),
  };
  const modeOf = (name: string): SkillMode => toMode(overrides[name]) ?? toMode(overrides[skillBase(name)]) ?? 'on';

  const descOf = (name: string): { description?: string } => {
    const d = extra.skillDescriptions?.get(name) ?? extra.skillDescriptions?.get(skillBase(name));
    return d ? { description: clip(d) } : {};
  };
  const hidden = new Set(extra.hidden ?? []);
  const hiddenBases = new Set(extra.hiddenBases ?? []);
  const hiddenPrefixedBases = new Set<string>();
  for (const h of hidden) if (h.includes(':')) hiddenPrefixedBases.add(skillBase(h));
  const disk = new Map((extra.diskSkills ?? []).map((d) => [d.name, d]));
  const synced = extra.syncedSkills ?? null;
  const isHidden = (name: string): boolean => {
    if (isCosyeeSkill(name)) return false;
    if (hidden.has(name) || hiddenBases.has(skillBase(name))) return true;
    if (!name.includes(':') && hiddenPrefixedBases.has(name) && !disk.has(name)) return true;
    return false;
  };
  const out: ContextSkill[] = [];
  const seen = new Set<string>();
  const used = new Set<number>();
  const push = (name: string, f: Raw | null): void => {
    if (!name || seen.has(name) || isHidden(name)) return;
    seen.add(name);
    const mode = modeOf(name);
    out.push({
      name,
      mode,
      tokens: f && mode === 'on' ? num(f.tokens) : null,
      source: typeof f?.source === 'string' ? f.source : (disk.get(name)?.source ?? (name.includes(':') ? 'plugin' : null)),
      ...(extra.diskSkills ? { removable: disk.get(name)?.removable === true, onDisk: disk.has(name) || !!synced?.has(name) } : {}),
      ...descOf(name),
      ...(extra.newSkills?.has(name) ? { isNew: true } : {}),
    });
  };
  const findFm = (name: string): Raw | null => {
    const base = skillBase(name);
    const i = fm.findIndex((f, k) => !used.has(k) && (f.name === name || f.name === base));
    if (i < 0) return null;
    used.add(i);
    return fm[i]!;
  };

  // 先 init 里的（带前缀的全名），再 Cosyee 设过状态的（已关闭的不在 init 里），各自按 base 名匹配 frontmatter 取 token
  for (const n of extra.initSkills ?? []) if (typeof n === 'string' && !isHidden(n)) push(n, findFm(n));
  const cosyeeKeys = Object.keys(extra.cosyeeOverrides ?? {});
  const prefixedBases = new Set<string>();
  for (const n of extra.initSkills ?? []) if (typeof n === 'string' && n.includes(':') && !isHidden(n)) prefixedBases.add(skillBase(n));
  for (const n of cosyeeKeys) if (n.includes(':') && !isHidden(n)) prefixedBases.add(skillBase(n));
  for (const n of cosyeeKeys) {
    if (seen.has(n) || isHidden(n)) continue;
    // 裸名已有带插件前缀的同名 skill 时，不作为独立条目列出（modeOf 仍会回退读取它的设置）
    if (!n.includes(':') && prefixedBases.has(n)) continue;
    const f = findFm(n);
    // 设成「开」却既不在 init 也不在 frontmatter：多半已被删掉，不再列出
    // 但 init 数据还没到（initSkills 为 null）时不能下此结论，保留以免误漏
    if (!f && modeOf(n) === 'on' && extra.initSkills !== null) continue;
    push(n, f);
  }
  fm.forEach((f, k) => {
    if (used.has(k) || typeof f.name !== 'string') return;
    used.add(k);
    push(f.name, f);
  });
  // 磁盘上有、但没加载（已关闭、或本会话还没启动过）的 skill
  for (const d of extra.diskSkills ?? []) if (!isHidden(d.name)) push(d.name, findFm(d.name));
  // settings.json 里设成「手动 / 关」、但上面都没找到的（例如别的项目 / 已卸载的插件留下的条目）
  const seenBase = new Set(out.map((s) => skillBase(s.name)));
  for (const [k, v] of Object.entries(extra.overrides ?? {})) {
    const m = toMode(v);
    if (m && m !== 'on' && SKILL_NAME_RE.test(k) && !seen.has(k) && !seenBase.has(skillBase(k))) push(k, null);
  }
  // 内置组（cosyee: 前缀）置顶，组内按开 → 手动 → 关，再按短名与全名排序
  return out.sort(compareSkills);
}

function buildMcpServers(mcpTools: { name: string; server: string; tokens: number }[], status: Raw | null | undefined): ContextMcpServer[] {
  const tokenOf = new Map(mcpTools.map((t) => [t.name, t.tokens]));
  const list: Raw[] | null = Array.isArray(status?.mcpServers) ? status!.mcpServers : null;

  if (!list) {
    const by = new Map<string, ContextMcpServer>();
    for (const t of mcpTools) {
      let s = by.get(t.server);
      if (!s) by.set(t.server, (s = { name: t.server, status: 'unknown', tokens: 0, tools: [] }));
      const prefix = `mcp__${t.server}__`;
      s.tools.push({ name: t.name.startsWith(prefix) ? t.name.slice(prefix.length) : t.name, tokens: t.tokens });
      s.tokens += t.tokens;
    }
    return [...by.values()];
  }

  return list
    .filter((s) => typeof s?.name === 'string')
    .map((s) => {
      const norm = normMcpName(s.name);
      const prefix = `mcp__${norm}__`;
      const tools: ContextMcpServer['tools'] = [];
      const names = new Set<string>();
      for (const t of Array.isArray(s.tools) ? (s.tools as Raw[]) : []) {
        const raw = typeof t === 'string' ? t : typeof t?.name === 'string' ? t.name : null;
        if (!raw) continue;
        const full = raw.startsWith('mcp__') ? raw : prefix + raw;
        const short = full.startsWith(prefix) ? full.slice(prefix.length) : raw;
        if (names.has(short)) continue;
        names.add(short);
        const desc = typeof t === 'object' && typeof t?.description === 'string' ? t.description.trim() : '';
        tools.push({ name: short, tokens: tokenOf.get(full) ?? null, ...(desc ? { description: clip(desc) } : {}) });
      }
      // mcp_status 没列出、但上下文里有的工具
      for (const t of mcpTools) {
        if (t.server !== norm) continue;
        const short = t.name.startsWith(prefix) ? t.name.slice(prefix.length) : t.name;
        if (names.has(short)) continue;
        names.add(short);
        tools.push({ name: short, tokens: t.tokens });
      }
      return {
        name: s.name as string,
        status: typeof s.status === 'string' ? s.status : 'unknown',
        tokens: tools.reduce((a, t) => a + (t.tokens ?? 0), 0),
        tools,
      };
    });
}

/** Cosyee 自带 MCP 工具的定义原文（描述 + 参数 schema）：就是注册给 CLI 的那份，mcp_status 不带描述时用它 */
const COSYEE_DEFS = new Map(
  [...DELEGATE_TOOLS, REQUEST_COMPACTION_TOOL, SESSION_SEND_TOOL, CONFIRM_INTENT_TOOL, RECORD_DECISION_TOOL].map((t) => [t.name, `${t.description}

input_schema: ${JSON.stringify(t.inputSchema, null, 2)}`]),
);

function withCosyeeDefs(servers: ContextMcpServer[]): ContextMcpServer[] {
  return servers.map((s) =>
    s.name !== MCP_SERVER
      ? s
      : { ...s, tools: s.tools.map((t) => (t.description || !COSYEE_DEFS.has(t.name) ? t : { ...t, description: COSYEE_DEFS.get(t.name)! })) },
  );
}

function mcpServerOf(toolName: string): string {
  if (!toolName.startsWith('mcp__')) return '';
  const rest = toolName.slice(5);
  const idx = rest.indexOf('__');
  return idx > 0 ? rest.slice(0, idx) : '';
}

/** 不下发 path 等本机路径字段，只取名字与 token 数。 */
export function toContextUsage(raw: Raw, at: number = Date.now(), extra: ContextExtra = {}): ContextUsage {
  const max = num(raw.maxTokens);
  const rawUsed = num(raw.totalTokens);
  const cats: Raw[] = Array.isArray(raw.categories) ? raw.categories : [];

  const liveDisabledList: string[] = [];
  const seenLiveDisabled = new Set<string>();
  for (const n of extra.liveDisabled ?? []) {
    if (typeof n === 'string' && n && !seenLiveDisabled.has(n)) {
      seenLiveDisabled.add(n);
      liveDisabledList.push(n);
    }
  }
  const liveDisabledSet = new Set<string>(liveDisabledList);
  if (liveDisabledSet.has(DELEGATE_TOOL_NAME)) {
    for (const aux of DELEGATE_AUX_TOOL_NAMES) liveDisabledSet.add(aux);
  }

  const categories: ContextUsage['categories'] = cats
    .filter((c) => c.kind === 'used' || c.kind === 'buffer' || c.kind === 'free')
    .map((c) => ({
      name: String(c.name ?? ''),
      tokens: num(c.tokens),
      percent: max > 0 ? (num(c.tokens) / max) * 100 : null,
      ...(typeof c.color === 'string' ? { color: c.color } : {}),
    }));

  const deferred = cats
    .filter((c) => c.kind === 'deferred')
    .map((c) => ({ name: String(c.name ?? ''), tokens: num(c.tokens) }));

  const rawMcpTools: Raw[] = Array.isArray(raw.mcpTools) ? (raw.mcpTools as Raw[]) : [];
  const mcpTools = rawMcpTools.map((t) => ({
    name: String(t.name ?? ''),
    server: String(t.serverName ?? t.server ?? ''),
    tokens: num(t.tokens),
  }));

  // CLI 把 Cosyee 内置服务器（cosyee）的工具 token 算进 MCP tools / MCP tools (deferred)，
  // 界面上它们属于自带工具而非 MCP：把这部分 token 挪回 System tools / System tools (deferred)，保持总和不变。
  let cosyeeResident = 0;
  let cosyeeDeferred = 0;
  const cosyeeMcpTokens = new Map<string, { tokens: number; isLoaded: boolean }>();
  for (const t of rawMcpTools) {
    if (String(t.serverName ?? t.server ?? '') !== MCP_SERVER) continue;
    const name = String(t.name ?? '');
    const tok = Math.max(0, num(t.tokens));
    const isLoaded = t.isLoaded !== false;
    if (name) cosyeeMcpTokens.set(name, { tokens: tok, isLoaded });
    if (!isLoaded) cosyeeDeferred += tok;
    else cosyeeResident += tok;
  }
  let movedCosyeeResident = 0;
  let movedCosyeeDeferred = 0;
  if (cosyeeResident > 0) {
    const srcIdx = categories.findIndex((c) => c.name === 'MCP tools');
    if (srcIdx >= 0 && categories[srcIdx]!.tokens > 0) {
      const src = categories[srcIdx]!;
      const move = Math.min(cosyeeResident, src.tokens);
      movedCosyeeResident = move;
      src.tokens -= move;
      src.percent = max > 0 ? (src.tokens / max) * 100 : null;
      const dst = categories.find((c) => c.name === 'System tools');
      if (dst) {
        dst.tokens += move;
        dst.percent = max > 0 ? (dst.tokens / max) * 100 : null;
        if (src.tokens <= 0) categories.splice(srcIdx, 1);
      } else {
        const created: ContextUsage['categories'][number] = {
          name: 'System tools',
          tokens: move,
          percent: max > 0 ? (move / max) * 100 : null,
          ...(src.color ? { color: src.color } : {}),
        };
        categories.splice(srcIdx, src.tokens <= 0 ? 1 : 0, created);
      }
    }
  }
  if (cosyeeDeferred > 0) {
    const srcIdx = deferred.findIndex((d) => d.name === 'MCP tools (deferred)');
    if (srcIdx >= 0 && deferred[srcIdx]!.tokens > 0) {
      const src = deferred[srcIdx]!;
      const move = Math.min(cosyeeDeferred, src.tokens);
      movedCosyeeDeferred = move;
      src.tokens -= move;
      const dst = deferred.find((d) => d.name === 'System tools (deferred)');
      if (dst) {
        dst.tokens += move;
        if (src.tokens <= 0) deferred.splice(srcIdx, 1);
      } else {
        const created = { name: 'System tools (deferred)', tokens: move };
        deferred.splice(srcIdx, src.tokens <= 0 ? 1 : 0, created);
      }
    }
  }

  // 运行中被 deny 的常驻（alwaysLoad）MCP 工具仍留在 wire 上占上下文，但 CLI 的 get_context_usage 会把它从 MCP 计数里丢掉；
  // 若本会话早先学到过它的 token 数且 CLI 此次未再上报，则补回 usedTokens、对应分类与 toolTokens（标 inactive: true）。
  const reportedMcpNames = new Set(mcpTools.map((t) => t.name));
  const cachedDefSet = new Set(extra.cachedDeferredTools ?? []);
  const isDeferredMcp = (name: string): boolean => {
    if (extra.engine && extra.engine !== 'claude')
      return engineToolLoad(extra.engine, [name], extra.exposure)[name]?.load === 'deferred';
    if (extra.sessionToolLoad?.seenDelta) {
      return extra.sessionToolLoad.deferred.has(name) && !extra.sessionToolLoad.loaded.has(name);
    }
    if (cachedDefSet.has(name)) return true;
    return STATIC_DEFERRED_TOOLS.has(name);
  };
  const addedBackMcp: { name: string; isCosyee: boolean; tokens: number }[] = [];
  let addedCosyeeResident = 0;
  let addedOtherMcp = 0;
  if (liveDisabledSet.size > 0 && extra.learnedToolTokens?.size) {
    for (const name of liveDisabledSet) {
      if (!name.startsWith('mcp__') || reportedMcpNames.has(name) || isDeferredMcp(name)) continue;
      const tok = num(extra.learnedToolTokens.get(name));
      if (tok <= 0) continue;
      const isCosyee = mcpServerOf(name) === MCP_SERVER;
      addedBackMcp.push({ name, isCosyee, tokens: tok });
      if (isCosyee) addedCosyeeResident += tok;
      else addedOtherMcp += tok;
    }
  }
  const addedBackTotal = addedCosyeeResident + addedOtherMcp;
  const used = rawUsed + addedBackTotal;
  if (addedBackTotal > 0) {
    const addToCategory = (catName: string, delta: number): void => {
      if (delta <= 0) return;
      const dst = categories.find((c) => c.name === catName);
      if (dst) {
        dst.tokens += delta;
        dst.percent = max > 0 ? (dst.tokens / max) * 100 : null;
        return;
      }
      const entry: ContextUsage['categories'][number] = {
        name: catName,
        tokens: delta,
        percent: max > 0 ? (delta / max) * 100 : null,
      };
      const tailIdx = categories.findIndex((c) => c.name === 'Autocompact buffer' || c.name === 'Free space');
      if (tailIdx >= 0) categories.splice(tailIdx, 0, entry);
      else categories.push(entry);
    };
    addToCategory('System tools', addedCosyeeResident);
    addToCategory('MCP tools', addedOtherMcp);
    const free = categories.find((c) => c.name === 'Free space');
    if (free) {
      free.tokens = Math.max(0, free.tokens - addedBackTotal);
      free.percent = max > 0 ? (free.tokens / max) * 100 : null;
    }
  }

  const agents = (Array.isArray(raw.agents) ? (raw.agents as Raw[]) : []).map((a) => ({
    name: String(a.agentType ?? a.name ?? ''),
    tokens: num(a.tokens),
  }));

  // 单个内置工具的占用：
  // 1. CLI 直接给了 systemTools / deferredBuiltinTools 时优先用精确值；
  // 2. 否则按加载分类（常驻 / 懒加载）+ 定义长度权重从「System tools」/「System tools (deferred)」合计分摊，
  //    Cosyee 自带 MCP 工具先扣除并保留精确值，其余内置工具标 estimated: true；
  //    运行中被停用但仍在 wire 上的工具仍参与分摊并标 inactive: true。
  const toolTokens: ToolTokenEntry[] = [];
  const seenTool = new Set<string>();
  const pushCliTools = (list: unknown, isDeferred: boolean): void => {
    for (const t of Array.isArray(list) ? (list as Raw[]) : []) {
      const name = typeof t?.name === 'string' ? t.name : '';
      if (!name || seenTool.has(name)) continue;
      seenTool.add(name);
      toolTokens.push({
        name,
        tokens: num(t.tokens),
        ...(isDeferred && t.isLoaded !== true ? { deferred: true as const } : {}),
        ...(liveDisabledSet.has(name) ? { inactive: true as const } : {}),
      });
    }
  };
  pushCliTools(raw.systemTools, false);
  pushCliTools(raw.deferredBuiltinTools, true);

  let toolLoad: Record<string, ToolLoadEntry> | undefined;
  let toolLoadSource: ToolLoadSource | undefined;
  const disabledSet = new Set(extra.disabledTools ?? []);
  const delegateDisabled = disabledSet.has(DELEGATE_TOOL_NAME);
  if (delegateDisabled) {
    for (const aux of DELEGATE_AUX_TOOL_NAMES) disabledSet.add(aux);
  }
  // 合并仍在 wire 上的工具：启用的内置工具、运行中被停用但未重建进程的内置工具、以及 raw.mcpTools / 补回的 cosyee 工具
  const onWireSet = new Set<string>();
  for (const n of extra.tools ?? []) if (!disabledSet.has(n) || liveDisabledSet.has(n)) onWireSet.add(n);
  for (const n of cosyeeMcpTokens.keys()) if (!disabledSet.has(n) || liveDisabledSet.has(n)) onWireSet.add(n);
  for (const n of liveDisabledSet) if (!n.startsWith('mcp__')) onWireSet.add(n);
  for (const t of addedBackMcp) if (t.isCosyee) onWireSet.add(t.name);
  const onWireTools = [...onWireSet];
  const trulyDisabled = [...disabledSet].filter((n) => !onWireSet.has(n));
  const hasToolList = onWireTools.length > 0 || trulyDisabled.length > 0;
  if (hasToolList) {
    const cosyeeLoadedMap = new Map<string, boolean>();
    for (const [k, v] of cosyeeMcpTokens) cosyeeLoadedMap.set(k, v.isLoaded);
    for (const t of addedBackMcp) if (t.isCosyee && !cosyeeLoadedMap.has(t.name)) cosyeeLoadedMap.set(t.name, true);
    const classified = extra.engine && extra.engine !== 'claude' ? {
      toolLoad: engineToolLoad(extra.engine, [...onWireTools, ...trulyDisabled], extra.exposure),
      source: 'static' as const,
    } : classifyTools({
      enabled: onWireTools,
      disabled: trulyDisabled,
      session: extra.sessionToolLoad,
      cachedDeferred: extra.cachedDeferredTools,
      cosyeeMcpLoaded: cosyeeLoadedMap,
    });
    toolLoad = classified.toolLoad;
    toolLoadSource = classified.source;

    if (toolTokens.length === 0) {
      // 先放 Cosyee 自带工具的精确值（含 delegate 及其辅助工具）
      for (const name of onWireTools) {
        const cm = cosyeeMcpTokens.get(name);
        if (!cm || seenTool.has(name)) continue;
        seenTool.add(name);
        const info = toolLoad[name];
        const isDef = info?.load === 'deferred';
        toolTokens.push({
          name,
          tokens: cm.tokens,
          ...(isDef ? { deferred: true as const } : {}),
          ...(isDef && info?.loaded ? { loaded: true as const } : {}),
          ...(liveDisabledSet.has(name) ? { inactive: true as const } : {}),
        });
      }
      for (const t of addedBackMcp) {
        if (!t.isCosyee || seenTool.has(t.name)) continue;
        seenTool.add(t.name);
        toolTokens.push({ name: t.name, tokens: t.tokens, inactive: true });
      }

      // 再按定义长度权重分摊内置工具（非 mcp__）
      const sysResCat = categories.find((c) => c.name === 'System tools');
      const sysDefCat = deferred.find((d) => d.name === 'System tools (deferred)');
      const runtimeWeights = extra.sessionToolLoad?.weights;

      const residentBuiltins: { name: string; weight: number }[] = [];
      const deferredBuiltins: { name: string; weight: number }[] = [];
      for (const name of onWireTools) {
        if (name.startsWith('mcp__') || seenTool.has(name)) continue;
        const info = toolLoad[name];
        if (info?.load === 'resident') residentBuiltins.push({ name, weight: weightOfTool(name, runtimeWeights) });
        else if (info?.load === 'deferred') deferredBuiltins.push({ name, weight: weightOfTool(name, runtimeWeights) });
      }

      if (sysResCat && residentBuiltins.length > 0) {
        const budget = Math.max(0, sysResCat.tokens - movedCosyeeResident - addedCosyeeResident);
        const alloc = allocateLargestRemainder(budget, residentBuiltins);
        for (const it of residentBuiltins) {
          seenTool.add(it.name);
          toolTokens.push({
            name: it.name,
            tokens: alloc.get(it.name) ?? 0,
            estimated: true,
            ...(liveDisabledSet.has(it.name) ? { inactive: true as const } : {}),
          });
        }
      }
      if (sysDefCat && deferredBuiltins.length > 0) {
        const budget = Math.max(0, sysDefCat.tokens - movedCosyeeDeferred);
        const alloc = allocateLargestRemainder(budget, deferredBuiltins);
        for (const it of deferredBuiltins) {
          seenTool.add(it.name);
          const info = toolLoad[it.name];
          toolTokens.push({
            name: it.name,
            tokens: alloc.get(it.name) ?? 0,
            deferred: true,
            estimated: true,
            ...(info?.loaded ? { loaded: true as const } : {}),
            ...(liveDisabledSet.has(it.name) ? { inactive: true as const } : {}),
          });
        }
      }
    }
  }

  for (const t of addedBackMcp) {
    if (seenTool.has(t.name)) continue;
    seenTool.add(t.name);
    toolTokens.push({ name: t.name, tokens: t.tokens, inactive: true });
  }

  const threshold = raw.autoCompactThreshold;
  const untilAutocompact =
    raw.isAutoCompactEnabled === false || typeof threshold !== 'number' ? null : Math.max(0, threshold - used);

  const usage: ContextUsage = {
    usedTokens: used,
    totalTokens: max,
    percent: addedBackTotal > 0 ? (max > 0 ? (used / max) * 100 : 0) : typeof raw.percentage === 'number' ? raw.percentage : max > 0 ? (used / max) * 100 : 0,
    categories,
    deferred,
    mcpTools,
    agents,
    skills: buildSkills(raw, extra),
    mcpServers: withCosyeeDefs(buildMcpServers(mcpTools, extra.mcpStatus)),
    ...(extra.disabledTools ? { disabledTools: [...extra.disabledTools] } : {}),
    ...(extra.disabledAgents
      ? { disabledAgents: { native: [...extra.disabledAgents.native], delegate: [...extra.disabledAgents.delegate] } }
      : {}),
    ...(typeof extra.nativeAgents === 'boolean' ? { nativeAgents: extra.nativeAgents } : {}),
    ...(extra.agentDescriptions?.size
      ? { agentDescriptions: Object.fromEntries([...extra.agentDescriptions].map(([k, v]) => [k, clip(v)])) }
      : {}),
    ...(extra.tools ? { tools: [...extra.tools] } : {}),
    ...(extra.slashCommands?.length ? { slashCommands: [...extra.slashCommands] } : {}),
    ...(toolTokens.length ? { toolTokens } : {}),
    ...(toolLoad ? { toolLoad, toolLoadSource } : {}),
    untilAutocompact,
    ...(raw.isAutoCompactEnabled !== false && typeof threshold === 'number' ? { autoCompactThreshold: threshold } : {}),
    compactWindow: extra.compactWindow ?? null,
    ...(extra.idleCompact ? { idleCompact: { ...extra.idleCompact } } : {}),
    ...(liveDisabledList.length ? { liveDisabled: liveDisabledList } : {}),
    ...(extra.resetPending ? { resetPending: true } : {}),
    at,
  };
  if (typeof extra.nativeAgents === 'boolean') {
    const mode: SubagentMode = extra.nativeAgents ? 'native' : 'delegate';
    const disabled = extra.sessionDisabledAgents ?? extra.disabledAgents?.[mode] ?? [];
    return correctAgentTokens(usage, { delegate: !extra.nativeAgents, disabledAgents: disabled });
  }
  return usage;
}
