import { describe, expect, it, vi } from 'vitest';
import type { DelegateModelList, SubagentAccountOption, SubagentRoute } from '@cosyee/shared';
import type { MenuEntry, MenuItem } from '../menus/Menu';
import { buildRouteControls, normalizeRouteStepEffort } from './routeControls';

const ASTRAL_MODELS: DelegateModelList = {
  models: [
    { value: 'astra', displayName: 'Astra', efforts: ['persistent', 'ultra', 'max', 'xhigh', 'high', 'medium', 'low'], defaultEffort: 'low' },
    { value: 'mini', displayName: 'Mini', efforts: ['low', 'high'], defaultEffort: 'high' },
    { value: 'plain', displayName: 'Plain', efforts: [] },
  ],
  current: { model: 'astra', effort: 'medium' },
  at: 0,
};

const accounts: SubagentAccountOption[] = [
  { backend: 'codex', id: 'acc', label: 'Codex 账号', group: 'codex' },
];

const item = (entries: MenuEntry[], key: string) => entries.find((e) => 'key' in e && e.key === key) as MenuItem | undefined;
const entries = (es: MenuEntry[]) => es.filter((e): e is MenuItem => e.kind === undefined);

describe('Codex 委派路线思考强度', () => {
  const route = (patch: Partial<SubagentRoute> = {}): SubagentRoute => ({
    backend: 'codex', group: 'codex', model: null, effort: null, ...patch,
  });
  const controls = (
    r: SubagentRoute,
    over: Partial<Parameters<typeof buildRouteControls>[0]> = {},
  ) => buildRouteControls({
    route: r,
    defaultAccountId: 'acc',
    onChangeRoute: vi.fn(),
    delegateModels: { 'codex:acc': { list: ASTRAL_MODELS, error: null, loading: false } },
    ...over,
  });

  it('只列真实档位 + 默认项；默认项写模型实际默认档位，持续在最后并带说明，无推荐徽标', () => {
    const c = controls(route());
    expect(c.showEffort).toBe(true);
    expect(c.effortText).toBe('默认');
    const effortRows = entries(c.effortItems);
    expect(effortRows.map((e) => e.key)).toEqual([
      'default', 'e:low', 'e:medium', 'e:high', 'e:xhigh', 'e:max', 'e:ultra', 'e:persistent',
    ]);
    expect(effortRows.map((e) => e.label)).toEqual(['默认', '低', '中等', '高', '超高', '最高', '极高', '持续']);
    expect(effortRows[0]!.note).toBe('模型默认：低');
    expect(effortRows[0]!.checked).toBe(true);
    expect(effortRows.at(-1)!.note).toBe('适合长时间任务');
    expect(effortRows.every((e) => !e.badge)).toBe(true);
  });

  it('选中模型时默认项显示该模型的 defaultEffort；点击档位提交真实 DelegateEffort', () => {
    const onChangeRoute = vi.fn();
    const c = controls(route({ model: 'mini', effort: 'high' }), { onChangeRoute });
    const effortRows = entries(c.effortItems);
    expect(effortRows.map((e) => e.key)).toEqual(['default', 'e:low', 'e:high']);
    expect(effortRows[0]!.note).toBe('模型默认：高');
    expect(effortRows[0]!.checked).toBe(false);
    expect(effortRows.find((e) => e.key === 'e:high')!.checked).toBe(true);
    const c2 = controls(route(), { onChangeRoute });
    entries(c2.effortItems).find((e) => e.key === 'e:persistent')!.onSelect!();
    expect(onChangeRoute).toHaveBeenLastCalledWith({
      backend: 'codex', group: 'codex', model: null, effort: 'persistent',
    });
  });

  it('换模型时已支持档位保留，不支持回默认 null（不再就近取档）', () => {
    const onChange = vi.fn();
    const high = controls(route({ model: 'astra', effort: 'high' }), { onChangeRoute: onChange });
    item(high.modelItems, 'm:mini')!.onSelect!();
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'mini', effort: 'high' }));

    const onChange2 = vi.fn();
    const persistent = controls(route({ model: 'astra', effort: 'persistent' }), { onChangeRoute: onChange2 });
    item(persistent.modelItems, 'm:mini')!.onSelect!();
    expect(onChange2).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'mini', effort: null }));
  });

  it('Kiro 不接受强度：模型自带档位也不显示强度选项', () => {
    const c = controls(route({ backend: 'kirocli', group: 'kirocli', model: 'astra' }), {
      delegateModels: { 'kirocli:acc': { list: ASTRAL_MODELS, error: null, loading: false } },
    });
    expect(c.showEffort).toBe(false);
  });

  it('模型没有提供档位或列表未加载时不伪造选项；standalone 的默认项仍叫「默认」', () => {
    const plain = controls(route({ model: 'plain' }));
    expect(plain.showEffort).toBe(false);
    expect(entries(plain.effortItems).map((e) => e.label)).toEqual(['默认']);

    const loading = buildRouteControls({
      route: route(),
      defaultAccountId: 'acc',
      onChangeRoute: vi.fn(),
      delegateModels: { 'codex:acc': { list: null, error: null, loading: true } },
    });
    expect(entries(loading.effortItems).map((e) => e.label)).toEqual(['默认']);

    const standalone = controls(route(), { standalone: true });
    expect(entries(standalone.effortItems)[0]!.label).toBe('默认');
    expect(standalone.effortText).toBe('默认');
  });

  it('normalizeRouteStepEffort：列表刷新后不支持的 Codex 档位回 null，能力未知保留原值', () => {
    const models = { 'codex:acc': { list: ASTRAL_MODELS, error: null, loading: false } };
    expect(normalizeRouteStepEffort(route({ model: 'astra', effort: 'persistent' }), accounts, undefined, models)).toBe('persistent');
    expect(normalizeRouteStepEffort(route({ model: 'astra', effort: 'none' }), accounts, undefined, models)).toBeNull();
    expect(normalizeRouteStepEffort(route({ model: 'plain', effort: 'max' }), accounts, undefined, models)).toBeNull();
    expect(normalizeRouteStepEffort(route({ model: 'unknown', effort: 'max' }), accounts, undefined, models)).toBe('max');
    expect(normalizeRouteStepEffort(route({ model: 'astra', effort: 'max' }), accounts, undefined, undefined)).toBe('max');
    expect(normalizeRouteStepEffort(route({ backend: 'agy', model: 'astra', effort: 'max' }), accounts, undefined, models)).toBe('max');
  });
});
