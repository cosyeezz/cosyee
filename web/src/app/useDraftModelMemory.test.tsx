// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountEntry, ApiModelMap, CliModel, ModelListItem, SessionConfig } from '@cosyee/shared';
import {
  configForAccount,
  draftModelAccount,
  draftPreselect,
  fitConfigToModels,
  modelAvailable,
  rememberedDraftAccount,
  rememberedDraftAccountForEngine,
  rememberedDraftEngine,
  useDraftModelMemory,
  withRememberedDraftAccount,
  withRememberedDraftEngine,
  type DraftModelMemoryArgs,
} from './useDraftModelMemory';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const acc = (id: string, over: Partial<AccountEntry> = {}): AccountEntry => ({
  id, label: '', name: id, plan: null, loggedIn: true, active: false, isDefault: id === 'default', ...over,
});

/** CodeBuddy 类映射账号：只映射了 sonnet，另有自定义条目 ds */
const cbMap: ApiModelMap = { alias: { sonnet: { id: 'glm-5' } }, extra: [{ id: 'deepseek-v3.2', label: 'ds' }] };
const subList: CliModel[] = [
  { value: 'opus', displayName: 'Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'sonnet', displayName: 'Sonnet', efforts: ['low', 'medium', 'high'] },
  { value: 'haiku', displayName: 'Haiku' },
];

describe('纯函数', () => {
  it('rememberedDraftAccount：已删除 / 停用 / 未登录的忽略', () => {
    const list = [acc('default', { active: true }), acc('cb000001'), acc('off00001', { disabled: true }), acc('nolog001', { loggedIn: false })];
    expect(rememberedDraftAccount('cb000001', list)).toBe('cb000001');
    expect(rememberedDraftAccount('off00001', list)).toBeNull();
    expect(rememberedDraftAccount('nolog001', list)).toBeNull();
    expect(rememberedDraftAccount('gone0001', list)).toBeNull();
    expect(rememberedDraftAccount(null, list)).toBeNull();
    expect(rememberedDraftAccount('cb000001', null)).toBeNull();
  });

  it('draftPreselect：记忆账号不是全局当前账号时要同步 setDraftAccount，是当前账号时只设前端状态', () => {
    const list = [acc('default', { active: true }), acc('cb000001'), acc('off00001', { disabled: true })];
    expect(draftPreselect('cb000001', list)).toEqual({ account: 'cb000001', sync: true });
    expect(draftPreselect('default', list)).toEqual({ account: 'default', sync: false });
    expect(draftPreselect('off00001', list)).toBeNull();
    expect(draftPreselect('gone0001', list)).toBeNull();
    expect(draftPreselect(null, list)).toBeNull();
    expect(draftPreselect('cb000001', null)).toBeNull();
  });

  it('rememberedDraftEngine / rememberedDraftAccountForEngine：按主代理类型分别读取与兼容旧字段', () => {
    expect(rememberedDraftEngine(null)).toBe('claude');
    expect(rememberedDraftEngine({})).toBe('claude');
    expect(rememberedDraftEngine({ lastDraftEngine: 'agy' })).toBe('agy');
    expect(rememberedDraftEngine({ lastDraftEngine: 'codex' })).toBe('codex');
    expect(rememberedDraftEngine({ lastDraftEngine: 'pi' })).toBe('pi');
    expect(rememberedDraftEngine({ lastDraftEngine: 'unknown' as never })).toBe('claude');

    const legacy = { lastDraftAccount: 'c0000001' };
    expect(rememberedDraftAccountForEngine(legacy, 'claude')).toBe('c0000001');
    expect(rememberedDraftAccountForEngine(legacy, 'agy')).toBeNull();

    const multi = {
      lastDraftAccount: 'c0000001',
      lastDraftAccounts: { claude: 'c0000002', agy: 'a0000001', codex: 'x0000001' },
    };
    expect(rememberedDraftAccountForEngine(multi, 'claude')).toBe('c0000002');
    expect(rememberedDraftAccountForEngine(multi, 'agy')).toBe('a0000001');
    expect(rememberedDraftAccountForEngine(multi, 'codex')).toBe('x0000001');
    expect(rememberedDraftAccountForEngine(multi, 'pi')).toBeNull();
  });

  it('withRememberedDraftEngine / withRememberedDraftAccount：不可变更新，各类型互不干扰', () => {
    const boot = { lastDraftEngine: 'claude' as const, lastDraftAccount: null as string | null, lastDraftAccounts: {} };
    expect(withRememberedDraftEngine(boot, 'claude')).toBe(boot);
    const b1 = withRememberedDraftEngine(boot, 'agy');
    expect(b1.lastDraftEngine).toBe('agy');

    const b2 = withRememberedDraftAccount(b1, 'agy', 'a0000001');
    expect(b2.lastDraftAccounts).toEqual({ agy: 'a0000001' });
    expect(b2.lastDraftAccount).toBeNull();
    expect(withRememberedDraftAccount(b2, 'agy', 'a0000001')).toBe(b2);

    const b3 = withRememberedDraftAccount(b2, 'claude', 'c0000001');
    expect(b3.lastDraftAccount).toBe('c0000001');
    expect(b3.lastDraftAccounts).toEqual({ agy: 'a0000001', claude: 'c0000001' });

    const b4 = withRememberedDraftAccount(b3, 'agy', null);
    expect(b4.lastDraftAccount).toBe('c0000001');
    expect(b4.lastDraftAccounts).toEqual({ claude: 'c0000001' });
  });

  it('draftModelAccount：草稿切账号后模型菜单跟着底栏选的账号走', () => {
    const active = acc('default', { active: true });
    const cb = acc('cb000001', { api: { baseUrl: 'http://127.0.0.1:1', models: cbMap } as AccountEntry['api'] });
    const list = [active, cb];
    expect(draftModelAccount(list, active, null)).toBe(active);
    expect(draftModelAccount(list, active, 'cb000001')).toBe(cb);
    // 选的账号已不在列表：退回会话账号
    expect(draftModelAccount(list, active, 'gone0001')).toBe(active);
  });

  it('modelAvailable / fitConfigToModels：不在可选模型里才回落到第一项，判断不了时不动', () => {
    expect(modelAvailable('opus', { list: null, map: null })).toBeNull();
    expect(modelAvailable('opus', { list: null, map: cbMap })).toBe(false);
    expect(modelAvailable('deepseek-v3.2', { list: null, map: cbMap })).toBe(true);
    expect(modelAvailable('opus', { list: subList, map: null })).toBe(true);

    const cfg: SessionConfig = { model: 'opus', effort: 'max', permissionMode: 'plan' };
    expect(fitConfigToModels(cfg, { list: null, map: null })).toBe(cfg);
    expect(fitConfigToModels(cfg, { list: subList, map: null })).toBe(cfg);
    expect(fitConfigToModels(cfg, { list: null, map: cbMap })).toEqual({ model: 'sonnet', effort: 'max', permissionMode: 'plan' });
    // 有 CLI 列表时强度按新模型收敛
    const fable: SessionConfig = { model: 'fable', effort: 'max' };
    expect(fitConfigToModels(fable, { list: subList, map: null })).toEqual({ model: 'opus', effort: 'max' });
    expect(fitConfigToModels({ model: 'ghost', effort: 'max' }, { list: subList.slice(1), map: null })).toEqual({ model: 'sonnet', effort: 'high' });
  });

  it('fitConfigToModels：不可用时先回落全局 defaults（该账号可用时），再不行取第一项', () => {
    const cfg: SessionConfig = { model: 'deepseek-v3.2', effort: 'low', permissionMode: 'plan' };
    // defaults 在订阅列表里：用 defaults 的模型与强度（强度按新模型收敛）
    expect(fitConfigToModels(cfg, { list: subList, map: null }, { model: 'sonnet', effort: 'max' }))
      .toEqual({ model: 'sonnet', effort: 'high', permissionMode: 'plan' });
    // defaults 也不在可选模型里：取第一项
    expect(fitConfigToModels({ model: 'opus', effort: 'high' }, { list: null, map: cbMap }, { model: 'haiku', effort: 'low' }))
      .toEqual({ model: 'sonnet', effort: 'high' });
    // 映射账号可用 defaults 里的自定义条目
    expect(fitConfigToModels({ model: 'opus', effort: 'high' }, { list: null, map: cbMap }, { model: 'deepseek-v3.2', effort: 'medium' }))
      .toEqual({ model: 'deepseek-v3.2', effort: 'medium' });
    // 当前模型可用时不看 defaults
    const ok: SessionConfig = { model: 'opus', effort: 'high' };
    expect(fitConfigToModels(ok, { list: subList, map: null }, { model: 'sonnet', effort: 'low' })).toBe(ok);
    // 记忆模型失效时也走同样的回落
    expect(configForAccount(ok, { model: 'ghost', effort: 'low' }, { list: subList, map: null }, { model: 'sonnet', effort: 'medium' }))
      .toEqual({ model: 'sonnet', effort: 'medium' });
  });

  it('configForAccount：有记忆选回记忆的模型与强度，保留权限模式', () => {
    const cfg: SessionConfig = { model: 'opus', effort: 'high', permissionMode: 'plan', ultracode: true };
    expect(configForAccount(cfg, { model: 'deepseek-v3.2', effort: 'low' }, { list: null, map: cbMap }))
      .toEqual({ model: 'deepseek-v3.2', effort: 'low', permissionMode: 'plan', ultracode: true });
    expect(configForAccount(cfg, undefined, { list: subList, map: null })).toBe(cfg);
  });

  it('动态 Pi：模型可用性区分空表与未加载，回落取 model.defaultEffort，空 efforts 用 none', () => {
    const piList: ModelListItem[] = [
      { value: 'p/a', displayName: 'A', efforts: ['low', 'high'], defaultEffort: 'high' },
      { value: 'p/b', displayName: 'B', efforts: [] },
    ];
    expect(modelAvailable('p/a', { list: [], map: null }, 'pi')).toBe(false);
    expect(modelAvailable('p/a', { list: undefined, map: null }, 'pi')).toBeNull();
    expect(modelAvailable('p/gone', { list: piList, map: null }, 'pi')).toBe(false);
    expect(modelAvailable('p/a', { list: piList, map: null }, 'pi')).toBe(true);

    const gone: SessionConfig = { model: 'p/gone', effort: 'medium' };
    expect(fitConfigToModels(gone, { list: piList, map: null }, null, 'pi')).toEqual({ model: 'p/a', effort: 'high' });
    expect(fitConfigToModels(gone, { list: [], map: null }, null, 'pi')).toBe(gone);
    expect(fitConfigToModels(gone, { list: piList, map: null }, { model: 'p/a', effort: 'medium' }, 'pi'))
      .toEqual({ model: 'p/a', effort: 'high' });
    expect(fitConfigToModels(gone, { list: piList, map: null }, { model: 'p/a', effort: 'low' }, 'pi'))
      .toEqual({ model: 'p/a', effort: 'low' });
    expect(fitConfigToModels(gone, { list: [piList[1]!], map: null }, null, 'pi'))
      .toEqual({ model: 'p/b', effort: 'none' });
    expect(configForAccount(
      { model: 'x', effort: 'low' },
      { model: 'p/a', effort: 'high' },
      { list: piList, map: null },
      null,
      'pi',
    )).toEqual({ model: 'p/a', effort: 'high' });
  });

  it('Codex：models 列表按真实档位收敛（支持保留 / 不支持回 default / 能力未知保留）', () => {
    const list: CliModel[] = [
      { value: 'astra', displayName: 'Astra', efforts: ['low', 'medium', 'high', 'persistent'] },
      { value: 'mini', displayName: 'Mini', efforts: ['low', 'high'] },
      { value: 'unknown', displayName: 'Unknown' },
    ];
    const src = { list, map: null };
    expect(fitConfigToModels({ engine: 'codex', model: 'astra', effort: 'persistent' }, src, null, 'codex'))
      .toEqual({ engine: 'codex', model: 'astra', effort: 'persistent' });
    expect(fitConfigToModels({ engine: 'codex', model: 'astra', effort: 'max' }, src, null, 'codex'))
      .toEqual({ engine: 'codex', model: 'astra', effort: 'default' });
    expect(fitConfigToModels({ engine: 'codex', model: 'unknown', effort: 'max' }, src, null, 'codex'))
      .toEqual({ engine: 'codex', model: 'unknown', effort: 'max' });
    expect(fitConfigToModels({ engine: 'codex', model: 'ghost', effort: 'max' }, src, { model: 'mini', effort: 'high' }, 'codex'))
      .toEqual({ engine: 'codex', model: 'mini', effort: 'high' });
    expect(fitConfigToModels({ engine: 'codex', model: 'ghost', effort: 'high' }, src, { model: 'mini', effort: 'medium' }, 'codex'))
      .toEqual({ engine: 'codex', model: 'mini', effort: 'default' });
    expect(configForAccount(
      { engine: 'codex', model: 'astra', effort: 'high', permissionMode: 'plan' },
      { model: 'mini', effort: 'medium' }, src, null, 'codex',
    )).toEqual({ engine: 'codex', model: 'mini', effort: 'default', permissionMode: 'plan' });
    expect(configForAccount(
      { engine: 'codex', model: 'astra', effort: 'high' },
      { model: 'astra', effort: 'persistent' }, src, null, 'codex',
    )).toEqual({ engine: 'codex', model: 'astra', effort: 'persistent' });
  });
});

describe('useDraftModelMemory', () => {
  let root: Root | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
  });

  type Props = Omit<DraftModelMemoryArgs, 'setConfig'>;
  function mount(initial: SessionConfig, props: Props) {
    const host = document.createElement('div');
    let current = initial;
    let setCfg: (c: SessionConfig) => void = () => {};
    function Probe(p: Props) {
      const [config, setConfig] = useState(initial);
      current = config;
      setCfg = setConfig;
      useDraftModelMemory({ ...p, setConfig });
      return null;
    }
    root = createRoot(host);
    act(() => root!.render(<Probe {...props} />));
    return {
      config: () => current,
      set: (c: SessionConfig) => act(() => setCfg(c)),
      rerender: (p: Props) => act(() => root!.render(<Probe {...p} />)),
    };
  }

  const memory: Record<string, SessionConfig> = { cb000001: { model: 'deepseek-v3.2', effort: 'low' } };
  const base: Props = { draftId: 'd1', account: 'default', memory, list: subList, map: null, epoch: 0 };

  it('同一账号按引擎隔离记忆，缺省取首项并限制强度', () => {
    const list: CliModel[] = [
      { value: 'a', displayName: 'A', efforts: ['low'] },
      { value: 'b', displayName: 'B', efforts: ['medium', 'high'] },
    ];
    const h = mount({ model: 'opus', effort: 'max', ultracode: true }, base);
    h.rerender({ ...base, engine: 'agy', list });
    expect(h.config()).toMatchObject({ engine: 'agy', model: 'a', effort: 'low' });
    expect(h.config().ultracode).toBeFalsy();
    const pi: Props = { ...base, engine: 'pi', list: [], memory: { 'pi:default': { model: 'b', effort: 'high' } } };
    h.rerender(pi);
    expect(h.config().model).toBe('');
    h.rerender({ ...pi, list });
    expect(h.config()).toMatchObject({ engine: 'pi', model: 'b', effort: 'high' });
  });

  it.each(['codebuddy', 'dsh', 'kirocli'] as const)('%s 没有记忆时取引擎标出的默认模型，强度跟随模型', (engine) => {
    const list: ModelListItem[] = [
      { value: 'a', displayName: 'A', efforts: ['low', 'high'] },
      { value: 'b', displayName: 'B', efforts: [], isDefault: true },
    ];
    const h = mount({ model: 'opus', effort: 'max' }, base);
    h.rerender({ ...base, engine, list });
    expect(h.config()).toMatchObject({ engine, model: 'b', effort: 'default' });
  });

  it('草稿切到有记忆的账号时选回记忆；切回没有记忆的账号时当前模型不合法则回落', () => {
    const h = mount({ model: 'opus', effort: 'high' }, base);
    expect(h.config()).toEqual({ model: 'opus', effort: 'high' });
    h.rerender({ ...base, account: 'cb000001', list: null, map: cbMap });
    expect(h.config()).toEqual({ model: 'deepseek-v3.2', effort: 'low' });
    h.rerender({ ...base, account: 'default' });
    expect(h.config()).toEqual({ model: 'opus', effort: 'low' }); // 默认账号没有记忆，ds 不在它的列表里，也没有 defaults → 回落到第一项
    // 有全局 defaults 且该账号可用：回落到 defaults
    h.rerender({ ...base, account: 'cb000001', list: null, map: cbMap });
    h.rerender({ ...base, account: 'default', fallback: { model: 'sonnet', effort: 'medium' } });
    expect(h.config()).toEqual({ model: 'sonnet', effort: 'medium' });
  });

  it('没有记忆且当前模型不在映射账号里：回落到第一项；可选列表后到时再兜底', () => {
    const h = mount({ model: 'opus', effort: 'high' }, { ...base, account: 'cb000002', memory: {}, list: null, map: null });
    expect(h.config().model).toBe('opus'); // 判断不了：不动
    h.rerender({ ...base, account: 'cb000002', memory: {}, list: null, map: cbMap });
    expect(h.config().model).toBe('sonnet');
    // 用户在同一账号上选了合法模型：不被覆盖
    h.set({ model: 'deepseek-v3.2', effort: 'medium' });
    h.rerender({ ...base, account: 'cb000002', memory: { ...memory }, list: null, map: cbMap });
    expect(h.config()).toEqual({ model: 'deepseek-v3.2', effort: 'medium' });
  });

  it('bootstrap 未到不处理；不是草稿时不动；新建会话（epoch 变）重新选回记忆', () => {
    const h = mount({ model: 'opus', effort: 'high' }, { ...base, account: 'cb000001', memory: undefined, map: cbMap, list: null });
    expect(h.config().model).toBe('opus');
    h.rerender({ ...base, account: 'cb000001', map: cbMap, list: null });
    expect(h.config().model).toBe('deepseek-v3.2');
    h.set({ model: 'sonnet', effort: 'high' });
    h.rerender({ ...base, draftId: null, account: 'cb000001', map: cbMap, list: null });
    expect(h.config().model).toBe('sonnet');
    h.rerender({ ...base, account: 'cb000001', map: cbMap, list: null, epoch: 1 });
    expect(h.config()).toEqual({ model: 'deepseek-v3.2', effort: 'low' });
  });

  const codexList: CliModel[] = [
    { value: 'astra', displayName: 'Astra', efforts: ['low', 'medium', 'high', 'persistent'] },
    { value: 'mini', displayName: 'Mini', efforts: ['low', 'high'] },
  ];
  const codexBase: Props = {
    draftId: 'd1', engine: 'codex', account: 'acc', memory: {}, list: null, map: null, loading: true, epoch: 0,
  };

  it('同一轮里靠前的 effect 已选中会话：不再按草稿改写它的配置', () => {
    const saved: SessionConfig = { engine: 'codex', model: 'astra', effort: 'high' };
    const selected = { current: false };
    let current: SessionConfig | null = null;
    function Probe({ ready }: { ready: boolean }) {
      const [config, setConfig] = useState<SessionConfig>({ model: 'opus', effort: 'high' });
      const [draftId, setDraftId] = useState<string | null>('unsaved');
      current = config;
      useEffect(() => {
        if (!ready) return;
        selected.current = true;
        setDraftId(null);
        setConfig(saved);
      }, [ready]);
      useDraftModelMemory({ ...codexBase, draftId, memory: ready ? {} : undefined, loading: false, setConfig, superseded: () => !!draftId && selected.current });
      return null;
    }
    root = createRoot(document.createElement('div'));
    act(() => root!.render(<Probe ready={false} />));
    act(() => root!.render(<Probe ready />));
    expect(current).toEqual(saved);
  });

  it('Codex 草稿：加载中不覆盖当前设置；列表到达后无记忆取第一项 + default', () => {
    const h = mount({ engine: 'codex', model: 'old', effort: 'high' }, codexBase);
    expect(h.config()).toEqual({ engine: 'codex', model: 'old', effort: 'high' });
    h.rerender({ ...codexBase, list: codexList, loading: false });
    expect(h.config()).toEqual({ engine: 'codex', model: 'astra', effort: 'default' });
  });

  it('Codex 草稿：记忆仍支持则保留，不支持 / 模型缺失则回 default', () => {
    const h = mount({ engine: 'codex', model: 'astra', effort: 'medium' }, {
      ...codexBase,
      memory: { 'codex:acc': { model: 'astra', effort: 'persistent' } },
      list: codexList,
      loading: false,
    });
    expect(h.config()).toEqual({ engine: 'codex', model: 'astra', effort: 'persistent' });

    h.rerender({
      ...codexBase,
      epoch: 1,
      memory: { 'codex:acc': { model: 'astra', effort: 'max' } },
      list: codexList,
      loading: false,
    });
    expect(h.config()).toEqual({ engine: 'codex', model: 'astra', effort: 'default' });

    h.rerender({
      ...codexBase,
      epoch: 1,
      memory: { 'codex:acc': { model: 'ghost', effort: 'persistent' } },
      list: codexList,
      loading: false,
    });
    expect(h.config()).toEqual({ engine: 'codex', model: 'astra', effort: 'default' });
  });

  it('Codex 草稿：空列表加载中保留当前选择，加载完成后清空模型并回 default', () => {
    const h = mount({ engine: 'codex', model: 'astra', effort: 'high' }, {
      ...codexBase,
      memory: {},
      list: [],
      loading: true,
    });
    expect(h.config()).toMatchObject({ engine: 'codex', model: 'astra', effort: 'high' });
    h.rerender({ ...codexBase, memory: {}, list: [], loading: false });
    expect(h.config()).toMatchObject({ engine: 'codex', model: '', effort: 'default' });
  });

  it('Pi 动态列表：缺失/空清空等待，恢复记忆与默认档；刷新保留有效值、移除回落', () => {
    const a: ModelListItem = { value: 'pa', displayName: 'A', efforts: ['low', 'high'], defaultEffort: 'high' };
    const b: ModelListItem = { value: 'pb', displayName: 'B', efforts: ['none', 'high'], defaultEffort: 'none' };
    const basePi: Props = { ...base, engine: 'pi', account: 'default', memory: {}, list: undefined, fallback: null };
    const h = mount({ model: 'old', effort: 'medium' }, basePi);
    expect(h.config()).toMatchObject({ engine: 'pi', model: '', effort: 'medium' });
    h.rerender({ ...basePi, list: [a, b] });
    expect(h.config()).toMatchObject({ engine: 'pi', model: 'pa', effort: 'high' });

    // 同 key 刷新（乱序）保留已选有效模型与强度
    h.set({ engine: 'pi', model: 'pb', effort: 'none' });
    h.rerender({ ...basePi, list: [b, a] });
    expect(h.config()).toMatchObject({ engine: 'pi', model: 'pb', effort: 'none' });

    // 强度被移除：落回模型 defaultEffort
    const bChanged: ModelListItem = { value: 'pb', displayName: 'B', efforts: ['high'], defaultEffort: 'high' };
    h.rerender({ ...basePi, list: [bChanged, a] });
    expect(h.config()).toMatchObject({ engine: 'pi', model: 'pb', effort: 'high' });

    // 模型被移除：优先全局 defaults 里仍可用的模型，强度按新模型拟合
    h.rerender({ ...basePi, list: [a], fallback: { model: 'pa', effort: 'low' } });
    expect(h.config()).toMatchObject({ engine: 'pi', model: 'pa', effort: 'low' });

    // 新建会话 / 恢复：记忆里的动态强度值原样保留；空列表后恢复
    const bCustom: ModelListItem = { value: 'pb', displayName: 'B', efforts: ['high', 'custom'], defaultEffort: 'high' };
    h.rerender({
      ...basePi, list: [a, bCustom], epoch: 1,
      memory: { 'pi:default': { model: 'pb', effort: 'custom' as SessionConfig['effort'] } },
    });
    expect(h.config()).toMatchObject({ engine: 'pi', model: 'pb', effort: 'custom' });
    h.rerender({ ...basePi, list: [], epoch: 1, memory: { 'pi:default': { model: 'pb', effort: 'custom' as SessionConfig['effort'] } } });
    expect(h.config().model).toBe('');
    h.rerender({ ...basePi, list: [a, bCustom], epoch: 1, memory: { 'pi:default': { model: 'pb', effort: 'custom' as SessionConfig['effort'] } } });
    expect(h.config()).toMatchObject({ engine: 'pi', model: 'pb', effort: 'custom' });
  });

  it('Pi 重开 / 换号无记忆时保留仍有效的模型与强度，无效才回落；有记忆则选回记忆', () => {
    const a: ModelListItem = { value: 'pa', displayName: 'A', efforts: ['low', 'high'], defaultEffort: 'high' };
    const b: ModelListItem = { value: 'pb', displayName: 'B', efforts: ['high', 'low'], defaultEffort: 'low' };
    const h = mount(
      { engine: 'pi', model: 'pb', effort: 'high' },
      { ...base, engine: 'pi', account: 'default', memory: {}, list: [a, b], map: null },
    );
    expect(h.config()).toMatchObject({ engine: 'pi', model: 'pb', effort: 'high' });
    h.rerender({ ...base, engine: 'pi', account: 'other', memory: {}, list: [b, a], map: null });
    expect(h.config()).toMatchObject({ engine: 'pi', model: 'pb', effort: 'high' });
    h.rerender({ ...base, engine: 'pi', account: 'empty', memory: {}, list: [a], map: null });
    expect(h.config()).toMatchObject({ engine: 'pi', model: 'pa', effort: 'high' });
    h.rerender({
      ...base, engine: 'pi', account: 'saved', list: [b, a], map: null,
      memory: { 'pi:saved': { model: 'pb', effort: 'low' } },
    });
    expect(h.config()).toMatchObject({ engine: 'pi', model: 'pb', effort: 'low' });
    // 切号等待模型列表的空档先清空，列表到达且无记忆时恢复仍有效的旧选择
    h.rerender({ ...base, engine: 'pi', account: 'reopen', list: undefined, map: null, memory: {} });
    expect(h.config().model).toBe('');
    h.rerender({ ...base, engine: 'pi', account: 'reopen', list: [b, a], map: null, memory: {} });
    expect(h.config()).toMatchObject({ engine: 'pi', model: 'pb', effort: 'low' });
  });

  it('Pi 无可用档位（efforts=[]）时强度用 none；移除强度保留仍支持的旧值，否则落回新模型默认/最近档', () => {
    const plain: ModelListItem = { value: 'plain', displayName: 'Plain', efforts: [] };
    const h = mount(
      { model: 'old', effort: 'medium' },
      { ...base, engine: 'pi', account: 'default', memory: { 'pi:default': { model: 'plain', effort: 'medium' } }, list: [plain], fallback: null },
    );
    expect(h.config()).toMatchObject({ engine: 'pi', model: 'plain', effort: 'none' });

    const a: ModelListItem = { value: 'a', displayName: 'A', efforts: ['high', 'low'], defaultEffort: 'low' };
    const b: ModelListItem = { value: 'b', displayName: 'B', efforts: ['high'], defaultEffort: 'high' };
    const h2 = mount({ model: 'b', effort: 'high' }, { ...base, engine: 'pi', account: 'default', memory: {}, list: [b], map: null });
    expect(h2.config()).toMatchObject({ engine: 'pi', model: 'b', effort: 'high' });
    h2.rerender({ ...base, engine: 'pi', account: 'default', memory: {}, list: [a], map: null });
    expect(h2.config()).toMatchObject({ engine: 'pi', model: 'a', effort: 'high' });
    h2.set({ engine: 'pi', model: 'a', effort: 'low' });
    h2.rerender({
      ...base, engine: 'pi', account: 'default', memory: {},
      list: [{ ...a, efforts: ['high'], defaultEffort: 'low' }], map: null,
    });
    expect(h2.config()).toMatchObject({ engine: 'pi', model: 'a', effort: 'high' });
  });

  it('非 Pi（Agy）刷新行为保持旧逻辑', () => {
    const a: CliModel = { value: 'a', displayName: 'A', efforts: ['low'] };
    const b: CliModel = { value: 'b', displayName: 'B', efforts: ['high'] };
    const h = mount(
      { model: 'b', effort: 'high' },
      { ...base, engine: 'agy', account: 'default', memory: {}, list: [b], map: null },
    );
    expect(h.config()).toMatchObject({ engine: 'agy', model: 'b', effort: 'high' });
    h.rerender({ ...base, engine: 'agy', account: 'default', memory: {}, list: [a], map: null });
    expect(h.config()).toMatchObject({ engine: 'agy', model: 'a', effort: 'low' });
  });
});
