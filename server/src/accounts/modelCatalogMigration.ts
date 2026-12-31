import type { SubagentConfig, SubagentRoute } from '@cosyee/shared';
import { sanitizeRoute, type StateStore } from '../workspaces.js';

// 同一短名对应多个完整 ID 时标为歧义；多个账号提供同一完整 ID 不算歧义。
type Index = Map<string, string | null>;
function add(index: Index, name: string, full: string | null): void {
  index.set(name, index.has(name) && index.get(name) !== full ? null : full);
}

/** 只在升级配置时补全旧 Pi 短名。models 同步读取已确认的目录，未知时返回 null。 */
export function migratePiRoutes(store: StateStore, models: (id: string) => readonly string[] | null): void {
  const state = store.state;
  const engine = 'pi' as const;
  const prefix = `${engine}:`;
  const candidates = new Set(state.piAccounts.list.filter(a => !store.isAccountDisabled(engine, a.id)).map(a => a.id));
  const indexes = new Map<string | undefined, Index | null>();
  function indexFor(id?: string): Index | null {
    const cached = indexes.get(id);
    if (cached !== undefined) return cached;
    const index: Index = new Map();
    if (id === undefined) {
      for (const candidate of candidates) {
        const part = indexFor(candidate);
        if (!part) {
          indexes.set(id, null);
          return null;
        }
        for (const [name, full] of part) add(index, name, full);
      }
    } else {
      if (!candidates.has(id)) return null;
      const list = models(id);
      if (!list?.length || list.some(full => full.indexOf('/') <= 0 || full.endsWith('/'))) {
        indexes.set(id, null);
        return null;
      }
      for (const full of list) add(index, full.slice(full.indexOf('/') + 1), full);
    }
    indexes.set(id, index);
    return index;
  }

  let changed = false;
  let unresolved = false;
  function migrate(choice: { model: string | null }, pin?: string, delegate = false): void {
    const old = choice.model;
    if (!old || old.includes('/')) return;
    const full = indexFor(pin)?.get(old);
    // 无法通过持久化路线校验的值，重启后会被清空成默认模型。
    if (!full || (delegate && sanitizeRoute({ group: 'pi', model: full })?.model !== full)) {
      unresolved = true;
      return;
    }
    if (choice.model !== old) return;
    choice.model = full;
    changed = true;
  }
  function route(r?: SubagentRoute | null): void {
    if (r?.group === engine) migrate(r, r.pinAccount, true);
    for (const step of r?.fallbacks ?? []) if (step.group === engine) migrate(step, undefined, true);
  }
  function subagents({ delegate }: SubagentConfig): void {
    route(delegate.default);
    for (const r of Object.values(delegate.agents ?? {})) route(r);
  }

  // 旧版镜像和各预设分别存储；不改会话绑定、会话配置或历史。
  subagents(state.subagents);
  for (const profile of Object.values(state.toolProfiles)) subagents(profile.subagents);
  route(state.auxiliary?.title.route);
  route(state.auxiliary?.translate.route);
  route(state.mail?.ai.route);
  route(state.mail?.digest.route);
  route(state.vault?.ai.organize.route);
  route(state.vault?.ai.organize.imageRoute);
  route(state.vault?.ai.search.route);
  for (const [key, config] of Object.entries(state.engineConfigs ?? {})) {
    if (config.engine === engine && key.startsWith(prefix)) migrate(config, key.slice(prefix.length) || undefined);
  }
  for (const [key, { target }] of Object.entries(state.handoffPrefs)) {
    if (target.engine ? target.engine === engine : key.startsWith(prefix)) migrate(target, target.account);
  }
  if (changed) store.save();
  if (unresolved) console.warn('部分旧 Pi 模型短名无法唯一确认，已保留原配置，请在对应设置中重新选择模型。');
}
