// 侧栏用到的纯函数：路径比较、工作空间显示名、标题过滤、去掉已置顶的会话。
import { SKILL_STAGE_LABEL, sessionOriginChain, sessionOriginOf, type SessionSummary, type Workspace } from '@cosyee/shared';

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

type OriginItem = Pick<SessionSummary, 'id' | 'origin' | 'planFrom' | 'running'>;
type OriginOptions = { ignoreRunning?: boolean; exclude?: ReadonlySet<string> };

export function sessionIsRunning(s: SessionSummary): boolean {
  return s.running ?? (s.dot === 'running' || s.dot === 'waiting');
}

function originLookup<T extends OriginItem>(list: T[], { ignoreRunning, exclude }: OriginOptions) {
  const byId = new Map(list.map((s) => [s.id, s]));
  return (s: T): T | undefined => {
    const origin = sessionOriginOf(s);
    if (!origin || origin.sessionId === s.id || exclude?.has(origin.sessionId)) return undefined;
    const next = byId.get(origin.sessionId);
    return !ignoreRunning && origin.kind === 'send' && next?.running ? undefined : next;
  };
}

/** 列表里的一行：接续会话本身 + 收在它下面的原会话链（近 → 远） */
export interface OriginNest<T = SessionSummary> {
  session: T;
  origins: T[];
}

export function nestOrigins<T extends OriginItem>(list: T[], options?: OriginOptions): OriginNest<T>[] {
  return nestAcross([list], options)[0];
}

/** 每个接续会话都能收同一原会话。已收起的来源和接续行可以来自不同列表。 */
export function nestAcross<T extends OriginItem>(lists: T[][], options: OriginOptions = {}): OriginNest<T>[][] {
  const all = lists.flat();
  const next = originLookup(all, options);
  const referenced = new Set(all.map((s) => next(s)?.id));
  const covered = new Set<string>();
  const chains = new Map<string, T[]>();
  for (const root of all) {
    if (referenced.has(root.id)) continue;
    const chain = sessionOriginChain(root, next);
    for (const item of chain) covered.add(item.id);
    chains.set(root.id, chain);
  }
  return lists.map((list) =>
    list.filter((s) => !covered.has(s.id)).map((session) => ({ session, origins: chains.get(session.id) ?? [] })),
  );
}

/** 按所选会话计算关联来源，搜索结果平铺时操作范围仍包含来源链。 */
export function originChains<T extends OriginItem>(list: T[], options: OriginOptions = {}) {
  const next = originLookup(list, options);
  return (root: T): T[] => sessionOriginChain(root, next);
}

export function relatedCount<T extends OriginItem>(roots: T[], chain: (s: T) => T[]): number {
  const ids = new Set(roots.map((s) => s.id));
  const initial = ids.size;
  for (const root of roots) for (const item of chain(root)) ids.add(item.id);
  return ids.size - initial;
}

export type DeletePreview = (cwd: string, ids: string[], exclude?: string[], single?: boolean) => Promise<{ related: number } | null>;
export const relatedDeleteText = (count: number) => `将连同 ${count} 个关联会话一起删除`;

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
  /** 本子组（含下级子组）的全部会话，顺序同展示顺序 */
  sessions: SessionSummary[];
  /** 下级子组；有时会话都在下级子组里，本层不直接列会话 */
  subs?: SubGroup[];
}

/** 「跨机协作」组的折叠键（不对应真实目录） */
export const COLLAB_GROUP_KEY = 'collab:';

/** 是否归入「跨机协作」虚拟组：带 peer 来源，或 cwd 就在本机协作工作空间 */
export function isCollabSession(s: SessionSummary, dir: string | null): boolean {
  return Boolean(s.peer || (dir && samePath(s.cwd, dir)));
}

/**
 * 所有带 peer 来源或 cwd 在本机协作目录的会话归入「跨机协作」虚拟组（顺序沿用传入顺序）；没有会话也返回空组，侧栏常驻显示。
 * dir 是本机协作目录，用于匹配目录与组头悬停提示。
 */
export function collabGroup(sessions: SessionSummary[], dir: string | null): WorkspaceGroup {
  const list = sessions.filter((s) => isCollabSession(s, dir));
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

/** 优化对象大类：target 冒号前的前缀；以后新的大类在这里加名字 */
const EVOLVE_KIND_LABEL: Record<string, string> = { skill: 'Skill' };

/** 子组里只写对象本身的名字：skill:cosyee:browser、skill:user:foo 显示 browser、foo */
function targetShortName(target: string): string {
  const rest = target.slice(target.indexOf(':') + 1);
  return rest.slice(rest.lastIndexOf(':') + 1) || target;
}

/** 阶段会话所在的各层子组折叠键：[大类, 对象, 阶段] */
export function evolveSubKeys(opt: NonNullable<SessionSummary['skillOpt']>): [string, string, string] {
  const target = EVOLVE_GROUP_KEY + opt.target;
  return [EVOLVE_GROUP_KEY + opt.target.split(':')[0], target, `${target}#${opt.stage}`];
}

/** 按 cwd 拆开会话 id：批量删除接口一次只认一个目录，「自我优化」子组里的阶段会话可能分在不同目录 */
export function idsByCwd(sessions: readonly Pick<SessionSummary, 'id' | 'cwd'>[], ids: readonly string[]): [string, string[]][] {
  const want = new Set(ids);
  const out = new Map<string, string[]>();
  for (const s of sessions) {
    if (!want.has(s.id)) continue;
    const key = [...out.keys()].find((k) => samePath(k, s.cwd)) ?? s.cwd;
    out.set(key, [...(out.get(key) ?? []), s.id]);
  }
  return [...out];
}

/** 按 keyOf 把已排好序的会话分子组，子组顺序 = 子组里最新会话的顺序 */
function bucket(list: readonly SessionSummary[], keyOf: (s: SessionSummary) => string, nameOf: (s: SessionSummary) => string): SubGroup[] {
  const out: SubGroup[] = [];
  for (const s of list) {
    const key = keyOf(s);
    let g = out.find((x) => x.key === key);
    if (!g) {
      g = { key, name: nameOf(s), sessions: [] };
      out.push(g);
    }
    g.sessions.push(s);
  }
  return out;
}

/**
 * Skill 优化阶段会话归入「自我优化」虚拟组，逐层分子组：大类（Skill）> 对象（skill 名）> 阶段（固定阶段名）> 会话。
 * 每一层都按最近活动排，最新的在最上面。阶段会话是隐藏会话，调用方传入时不要先过滤 hidden；
 * 标题过滤在斜杠命令标题换成阶段名之后做。没有阶段会话时返回空组（侧栏常驻显示），不建大类子组。
 */
export function evolveGroup(sessions: readonly SessionSummary[], query = ''): WorkspaceGroup {
  const list = filterByTitle(sessions.filter((s) => s.skillOpt).map(stageTitle), query).sort(
    (a, b) => b.lastActiveAt - a.lastActiveAt,
  );
  const kindOf = (s: SessionSummary) => s.skillOpt!.target.split(':')[0];
  const subs = bucket(list, (s) => evolveSubKeys(s.skillOpt!)[0], (s) => EVOLVE_KIND_LABEL[kindOf(s)] ?? kindOf(s));
  for (const kind of subs) {
    kind.subs = bucket(kind.sessions, (s) => evolveSubKeys(s.skillOpt!)[1], (s) => targetShortName(s.skillOpt!.target));
    for (const target of kind.subs) {
      target.subs = bucket(
        target.sessions,
        (s) => evolveSubKeys(s.skillOpt!)[2],
        (s) => SKILL_STAGE_LABEL[s.skillOpt!.stage] ?? s.skillOpt!.stage,
      );
      target.sessions = target.subs.flatMap((g) => g.sessions);
    }
    kind.sessions = kind.subs.flatMap((g) => g.sessions);
  }
  return {
    path: EVOLVE_GROUP_KEY,
    name: '自我优化',
    sessions: subs.flatMap((g) => g.sessions),
    virtual: true,
    icon: 'wand',
    title: '自我优化各阶段的对话：按类别、对象、阶段分组',
    subs,
  };
}
