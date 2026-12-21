import {
  backendForGroup, DELEGATE_ACCOUNT_GROUPS, isDelegateAccountGroup,
  type SubagentAccountOption, type SubagentAccountPatch, type SubagentAccountView, type SubagentState,
} from './protocol.ts';

type Routes = Omit<SubagentAccountView, 'accounts'>;
type Key = Pick<SubagentAccountOption, 'group' | 'id'>;
const optionFields = ['group', 'id', 'backend', 'label', 'subscription', 'delegateDefault'];
const routeFields = ['effective', 'defaultAccounts', 'fallbackReason', 'routeFallbacks', 'routeStatus'];

/** 只接收普通数据字段，不读取访问器或继承的配置。 */
function record(value: unknown, fields?: string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Reflect.ownKeys(value).every(key => {
    if (typeof key !== 'string' || (fields && !fields.includes(key))) return false;
    const d = Object.getOwnPropertyDescriptor(value, key);
    return d?.enumerable && 'value' in d;
  });
}

function dense(value: unknown): value is unknown[] {
  if (!Array.isArray(value) || Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, i);
    if (!d?.enumerable || !('value' in d)) return false;
  }
  return true;
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function identifier(value: unknown): value is string {
  return display(value) && /^[\p{L}\p{N}_-][\p{L}\p{N}_.@-]*$/u.test(value) &&
    value !== 'constructor' && value !== 'prototype' && value !== '__proto__';
}

function agentName(name: string): boolean {
  return name.split(':').every(identifier);
}

/** 只允许短展示文案；不要把异常、路径、URL、凭据或序列化对象当作可用性原因。 */
function display(value: unknown): value is string {
  return typeof value === 'string' && !/[\x00-\x1f\x7f/\\{}]/.test(value) &&
    !/(?:\b(?:bearer|password|token|secret|api[_-]?key|authorization)\s*[:= ]|\b(?:sk|ghp|cbk)[_-][\w-]{6,}|\b[A-Za-z]*Error:)/i.test(value);
}

/** 只接受路线、额度和后端可用性生成的提示，不把任意错误文本当作展示原因。 */
function reason(value: unknown): value is string {
  if (!display(value) || value.length > 256) return false;
  return /^(?:委派工具已在工具面板停用|默认委派账号不可用|还没有选择委派账号|路线不可用|账号未登录|默认账号未登录|额度已用完)$/.test(value) ||
    /^(?:委派后端暂不可用|账号状态暂不可用|DeepSeek Harness 需要 Node\.js 版本升级)$/.test(value) ||
    /^未安装 (?:Claude(?: Code)?|Antigravity|Codex|CodeBuddy|DeepSeek Harness|Pi|Kiro|agy|dsh)(?: CLI)?$/.test(value) ||
    /^没有 (?:Claude|Antigravity|Codex|CodeBuddy|DeepSeek|Pi|Kiro) 账号，请先在设置里添加$/.test(value) ||
    /^(?:Claude|API|Kiro|Antigravity|Codex|CodeBuddy|DeepSeek(?: Harness)?|Pi|Kiro CLI) (?:委派不可用|不可用|没有已登录账号|(?:子代理)?账号(?:未登录|已移除))$/.test(value) ||
    /^(?:Claude 等第三方模型|[\w.-]+ 模型|Opus 每周|Sonnet 每周)?额度已用完，(?:约 \d+[dhm](?:\d+[hm])? 后重置|重置时间未知，稍后再试)$/.test(value) ||
    /^DeepSeek Harness 需要 Node\.js [\d.vxX <>=≤≥+~^|*-]+(?: 以上)?(?:，(?:本机是 v?[\d.]+|没有找到可用的 node))?$/.test(value);
}

function option(value: unknown): value is SubagentAccountOption {
  return record(value, optionFields) && isDelegateAccountGroup(value.group) &&
    value.backend === backendForGroup(value.group) && identifier(value.id) && display(value.label) &&
    (!Object.hasOwn(value, 'subscription') || typeof value.subscription === 'boolean') &&
    (!Object.hasOwn(value, 'delegateDefault') || typeof value.delegateDefault === 'boolean');
}

function keyOf(a: Key): string {
  return `${a.group}:${a.id}`;
}

function indexAccounts(rows: SubagentAccountOption[]): Map<string, number> | null {
  if (!dense(rows)) return null;
  const positions = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    const a = rows[i];
    if (!option(a) || positions.has(keyOf(a))) return null;
    positions.set(keyOf(a), i);
  }
  return positions;
}

function sameOption(a: SubagentAccountOption, b: SubagentAccountOption): boolean {
  // 调用方已按 group + id 匹配，backend 由 group 唯一确定。
  return a.label === b.label && a.subscription === b.subscription && a.delegateDefault === b.delegateDefault;
}

function projectOption(a: SubagentAccountOption): SubagentAccountOption {
  const { group, backend, id, label, subscription, delegateDefault } = a;
  return { group, backend, id, label, ...(subscription !== undefined ? { subscription } : {}),
    ...(delegateDefault !== undefined ? { delegateDefault } : {}) };
}

/** 从整个状态中只取路线展示字段。动态字典逐项投影，禁止把后端可用性对象直接放进帧。 */
function projectRoutes(view: Routes): Routes | null {
  const { effective, defaultAccounts, fallbackReason, routeFallbacks, routeStatus } = view;
  if (effective !== 'native' && effective !== 'delegate') return null;
  if (!record(routeFallbacks)) return null;
  const routes: Routes = { effective, routeFallbacks: {} };
  if (fallbackReason !== undefined) {
    if (!reason(fallbackReason)) return null;
    routes.fallbackReason = fallbackReason;
  }
  if (defaultAccounts !== undefined) {
    if (!record(defaultAccounts)) return null;
    routes.defaultAccounts = {};
    for (const [group, id] of Object.entries(defaultAccounts)) {
      if (!isDelegateAccountGroup(group) || !identifier(id)) return null;
      routes.defaultAccounts[group] = id;
    }
  }
  for (const [name, text] of Object.entries(routeFallbacks)) {
    if (!agentName(name) || !reason(text)) return null;
    routes.routeFallbacks[name] = text;
  }
  if (routeStatus !== undefined) {
    if (!record(routeStatus)) return null;
    routes.routeStatus = {};
    for (const [key, status] of Object.entries(routeStatus)) {
      if (key !== 'default' && !(key.startsWith('agent:') && agentName(key.slice(6))) &&
          !(key.startsWith('group:') && isDelegateAccountGroup(key.slice(6)))) return null;
      if (!record(status, ['ok', 'reason', 'mcp', 'chainIndex']) || typeof status.ok !== 'boolean') return null;
      const entry: NonNullable<Routes['routeStatus']>[string] = { ok: status.ok };
      if (Object.hasOwn(status, 'reason')) {
        if (!reason(status.reason)) return null;
        entry.reason = status.reason;
      }
      if (Object.hasOwn(status, 'mcp')) {
        if (typeof status.mcp !== 'boolean') return null;
        entry.mcp = status.mcp;
      }
      if (Object.hasOwn(status, 'chainIndex')) {
        if (!integer(status.chainIndex) || status.chainIndex >= DELEGATE_ACCOUNT_GROUPS.length) return null;
        entry.chainIndex = status.chainIndex;
      }
      routes.routeStatus[key] = entry;
    }
  }
  return routes;
}

/** 只比较已投影的有限层级字典，不把属性枚举顺序当作路线变化。 */
function sameRoutes(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k =>
    Object.hasOwn(b, k) && sameRoutes(Reflect.get(a, k), Reflect.get(b, k)));
}

/** 未改行在旧序列中的最长递增子序列可原地保留。插入、删除造成的位移不计作移动。 */
function retainedIndices(positions: number[]): Set<number> {
  const tails: number[] = [];
  const previous: number[] = [];
  for (let i = 0; i < positions.length; i++) {
    if (positions[i] < 0) continue;
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (positions[tails[mid]] < positions[i]) lo = mid + 1;
      else hi = mid;
    }
    previous[i] = lo ? tails[lo - 1] : -1;
    tails[lo] = i;
  }
  const keep = new Set<number>();
  for (let i = tails[tails.length - 1]; i >= 0; i = previous[i]) keep.add(i);
  return keep;
}

export function makeSubagentAccountPatch(
  before: SubagentAccountView, after: SubagentAccountView, baseRevision: number,
): SubagentAccountPatch | null {
  if (!before || !after || !integer(baseRevision) || !integer(baseRevision + 1)) return null;
  const old = indexAccounts(before.accounts);
  const next = indexAccounts(after.accounts);
  if (!old || !next) return null;
  const from = projectRoutes(before);
  const to = projectRoutes(after);
  if (!from || !to) return null;
  const patch: SubagentAccountPatch = { baseRevision, revision: baseRevision + 1, upserts: [], removals: [] };
  for (const a of before.accounts) {
    if (!next.has(keyOf(a))) patch.removals.push({ group: a.group, id: a.id });
  }
  let previous = -1, reordered = false;
  const positions = after.accounts.map(a => {
    const i = old.get(keyOf(a));
    if (i === undefined || !sameOption(before.accounts[i], a)) return -1;
    if (i < previous) reordered = true;
    previous = i;
    return i;
  });
  // 常见的改名、增删、默认值变化无需计算最长递增子序列。
  const keep = reordered ? retainedIndices(positions) : null;
  after.accounts.forEach((a, index) => {
    if (positions[index] < 0 || (keep && !keep.has(index))) {
      patch.upserts.push({ index, account: projectOption(a) });
    }
  });
  if (!sameRoutes(from, to)) patch.routes = to;
  return patch.upserts.length || patch.removals.length || patch.routes ? patch : null;
}

/** null 表示需重新 GET。旧服务没有选项序号，不能推测其状态恰好对应序号 0。 */
export function applySubagentAccountPatch(state: SubagentState, patch: SubagentAccountPatch): SubagentState | null {
  const current = state?.accountOptionsRevision;
  if (!integer(current) || !record(patch, ['baseRevision', 'revision', 'upserts', 'removals', 'routes']) ||
      !integer(patch.baseRevision) || !integer(patch.revision) || patch.revision !== patch.baseRevision + 1 ||
      !dense(patch.upserts) || !dense(patch.removals)) return null;
  let routes: Routes | null = null;
  if (Object.hasOwn(patch, 'routes')) {
    if (!record(patch.routes, routeFields) || Object.values(patch.routes).some(v => v === undefined)) return null;
    routes = projectRoutes(patch.routes);
    if (!routes) return null;
  }
  if (!routes && !patch.upserts.length && !patch.removals.length) return null;
  const touched = new Set<string>();
  for (const a of patch.removals) {
    if (!record(a, ['group', 'id']) || !isDelegateAccountGroup(a.group) || !identifier(a.id) || touched.has(keyOf(a))) return null;
    touched.add(keyOf(a));
  }
  const indices = new Set<number>();
  for (const item of patch.upserts) {
    if (!record(item, ['index', 'account']) || !integer(item.index) || indices.has(item.index) ||
        !option(item.account) || touched.has(keyOf(item.account))) return null;
    indices.add(item.index);
    touched.add(keyOf(item.account));
  }
  if (patch.revision <= current) return state;
  if (patch.baseRevision !== current) return null;
  let accounts = state.accounts;
  if (touched.size) {
    const old = indexAccounts(accounts);
    if (!old || patch.removals.some(a => !old.has(keyOf(a)))) return null;
    const remaining = accounts.filter(a => !touched.has(keyOf(a)));
    const result = new Array<SubagentAccountOption>(remaining.length + patch.upserts.length);
    for (const { index, account } of patch.upserts) {
      if (index >= result.length) return null;
      const i = old.get(keyOf(account));
      result[index] = i !== undefined && sameOption(accounts[i], account) ? accounts[i] : projectOption(account);
    }
    for (let i = 0, j = 0; i < result.length; i++) {
      if (!indices.has(i)) result[i] = remaining[j++];
    }
    accounts = result;
  }
  const next = { ...state, accounts, accountOptionsRevision: patch.revision };
  if (routes) {
    delete next.defaultAccounts;
    delete next.fallbackReason;
    delete next.routeStatus;
    Object.assign(next, routes);
  }
  return next;
}
