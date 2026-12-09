// 工具 / 子代理设置的版本化快照管理（纯逻辑，不做 IO）：
// 每次面板提交补丁时按生效方式（new / live / session）生成或复用快照，并维护会话到快照的 LRU 绑定与垃圾回收。
import { randomBytes } from 'node:crypto';
import {
  DEFAULT_SUBAGENTS,
  SUBAGENT_MODES,
  type SubagentConfig,
  type SubagentMode,
  type ToolProfile,
  type ToolProfileApply,
  type ToolProfilePatch,
} from '@cosyee/shared';

// 与 delegate/mcp.ts 保持一致；不直接 import delegate/mcp.ts 以免形成 workspaces -> toolProfiles -> mcp -> agents -> skillsDisk -> workspaces 循环依赖
const DELEGATE_TOOL_NAME = 'mcp__cosyee__delegate';
const DELEGATE_AUX_TOOL_NAMES: readonly string[] = [
  'mcp__cosyee__delegate_send',
  'mcp__cosyee__delegate_stop',
  'mcp__cosyee__delegate_result',
  'mcp__cosyee__delegate_agents',
];

export interface ToolProfileState {
  toolProfiles: Record<string, ToolProfile>;
  currentProfile: string;
  legacyProfile: string | null;
  sessionProfiles: Record<string, string>;
}

/** 按原顺序去重 */
function dedupe(list: readonly string[]): string[] {
  const out: string[] = [];
  for (const item of list) {
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/** 递归深比较（忽略对象上值为 undefined 的可选键） */
function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const aKeys = Object.keys(ao).filter((k) => ao[k] !== undefined);
    const bKeys = Object.keys(bo).filter((k) => bo[k] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(bo, k) || !deepEqual(ao[k], bo[k])) return false;
    }
    return true;
  }
  return false;
}

/** 按集合语义比较两个字符串列表（忽略顺序与重复） */
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const x of sa) {
    if (!sb.has(x)) return false;
  }
  return true;
}

/**
 * 把补丁叠加到一份快照上，返回新快照（不修改入参）。
 * 规则沿用 manager.setToolEnabled：
 * - 委派辅助工具跟随 delegate，单独禁用（enabled=false）会被忽略；
 * - 重新启用 delegate 时顺手清除历史残留的委派辅助工具停用项；
 * - disabledTools / disabledAgents 保持原有顺序，新停用项追加在末尾并去重。
 */
export function applyToolPatch(p: ToolProfile, patch: ToolProfilePatch): ToolProfile {
  const subagents: SubagentConfig = structuredClone(patch.subagents ?? p.subagents);

  let disabledTools = dedupe(p.disabledTools);
  if (patch.tools) {
    for (const [name, enabled] of Object.entries(patch.tools)) {
      if (DELEGATE_AUX_TOOL_NAMES.includes(name) && !enabled) continue;
      if (enabled) {
        disabledTools = disabledTools.filter(
          (n) => n !== name && !(name === DELEGATE_TOOL_NAME && DELEGATE_AUX_TOOL_NAMES.includes(n)),
        );
      } else if (!disabledTools.includes(name)) {
        disabledTools.push(name);
      }
    }
  }

  const disabledAgents: Record<SubagentMode, string[]> = {
    native: dedupe(p.disabledAgents.native),
    delegate: dedupe(p.disabledAgents.delegate),
  };
  if (patch.agents) {
    for (const mode of SUBAGENT_MODES) {
      const toggles = patch.agents[mode];
      if (!toggles) continue;
      let list = disabledAgents[mode];
      for (const [name, enabled] of Object.entries(toggles)) {
        if (enabled) {
          list = list.filter((n) => n !== name);
        } else if (!list.includes(name)) {
          list.push(name);
        }
      }
      disabledAgents[mode] = list;
    }
  }

  return { subagents, disabledTools, disabledAgents };
}

/** 比较两份快照是否等价（subagents 深比较，disabled 列表按集合比较） */
export function sameProfile(a: ToolProfile, b: ToolProfile): boolean {
  return (
    deepEqual(a.subagents, b.subagents) &&
    sameSet(a.disabledTools, b.disabledTools) &&
    sameSet(a.disabledAgents.native, b.disabledAgents.native) &&
    sameSet(a.disabledAgents.delegate, b.disabledAgents.delegate)
  );
}

/**
 * 工具 / 子代理设置快照存储：原地修改传入的 state，并在每次变更后调用 save()。
 */
export class ToolProfiles {
  private readonly state: ToolProfileState;
  private readonly save: () => void;
  private readonly max: number;

  constructor(state: ToolProfileState, save: () => void, max = 2000) {
    this.state = state;
    this.save = save;
    this.max = max;
  }

  /** 当前全局生效的快照及其 id */
  current(): { id: string; profile: ToolProfile } {
    const id = this.state.currentProfile;
    return { id, profile: this.state.toolProfiles[id] };
  }

  /** 解析指定会话应使用的快照 id：已绑定优先；否则草稿用当前，已有会话用 legacy（无 legacy 时用当前） */
  resolve(sessionId: string, draft: boolean): string {
    return (
      this.state.sessionProfiles[sessionId] ??
      (draft ? this.state.currentProfile : (this.state.legacyProfile ?? this.state.currentProfile))
    );
  }

  /** 按 id 取快照；未知 id 退回当前快照 */
  get(id: string): ToolProfile {
    return this.state.toolProfiles[id] ?? this.state.toolProfiles[this.state.currentProfile];
  }

  /** 把会话绑定到指定快照（LRU：重新插入到末尾，超出上限时淘汰最早条目） */
  bind(sessionId: string, profileId: string): void {
    this.bindInPlace(sessionId, profileId);
    this.save();
  }

  /** 会话是否已有显式快照绑定 */
  isBound(sessionId: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.state.sessionProfiles, sessionId);
  }

  /**
   * 提交补丁并按生效方式更新状态，随后回收无引用快照并持久化。
   * - new：有变化时保留旧 current 为 legacy（若尚未设置），并切换 current 到新快照；
   * - live：更新 current，清空所有会话绑定与 legacy；
   * - session：同 new，并把 sessionId 绑定到目标快照（未传 sessionId 抛错）。
   */
  commit(patch: ToolProfilePatch, apply: ToolProfileApply, sessionId?: string): { id: string; profile: ToolProfile } {
    if (apply === 'session' && !sessionId) {
      throw new Error('sessionId is required when apply is "session"');
    }

    const cur = this.current();
    const next = applyToolPatch(cur.profile, patch);
    const changed = !sameProfile(next, cur.profile);

    let id = cur.id;
    if (changed) {
      id = this.nextId();
      this.state.toolProfiles[id] = next;
    }

    if (apply === 'new') {
      if (changed) {
        this.state.legacyProfile ??= cur.id;
        this.state.currentProfile = id;
      }
    } else if (apply === 'live') {
      this.state.currentProfile = id;
      for (const k of Object.keys(this.state.sessionProfiles)) {
        delete this.state.sessionProfiles[k];
      }
      this.state.legacyProfile = null;
    } else {
      // session
      if (changed) {
        this.state.legacyProfile ??= cur.id;
        this.state.currentProfile = id;
      }
      this.bindInPlace(sessionId!, id);
    }

    this.gcInPlace();
    this.save();
    return { id, profile: this.state.toolProfiles[id] };
  }

  /**
   * 仅给指定会话创建（或复用）并绑定一份快照，不改动全局 currentProfile / legacyProfile。
   */
  createForSession(sessionId: string, patch: ToolProfilePatch): { id: string; profile: ToolProfile } {
    if (!sessionId) throw new Error('sessionId is required');
    const cur = this.current();
    const next = applyToolPatch(cur.profile, patch);
    let id: string | null = null;
    for (const [pid, prof] of Object.entries(this.state.toolProfiles)) {
      if (sameProfile(next, prof)) {
        id = pid;
        break;
      }
    }
    if (!id) {
      id = this.nextId();
      this.state.toolProfiles[id] = next;
    }
    this.bindInPlace(sessionId, id);
    this.gcInPlace();
    this.save();
    return { id, profile: this.state.toolProfiles[id] };
  }

  /** 解除会话的快照绑定并回收无引用的快照 */
  unbind(sessionId: string): boolean {
    if (!Object.prototype.hasOwnProperty.call(this.state.sessionProfiles, sessionId)) return false;
    delete this.state.sessionProfiles[sessionId];
    this.gcInPlace();
    this.save();
    return true;
  }

  /** 回收不再被 currentProfile、legacyProfile 或任何 sessionProfiles 引用的快照 */
  gc(): void {
    if (this.gcInPlace()) this.save();
  }

  private bindInPlace(sessionId: string, profileId: string): void {
    const map = this.state.sessionProfiles;
    delete map[sessionId];
    map[sessionId] = profileId;
    const keys = Object.keys(map);
    if (keys.length > this.max) {
      const drop = keys.length - this.max;
      for (let i = 0; i < drop; i++) {
        delete map[keys[i]];
      }
    }
  }

  private gcInPlace(): boolean {
    const used = new Set<string>([this.state.currentProfile]);
    if (this.state.legacyProfile) used.add(this.state.legacyProfile);
    for (const pid of Object.values(this.state.sessionProfiles)) {
      used.add(pid);
    }
    let removed = false;
    for (const pid of Object.keys(this.state.toolProfiles)) {
      if (!used.has(pid)) {
        delete this.state.toolProfiles[pid];
        removed = true;
      }
    }
    return removed;
  }

  private nextId(): string {
    let id: string;
    do {
      id = `p${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
    } while (Object.prototype.hasOwnProperty.call(this.state.toolProfiles, id));
    return id;
  }

  /**
   * 迁移 / 规范化持久化状态：
   * - existing 已包含 currentProfile 对应的快照时保留并补齐缺省字段；
   * - 否则用旧版平铺字段创建单个快照 'p0'；
   * - 丢弃指向未知快照的 sessionProfiles / legacyProfile 引用。
   */
  static migrate(
    legacy: { subagents?: SubagentConfig; disabledTools?: string[]; disabledAgents?: string[] | Record<SubagentMode, string[]> },
    existing?: Partial<ToolProfileState>,
  ): ToolProfileState {
    const normalizeAgents = (raw: unknown): Record<SubagentMode, string[]> => {
      if (Array.isArray(raw)) {
        const list = dedupe(raw.filter((x): x is string => typeof x === 'string'));
        return { native: [...list], delegate: [...list] };
      }
      if (raw && typeof raw === 'object') {
        const o = raw as Record<string, unknown>;
        return {
          native: dedupe(Array.isArray(o.native) ? o.native.filter((x): x is string => typeof x === 'string') : []),
          delegate: dedupe(Array.isArray(o.delegate) ? o.delegate.filter((x): x is string => typeof x === 'string') : []),
        };
      }
      return { native: [], delegate: [] };
    };

    if (
      existing?.toolProfiles &&
      existing.currentProfile &&
      Object.prototype.hasOwnProperty.call(existing.toolProfiles, existing.currentProfile)
    ) {
      const toolProfiles: Record<string, ToolProfile> = {};
      for (const [id, prof] of Object.entries(existing.toolProfiles)) {
        if (!prof || typeof prof !== 'object') continue;
        toolProfiles[id] = {
          subagents: structuredClone(prof.subagents ?? DEFAULT_SUBAGENTS),
          disabledTools: dedupe(Array.isArray(prof.disabledTools) ? prof.disabledTools : []),
          disabledAgents: normalizeAgents((prof as { disabledAgents?: unknown }).disabledAgents),
        };
      }
      const currentProfile = existing.currentProfile;
      const legacyProfile =
        existing.legacyProfile && Object.prototype.hasOwnProperty.call(toolProfiles, existing.legacyProfile)
          ? existing.legacyProfile
          : null;
      const sessionProfiles: Record<string, string> = {};
      if (existing.sessionProfiles && typeof existing.sessionProfiles === 'object') {
        for (const [sid, pid] of Object.entries(existing.sessionProfiles)) {
          if (typeof pid === 'string' && Object.prototype.hasOwnProperty.call(toolProfiles, pid)) {
            sessionProfiles[sid] = pid;
          }
        }
      }
      return { toolProfiles, currentProfile, legacyProfile, sessionProfiles };
    }

    const p0: ToolProfile = {
      subagents: structuredClone(legacy.subagents ?? DEFAULT_SUBAGENTS),
      disabledTools: dedupe(legacy.disabledTools ?? []),
      disabledAgents: normalizeAgents(legacy.disabledAgents),
    };
    return {
      toolProfiles: { p0 },
      currentProfile: 'p0',
      legacyProfile: null,
      sessionProfiles: {},
    };
  }
}
