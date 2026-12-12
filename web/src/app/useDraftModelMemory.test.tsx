// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountEntry, ApiModelMap, CliModel, SessionConfig } from '@cosyee/shared';
import {
  configForAccount,
  draftModelAccount,
  draftPreselect,
  fitConfigToModels,
  modelAvailable,
  rememberedDraftAccount,
  useDraftModelMemory,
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
});
