// 侧栏用到的纯函数：路径比较、工作空间显示名、标题过滤、去掉已置顶的会话。
import { SKILL_STAGE_LABEL, type SessionSummary, type Workspace } from '@cosyee/shared';
import { displayTarget } from '../evolve/model';

/** Windows 路径不区分大小写，忽略末尾分隔符 */
export const samePath = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();

/** 会话所属工作空间的显示名：优先用工作空间列表里的名字，列表里没有（比如已被移除）就取路径最后一段 */
export function workspaceName(cwd: string, workspaces: Workspace[]): string {
  const hit = workspaces.find((w) => samePath(w.path, cwd));
  if (hit) return hit.name;
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

/** 列表里显示的标题（空标题显示「新会话」） */
export const displayTitle = (title: string): string => title || '新会话';

/** 按标题过滤（不区分大小写）；query 为空（或只有空白）时原样返回 */
export function filterByTitle<T extends { title: string }>(list: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return list;
  return list.filter((s) => displayTitle(s.title).toLowerCase().includes(q));
}

/** 过滤隐藏会话（如 Skill 优化阶段会话，只在面板里内嵌展示，不进左侧列表 / 置顶） */
export function excludeHidden<T extends { hidden?: boolean }>(sessions: readonly T[]): T[] {
  return sessions.filter((s) => !s.hidden);
}

/** 工作空间列表里不再显示已经出现在「置顶」里的会话 */
export function excludePinned(sessions: SessionSummary[], pinned: SessionSummary[]): SessionSummary[] {
  if (pinned.length === 0) return sessions;
  const ids = new Set(pinned.map((p) => p.id));
  return sessions.filter((s) => !ids.has(s.id));
}

/** 会话是从哪个原会话接续来的（计划「新会话执行」/ 账号「交给新会话」）；没有返回 undefined */
export const originIdOf = (s: SessionSummary): string | undefined => s.origin?.sessionId ?? s.planFrom?.sessionId;

/** 列表里的一行：接续会话本身 + 收在它下面的原会话链（近 → 远） */
export interface OriginNest {
  session: SessionSummary;
  origins: SessionSummary[];
}

/**
 * 接续会话折叠：原会话不再单独占一行，收到接续它的会话下面；原会话本身也是接续来的就沿来源继续往前收。
 * 只在同一份列表里归并；一个原会话被多个会话接续时归给列表里靠前（更近活跃）的那个。
 * 来源成环时环上的会话照常单独显示。顺序沿用传入顺序。
 */
export function nestOrigins(list: SessionSummary[]): OriginNest[] {
  return nestAcross([list])[0];
}

/**
 * 跨多份列表归并接续会话（侧栏传入 [置顶, ...各工作空间组]）：原会话和接续它的会话绑在一起，
 * 不管两者各自落在置顶区还是哪个工作空间组，原会话都收到接续会话那一行下面。
 * 一个原会话被多个会话接续时归给靠前的列表、列表里靠前的那个。返回与 lists 一一对应的行。
 */
export function nestAcross(lists: SessionSummary[][]): OriginNest[][] {
  const all = lists.flat();
  const byId = new Map(all.map((s) => [s.id, s]));
  /** 原会话 id → 收它的接续会话 id */
  const childOf = new Map<string, string>();
  for (const s of all) {
    const o = originIdOf(s);
    if (o && o !== s.id && byId.has(o) && !childOf.has(o)) childOf.set(o, s.id);
  }
  if (childOf.size === 0) return lists.map((list) => list.map((session) => ({ session, origins: [] })));
  const chains = new Map<string, SessionSummary[]>();
  const covered = new Set<string>();
  for (const root of all) {
    if (childOf.has(root.id)) continue;
    const chain: SessionSummary[] = [];
    const seen = new Set([root.id]);
    let cur = root;
    for (;;) {
      const o = originIdOf(cur);
      if (!o || seen.has(o) || childOf.get(o) !== cur.id) break;
      const next = byId.get(o)!;
      chain.push(next);
      seen.add(o);
      covered.add(o);
      cur = next;
    }
    if (chain.length > 0) chains.set(root.id, chain);
  }
  return lists.map((list) =>
    list.filter((s) => !covered.has(s.id)).map((session) => ({ session, origins: chains.get(session.id) ?? [] })),
  );
}

export interface WorkspaceGroup {
  path: string;
  name: string;
  sessions: SessionSummary[];
  /** 虚拟分组（跨机协作），不对应工作空间列表里的目录，不能整组删除 */
  virtual?: boolean;
  /** 组头悬停提示；不填时用 path */
  title?: string;
  /** 组头图标；不填时虚拟组用 collab-pc，工作空间用 folder */
  icon?: 'wand';
  /** 组内再按子组分（「自我优化」按 skill 分）；有子组时 sessions 是全部子组会话按顺序拼起来 */
  subs?: SubGroup[];
}

export interface SubGroup {
  /** 折叠键 */
  key: string;
  name: string;
  sessions: SessionSummary[];
}

/** 「跨机协作」组的折叠键（不对应真实目录） */
export const COLLAB_GROUP_KEY = 'collab:';

/** 是否归入「跨机协作」虚拟组：带 peer 来源，或 cwd 就在本机协作工作空间 */
export function isCollabSession(s: SessionSummary, dir: string | null): boolean {
  return Boolean(s.peer || (dir && samePath(s.cwd, dir)));
}

/**
 * 所有带 peer 来源或 cwd 在本机协作目录的会话归入「跨机协作」虚拟组（顺序沿用传入顺序）；没有时返回 null，不显示这一组。
 * dir 是本机协作目录，用于匹配目录与组头悬停提示。
 */
export function collabGroup(sessions: SessionSummary[], dir: string | null): WorkspaceGroup | null {
  const list = sessions.filter((s) => isCollabSession(s, dir));
  if (list.length === 0) return null;
  return { path: COLLAB_GROUP_KEY, name: '跨机协作', sessions: list, virtual: true, title: dir ?? undefined };
}

/**
 * 按工作空间分组：先按工作空间列表的顺序，每个工作空间一组（没有会话的也保留，方便看到全部工作空间）；
 * 会话所属的目录不在列表里（比如工作空间已被移除）时，另起一组放在最后，不让会话消失。组内顺序沿用传入顺序。
 */
export function groupByWorkspace(sessions: SessionSummary[], workspaces: Workspace[]): WorkspaceGroup[] {
  const groups: WorkspaceGroup[] = workspaces.map((w) => ({ path: w.path, name: w.name, sessions: [] }));
  for (const s of sessions) {
    let g = groups.find((x) => samePath(x.path, s.cwd));
    if (!g) {
      g = { path: s.cwd, name: workspaceName(s.cwd, workspaces), sessions: [] };
      groups.push(g);
    }
    g.sessions.push(s);
  }
  return groups;
}

/** 「自我优化」组与其子组的折叠键前缀（不对应真实目录） */
export const EVOLVE_GROUP_KEY = 'evolve:';

/** 阶段会话的标题多是发起阶段时的斜杠命令，列表里改显示阶段名 */
function stageTitle(s: SessionSummary): SessionSummary {
  const t = s.title.trim();
  if (!s.skillOpt || (t && !t.startsWith('/'))) return s;
  return { ...s, title: SKILL_STAGE_LABEL[s.skillOpt.stage] ?? t };
}

/**
 * Skill 优化阶段会话归入「自我优化」虚拟组，按 skill 分子组：子组按最近活动排在前面，组内按最近活动排序。
 * 阶段会话是隐藏会话，调用方传入时不要先过滤 hidden；标题过滤在换成阶段名之后做。没有阶段会话时返回 null。
 */
export function evolveGroup(sessions: readonly SessionSummary[], query = ''): WorkspaceGroup | null {
  const list = filterByTitle(sessions.filter((s) => s.skillOpt).map(stageTitle), query).sort(
    (a, b) => b.lastActiveAt - a.lastActiveAt,
  );
  if (list.length === 0) return null;
  const subs: SubGroup[] = [];
  for (const s of list) {
    const target = s.skillOpt!.target;
    const key = EVOLVE_GROUP_KEY + target;
    let g = subs.find((x) => x.key === key);
    if (!g) {
      g = { key, name: displayTarget(target), sessions: [] };
      subs.push(g);
    }
    g.sessions.push(s);
  }
  return {
    path: EVOLVE_GROUP_KEY,
    name: '自我优化',
    sessions: subs.flatMap((g) => g.sessions),
    virtual: true,
    icon: 'wand',
    title: 'Skill 优化各阶段的对话，按 skill 分组',
    subs,
  };
}
