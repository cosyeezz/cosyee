// 新会话草稿的「按账号记忆模型」与「记住上次新会话账号」（记忆存服务端 ~/.cosyee/state.json，经 bootstrap 下发）：
// - 草稿的有效账号 = 底栏选的账号 ?? 会话账号（全局当前账号）；模型菜单的可选模型按它算（draftModelAccount）。
// - 有效账号变了（选账号 / 全局当前账号变了 / 新建草稿）：该账号有记忆就选回记忆的 model + effort；
//   没有记忆就保持当前模型，但当前模型不在该账号可选模型里时先回落到全局 defaults 的模型（该账号可用时），
//   再不行取可选列表的第一项（fitConfigToModels）。
// - 新草稿预选上次新会话账号（draftPreselect）：与全局当前账号不同时 MainApp 走和底栏手动选一样的 setDraftAccount。
// - 已开始的会话不经过这里，仍按会话配置。
import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import {
  clampEffort,
  effortsFor,
  findModel,
  fitEffortForModel,
  hasModelMapping,
  isMainEngineId,
  menuModels,
  type AccountEntry,
  type ApiModelMap,
  type Bootstrap,
  type ModelListItem,
  type SessionConfig,
} from '@cosyee/shared';
import { codexModelEfforts, fitCodexEffort, followsModelEffort, initialEffort } from '../core/effort';

export type DraftEngineId = NonNullable<SessionConfig['engine']>;

/** 记忆里的上次新会话主代理类型；无效 / 缺失时回落 claude */
export function rememberedDraftEngine(boot: Pick<Bootstrap, 'lastDraftEngine'> | null | undefined): DraftEngineId {
  const e = boot?.lastDraftEngine;
  return isMainEngineId(e) ? e : 'claude';
}

/** 指定主代理类型记忆的上次新会话账号 id（Claude 兼容旧字段 lastDraftAccount） */
export function rememberedDraftAccountForEngine(
  boot: Pick<Bootstrap, 'lastDraftAccount' | 'lastDraftAccounts'> | null | undefined,
  engine: DraftEngineId,
): string | null {
  const fromMap = boot?.lastDraftAccounts?.[engine];
  if (fromMap) return fromMap;
  return engine === 'claude' ? boot?.lastDraftAccount ?? null : null;
}

/** 不可变更新 boot 里的上次主代理类型；无变化返回原引用 */
export function withRememberedDraftEngine<T extends Pick<Bootstrap, 'lastDraftEngine'>>(boot: T, engine: DraftEngineId): T {
  return boot.lastDraftEngine === engine ? boot : { ...boot, lastDraftEngine: engine };
}

/** 不可变更新 boot 里指定主代理类型的上次账号（Claude 同步更新兼容字段 lastDraftAccount）；无变化返回原引用 */
export function withRememberedDraftAccount<T extends Pick<Bootstrap, 'lastDraftAccount' | 'lastDraftAccounts'>>(
  boot: T,
  engine: DraftEngineId,
  account: string | null,
): T {
  const prevMap = boot.lastDraftAccounts ?? {};
  const prevVal = prevMap[engine] ?? null;
  const legacyChanged = engine === 'claude' && (boot.lastDraftAccount ?? null) !== account;
  if (prevVal === account && !legacyChanged) return boot;
  const nextMap = { ...prevMap };
  if (account) nextMap[engine] = account;
  else delete nextMap[engine];
  return {
    ...boot,
    ...(engine === 'claude' ? { lastDraftAccount: account } : {}),
    lastDraftAccounts: nextMap,
  };
}

export interface ModelSource {
  list: readonly ModelListItem[] | null | undefined;
  map: ApiModelMap | null;
}

/** 记忆里的上次新会话账号是否还能用：已删除 / 停用 / 未登录的忽略 */
export function rememberedDraftAccount(id: string | null | undefined, list: readonly AccountEntry[] | null | undefined): string | null {
  if (!id || !list) return null;
  const a = list.find((x) => x.id === id);
  return a && !a.disabled && a.loggedIn ? a.id : null;
}

/**
 * 新草稿要预选的账号：记忆账号可用时返回它；sync = 它不是全局当前账号，需要像底栏手动选一样调 setDraftAccount
 * （让预热进程和上下文面板也换到这个账号）。是全局当前账号时只设前端状态，不发请求。
 */
export function draftPreselect(
  last: string | null | undefined,
  list: readonly AccountEntry[] | null | undefined,
): { account: string; sync: boolean } | null {
  const account = rememberedDraftAccount(last, list);
  if (!account) return null;
  return { account, sync: !list!.find((a) => a.id === account)!.active };
}

/** 模型菜单所用的账号：草稿且底栏选了（还在列表里的）账号时用它，否则用会话账号 */
export function draftModelAccount(
  list: readonly AccountEntry[] | null | undefined,
  sessionAccount: AccountEntry | undefined,
  draftPick: string | null,
): AccountEntry | undefined {
  if (!draftPick) return sessionAccount;
  return list?.find((a) => a.id === draftPick) ?? sessionAccount;
}

/**
 * 当前模型在不在该账号的可选模型里；null = 判断不了（没拉到 CLI 列表也没有映射，菜单用的是内置表），此时不动配置。
 * 空数组表示已加载但没有模型，按「不可用」处理；缺失/未加载才返回 null。
 */
export function modelAvailable(model: string, src: ModelSource, engine?: DraftEngineId): boolean | null {
  const dynamic = engine === 'pi';
  const list = src.list;
  if (!Array.isArray(list) || !list.length) {
    if (!hasModelMapping(src.map)) {
      return Array.isArray(list) ? false : null;
    }
    const { primary, more } = menuModels(list, src.map);
    const cur = dynamic ? model : (findModel(model, list)?.value ?? model);
    return [...primary, ...more].some((m) => m.id === cur || m.id === model);
  }
  if (dynamic) {
    if (hasModelMapping(src.map)) {
      const { primary, more } = menuModels(list, src.map);
      return [...primary, ...more].some((m) => m.id === model);
    }
    return list.some((m) => m.value === model);
  }
  const { primary, more } = menuModels(list, src.map);
  const cur = findModel(model, list)?.value ?? model;
  return [...primary, ...more].some((m) => m.id === cur || m.id === model);
}

function firstModelFor(src: ModelSource, engine?: DraftEngineId): { id: string; item?: ModelListItem } | undefined {
  const dynamic = engine === 'pi';
  const list = src.list;
  if (Array.isArray(list) && !list.length && !hasModelMapping(src.map)) return undefined;
  if (dynamic) {
    if (!Array.isArray(list) || !list.length) return undefined;
    return { id: list[0]!.value, item: list[0]! };
  }
  const { primary, more } = menuModels(src.list, src.map);
  const first = primary[0] ?? more[0];
  if (!first) return undefined;
  const item = Array.isArray(list) ? findModel(first.id, list) : undefined;
  return { id: first.id, item };
}

/**
 * 强度按模型收敛：Codex、CodeBuddy、DeepSeek Harness、Kiro 按真实档位（不支持回 default），Pi 按模型动态元数据，其余沿用旧 clampEffort
 */
function fitEffortForConfig(effort: SessionConfig['effort'], model: string, src: ModelSource, engine?: DraftEngineId): SessionConfig['effort'] {
  if (followsModelEffort(engine)) return fitCodexEffort(effort, codexModelEfforts(model, src.list));
  if (engine !== 'pi') return clampEffort(effort, effortsFor(model, src.list));
  if (!Array.isArray(src.list)) return effort;
  const item = src.list.find((m) => m.value === model);
  if (!item) return effort;
  return (fitEffortForModel(effort, item, undefined, 'none') ?? effort) as SessionConfig['effort'];
}

/**
 * 当前模型不在可选模型里：先换成全局 defaults 的模型与强度（该账号可用时），再不行换成可选列表的第一项；
 * 强度按新模型收敛。当前模型可用或判断不了时原样返回同一个对象
 */
export function fitConfigToModels(config: SessionConfig, src: ModelSource, fallback?: SessionConfig | null, engine?: SessionConfig['engine']): SessionConfig {
  const activeEngine = engine ?? config.engine;
  if (modelAvailable(config.model, src, activeEngine) !== false) {
    if (!followsModelEffort(activeEngine)) return config;
    const effort = fitCodexEffort(config.effort, codexModelEfforts(config.model, src.list));
    return effort === config.effort ? config : { ...config, effort };
  }
  if (fallback && fallback.model !== config.model && modelAvailable(fallback.model, src, activeEngine)) {
    return { ...config, model: fallback.model, effort: fitEffortForConfig(fallback.effort, fallback.model, src, activeEngine) };
  }
  const first = firstModelFor(src, activeEngine);
  if (!first || first.id === config.model) return config;
  return { ...config, model: first.id, effort: fitEffortForConfig(config.effort, first.id, src, activeEngine) };
}

/** 切到某账号时的配置：有记忆选回记忆的模型与强度（权限模式、Ultracode 等保持），再按可选模型兜底（同 fitConfigToModels） */
export function configForAccount(
  config: SessionConfig,
  memory: SessionConfig | undefined,
  src: ModelSource,
  fallback?: SessionConfig | null,
  engine?: SessionConfig['engine'],
): SessionConfig {
  const base = memory && (memory.model !== config.model || memory.effort !== config.effort)
    ? { ...config, model: memory.model, effort: memory.effort }
    : config;
  const fit = fitConfigToModels(base, src, fallback, engine);
  const activeEngine = engine ?? config.engine;
  if (activeEngine !== 'pi') return fit;
  const effort = fitEffortForConfig(fit.effort, fit.model, src, activeEngine);
  return effort === fit.effort ? fit : { ...fit, effort };
}

export interface DraftModelMemoryArgs {
  engine?: SessionConfig['engine'];
  /** 当前是新会话草稿时为草稿 id，否则 null（不做任何事） */
  draftId: string | null;
  /** 草稿的有效账号 id；账号列表没加载时为 null */
  account: string | null;
  /** 按账号记住的配置；bootstrap 还没回来时为 undefined（先不处理，免得回来后不再选回） */
  memory: Record<string, SessionConfig> | undefined;
  list: readonly ModelListItem[] | null | undefined;
  map: ApiModelMap | null;
  /** 非 Claude 的模型列表是否还在加载：加载中不覆盖当前模型 / 强度 */
  loading?: boolean;
  /** 新建会话（沿用同一个草稿 id）时递增，强制重新选回记忆 */
  epoch: number;
  /** 全局 defaults：当前模型不在该账号可选模型里时优先回落到它 */
  fallback?: SessionConfig | null;
  setConfig: Dispatch<SetStateAction<SessionConfig>>;
  /** 已选中别的会话但还没渲染到（启动时自动打开）：本次渲染的 draftId 已过时，不能再写配置 */
  superseded?: () => boolean;
}

export function useDraftModelMemory({ engine = 'claude', draftId, account, memory, list, map, loading = false, epoch, fallback, setConfig, superseded }: DraftModelMemoryArgs): void {
  const applied = useRef<string | null>(null);
  // 切号等待新列表时配置会先清空（防提交旧账号模型）；记住切换前仍有效的选择，列表到达且该账号无记忆时恢复
  const pending = useRef<{ engine: DraftEngineId; model: string; effort: string } | null>(null);
  useEffect(() => {
    if (!draftId) {
      applied.current = null;
      pending.current = null;
      return;
    }
    if (!memory || superseded?.()) return;
    const key = [epoch, draftId, engine, account].join(':');
    if (engine !== 'claude') {
      const first = list?.[0];
      if (!first) {
        // Codex 等加载中（或切账号等新列表）不覆盖当前选择；等列表到了再按模型能力收敛
        if (followsModelEffort(engine) && loading) return;
        // Pi 切账号等待新列表时不能继续提交上个账号的模型。
        setConfig((c) => {
          if (engine === 'pi' && c.model && c.engine === engine) {
            pending.current = { engine, model: c.model, effort: c.effort };
          }
          return c.model || c.engine !== engine
            ? { engine, model: '', effort: initialEffort(engine), permissionMode: c.permissionMode }
            : c;
        });
        applied.current = null;
        return;
      }
      const reset = applied.current !== key;
      applied.current = key;
      const remembered = memory[engine + ':' + (account ?? '')] ?? memory[engine + ':'];
      const pendingPref = engine === 'pi' && reset ? pending.current : null;
      if (reset) pending.current = null;
      setConfig((c) => {
        const pref = reset || c.engine !== engine
          ? (engine === 'pi' ? (remembered?.model ? remembered : c) : remembered)
          : c;
        if (followsModelEffort(engine)) {
          const match = list.find((m) => m.value === pref?.model);
          const model = match ?? list.find((m) => m.isDefault) ?? first;
          const effort = match && pref ? fitCodexEffort(pref.effort, match.efforts) : 'default';
          if (c.engine === engine && c.model === model.value && c.effort === effort && !c.ultracode) return c;
          return { engine, model: model.value, effort, permissionMode: c.permissionMode };
        }
        if (engine !== 'pi') {
          const match = list.find((m) => m.value === pref?.model);
          const model = match ?? first;
          const effort = clampEffort(match && pref ? pref.effort : 'medium', model.efforts ?? null);
          if (c.engine === engine && c.model === model.value && c.effort === effort && !c.ultracode) return c;
          return { engine, model: model.value, effort, permissionMode: c.permissionMode };
        }
        let match = pref?.model ? list.find((m) => m.value === pref.model) : undefined;
        let preferredEffort: string | undefined = pref?.effort;
        if (!match && pendingPref && !remembered?.model) {
          const pm = list.find((m) => m.value === pendingPref.model);
          if (pm) {
            match = pm;
            preferredEffort = pendingPref.effort;
          }
        }
        if (!match && fallback) {
          const fb = list.find((m) => m.value === fallback.model);
          if (fb) {
            match = fb;
            preferredEffort = fallback.effort;
          }
        }
        const model = match ?? first;
        const effort = preferredEffort
          ? (fitEffortForModel(preferredEffort, model, undefined, 'none') ?? preferredEffort)
          : (fitEffortForModel(undefined, model, undefined, 'none') ?? 'medium');
        if (c.engine === engine && c.model === model.value && c.effort === effort && !c.ultracode) return c;
        return { engine, model: model.value, effort: effort as SessionConfig['effort'], permissionMode: c.permissionMode };
      });
      return;
    }
    if (!account) return;
    const src: ModelSource = { list, map };
    if (applied.current !== key) {
      applied.current = key;
      setConfig((c) => configForAccount(c, memory[account], src, fallback, engine));
    } else {
      // 同一账号：可选模型列表后到时再兜底一次（不覆盖用户刚选的合法模型）
      setConfig((c) => fitConfigToModels(c, src, fallback, engine));
    }
    // superseded 每次渲染都是新函数，只在 effect 执行时读，不作为触发条件
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, draftId, account, memory, list, map, loading, epoch, fallback, setConfig]);
}
