import { canonicalCosyeeToolName, type ContextUsage, type EngineToolSnapshot } from '@cosyee/shared';

/**
 * 只扩展正在构造的上下文响应。原始事件和调用计数仍归聊天流。
 * 启动清单不证明定义已进入模型，活动工具也不提供实际的 token 计量。
 */
export function presentHostTools(usage: ContextUsage, state: EngineToolSnapshot) {
  const catalog = usage.toolCatalog ??= {};
  const load = usage.toolLoad ??= {};
  const owned = new Set(state.tools.filter(t => t.source === 'cosyee').map(t => t.id));
  const normalize = (name: string) => {
    const id = canonicalCosyeeToolName(name);
    return owned.has(id) ? id : name;
  };
  const running = new Set(usage.runningTools?.map(normalize));
  const withheld = new Set(state.withheld);
  const names = new Set(usage.tools?.map(normalize));
  const disabled = new Set(usage.disabledTools?.map(normalize));
  if (usage.disabledTools) usage.disabledTools = [...disabled];
  for (const key of Object.keys(catalog)) {
    const id = normalize(key);
    if (id === key) continue;
    catalog[id] ??= catalog[key];
    delete catalog[key];
  }
  for (const key of Object.keys(load)) {
    const id = normalize(key);
    if (id === key) continue;
    if (!load[id] || (load[key]?.source === 'session' && load[id].source !== 'session')) load[id] = load[key];
    delete load[key];
  }
  const native = state.driver.registration === 'native';
  for (const t of state.tools) {
    if (t.source !== 'cosyee') continue;
    const id = t.id;
    if (!disabled.has(id)) names.add(id);
    const row = catalog[id] ??= { source: 'mcp:cosyee' };
    const { mode, enabled, registered, visible, blockedByPlan } = t;
    row.runtime = { mode, enabled, registered, visible, ...(blockedByPlan && { blockedByPlan }),
      ...(withheld.has(t.id) && { withheld: true }) };
    if (enabled && registered !== false && visible === null) delete row.active;
    else row.active = enabled && visible === true && registered !== false;
    if (native) {
      if (!enabled || registered !== true || visible === null) load[id] = { load: 'unknown' };
      else if (mode === 'deferred') load[id] = { load: 'deferred', ...(visible && { loaded: true }) };
      else load[id] = { load: visible ? 'resident' : 'unknown' };
    } else if (!load[id] || (load[id]?.source ?? usage.toolLoadSource) !== 'session') {
      // 旧模型或其他会话的静态分类不是本次 SDK 的加载回执。
      load[id] = { load: 'unknown' };
    }
  }
  for (const call of state.running) {
    if (call.started && call.phase === 'running' && call.toolId && call.source === 'cosyee') {
      running.add(normalize(call.toolId));
    }
  }
  usage.tools = [...names];
  if (running.size) usage.runningTools = [...running];
  if (native || !usage.toolTokens?.length) usage.toolTokensKnown = false;
}

/** 全局开关仍供原设置面板使用。单独标出历史会话和分支尚未采用的变更。 */
export function presentSessionPolicy(usage: ContextUsage, disabled: readonly string[]) {
  if (usage.toolsManaged === false || !usage.disabledTools) return;
  const saved = new Set(usage.disabledTools);
  const session = new Set(disabled);
  const names = new Set(usage.tools);
  const changed = new Map<string, { sessionDisabled: boolean }>();
  for (const name of new Set([...saved, ...session])) {
    if (saved.has(name) === session.has(name)) continue;
    if (!saved.has(name)) names.add(name);
    changed.set(name, { ...usage.toolCatalog?.[name], sessionDisabled: session.has(name) });
  }
  if (!changed.size) return;
  usage.toolCatalog = { ...usage.toolCatalog, ...Object.fromEntries(changed) };
  usage.tools = [...names];
}
