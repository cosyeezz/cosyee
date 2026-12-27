import { describe, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import type { CliModel } from '@cosyee/shared';
import { clampEffort, effortsFor, findModel, menuModels } from '@cosyee/shared';
import { engineModels } from '../../app/useEngineData';
import { validateEngineConfig } from '../../../../server/src/engine/validate';
import { buildModelMenu, effortSummary, modelHotkeys, modelSummary } from './modelMenuItems';
import type { MenuItem } from './Menu';

const cfg: SessionConfig = { model: 'sonnet', effort: 'medium' };

describe('modelSummary', () => {
  it('模型名 · 强度', () => {
    expect(modelSummary(cfg)).toBe('Sonnet 5.5 · 中等');
    expect(modelSummary({ ...cfg, effort: 'xhigh', ultracode: true })).toBe('Sonnet 5.5 · 超高 · Ultracode');
  });
  it('未知模型显示原 id', () => {
    expect(modelSummary({ model: 'foo', effort: 'low' })).toBe('foo · 低');
  });
});

describe('buildModelMenu', () => {
  const find = (items: ReturnType<typeof buildModelMenu>, key: string) => items.find((i) => i.key === key) as MenuItem;
  it.each([
    { id: 'invalid', name: 'Invalid', efforts: ['vendor/custom'] },
    { id: 'empty', name: 'Empty', efforts: [], unsupportedEfforts: ['none'] },
  ])('Pi 选中无可用档位的 $id 时提交服务端可接受的 none', meta => {
    const list = engineModels({ models: [meta] }, 'pi');
    const change = vi.fn();
    const items = buildModelMenu({ engine: 'pi', model: 'old', effort: 'high' }, change, true, { list });
    find(items, `m:${meta.id}`).onSelect!();
    const selected = change.mock.calls[0]![0];
    expect(selected).toEqual({ engine: 'pi', model: meta.id, effort: 'none' });
    expect(() => validateEngineConfig('pi', selected, [meta])).not.toThrow();
  });

  it('Pi 空列表不回落到内置模型，有列表时只显示声明的强度', () => {
    const pi = { ...cfg, engine: 'pi' as const, model: 'p' };
    expect(buildModelMenu(pi, vi.fn(), true, { list: [] })).toEqual([
      { kind: 'text', key: 'empty', text: '该账号暂无可用模型' },
    ]);
    const list = engineModels({ models: [
      { id: 'p', name: 'Pi' }, { id: 'q', name: 'Q', efforts: ['low', 'max'] },
    ] }, 'pi')!;
    expect(list[1]!.efforts).toEqual(['low', 'max']);
    const items = buildModelMenu(pi, vi.fn(), true, { list });
    expect(find(items, 'm:p').label).toBe('Pi');
    // 没有声明 efforts 的模型不伪造强度子菜单
    expect(find(items, 'effort')).toBeUndefined();
    const itemsQ = buildModelMenu({ ...pi, model: 'q', effort: 'low' }, vi.fn(), true, { list });
    expect(find(itemsQ, 'effort').submenu!.map((e) => e.key)).toEqual(['hint', 'e:low', 'e:max']);
  });

  it('Kiro 不显示服务端拒绝的强度', () => {
    const own = { ...cfg, engine: 'kirocli' as const, model: 'a', effort: 'default' };
    const list = [{ value: 'a', displayName: 'A', efforts: ['high'] }];
    expect(buildModelMenu(own, vi.fn())[0]?.key).toBe('loading');
    expect(find(buildModelMenu(own, vi.fn(), true, { list }), 'effort')).toBeUndefined();
    expect(modelSummary(own, { list })).toBe('A');
  });

  it.each(['codebuddy', 'dsh'] as const)('%s 保留安全的模型自定义档位，过滤重复和非法值', engine => {
    const list = engineModels({ models: [{ id: 'a', name: 'A', efforts: ['custom', 'low', 'custom', 'bad value', 'default'] }] }, engine)!;
    expect(list[0]?.efforts).toEqual(['low', 'custom']);
    const items = buildModelMenu({ engine, model: 'a', effort: 'custom' }, vi.fn(), false, { list });
    expect(find(items, 'effort').submenu!.map(e => e.key)).toEqual(['hint', 'e:default', 'e:low', 'e:custom']);
    expect(find(find(items, 'effort').submenu!, 'e:custom').checked).toBe(true);
  });

  it.each(['codebuddy', 'dsh'] as const)('%s：列表没到时写加载中；模型没有档位就不显示强度，有档位时多一项默认', (engine) => {
    const own = { ...cfg, engine, model: 'a', effort: 'default' as const };
    expect(buildModelMenu(own, vi.fn(), true, {})).toEqual([expect.objectContaining({ kind: 'text', text: '正在加载模型…' })]);
    const list = engineModels({ models: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B', efforts: ['low', 'high'] }] }, engine)!;
    expect(find(buildModelMenu(own, vi.fn(), true, { list }), 'effort')).toBeUndefined();
    expect(modelSummary(own, { list })).toBe('A');
    const keys = find(buildModelMenu({ ...own, model: 'b' }, vi.fn(), true, { list }), 'effort').submenu!.map((e) => e.key);
    expect(keys).toEqual(expect.arrayContaining(['e:default', 'e:low', 'e:high']));
    expect(modelSummary({ ...own, model: 'b' }, { list })).toBe('B · 默认');
  });

  it('engineModels：缺失/空列表区分，Pi 保留顺序与元数据并归一 off→none，非 Pi 保持旧过滤', () => {
    expect(engineModels(undefined, 'pi')).toBeUndefined();
    expect(engineModels({ models: [] }, 'pi')).toEqual([]);
    const list = engineModels({ models: [{
      id: 'vendor/m', name: 'M', description: '模型描述',
      efforts: ['high', 'off'], defaultEffort: 'off',
      effortDescriptions: { off: '关闭', high: '高强度' },
      unsupportedEfforts: ['ultra', 'persistent'], isDefault: true,
    }] }, 'pi')!;
    expect(list[0]).toMatchObject({
      value: 'vendor/m', displayName: 'M', description: '模型描述',
      efforts: ['high', 'none'], defaultEffort: 'none',
      effortDescriptions: { none: '关闭', high: '高强度' },
      unsupportedEfforts: ['ultra', 'persistent'], isDefault: true,
    });
    const partial = engineModels({ models: [
      { id: 'a', name: 'A', efforts: [] }, { id: 'b', name: 'B' },
    ] }, 'pi')!;
    expect(partial[0]!.efforts).toEqual([]);
    expect(partial[1]!.efforts).toBeUndefined();
    const legacy = engineModels({ models: [{ id: 'c', name: 'C', efforts: ['low', 'max'], defaultEffort: 'max' }] }, 'agy')!;
    expect(legacy[0]).toEqual({ value: 'c', displayName: 'C', efforts: ['low'] });
  });

  it('Pi 动态强度：保留返回顺序、短中文、悬停描述、默认档、未支持禁用及原因；未知值原名', () => {
    const list = engineModels({ models: [{
      id: 'vendor/m', name: 'M', description: '模型描述',
      efforts: ['high', 'off'], defaultEffort: 'off',
      effortDescriptions: {
        off: '关闭', high: '高强度',
        ultra: 'Maximum reasoning with automatic task delegation',
        persistent: 'Keep working on long-running tasks',
      },
      unsupportedEfforts: ['ultra', 'persistent'],
    }] }, 'pi')!;
    const config: SessionConfig = { engine: 'pi', model: 'vendor/m', effort: 'high' };
    const items = buildModelMenu(config, vi.fn(), true, { list });
    expect(find(items, 'm:vendor/m').label).toBe('M');
    expect(find(items, 'm:vendor/m').note).toBeUndefined();
    expect(find(items, 'm:vendor/m').tooltip).toBe('模型描述');
    expect(find(items, 'm:vendor/m').checked).toBe(true);
    const sub = find(items, 'effort').submenu!.filter((e): e is MenuItem => e.kind === undefined);
    expect(sub.map((e) => e.key)).toEqual(['e:high', 'e:none', 'e:ultra', 'e:persistent']);
    expect(sub[0]).toMatchObject({ label: '高', checked: true, tooltip: '高强度' });
    expect(sub[0]!.note).toBeUndefined();
    expect(sub[1]).toMatchObject({ label: '关闭', badge: '默认', checked: false });
    expect(sub[1]!.tooltip).toBeUndefined();
    expect(sub[1]!.note).toBeUndefined();
    expect(sub[2]).toMatchObject({
      label: '极致', disabled: true, note: '暂不可用',
      tooltip: '当前 pi 不支持该档位\nMaximum reasoning with automatic task delegation',
    });
    expect(sub[2]!.note).not.toContain('Maximum');
    expect(sub[2]!.onSelect).toBeUndefined();
    expect(sub[3]).toMatchObject({
      label: '持续', disabled: true, note: '暂不可用',
      tooltip: '当前 pi 不支持该档位\nKeep working on long-running tasks',
    });
    expect(effortSummary(config, { list })).toBe('高');
    expect(effortSummary({ ...config, effort: 'none' }, { list })).toBe('关闭');
    expect(effortSummary({ ...config, effort: 'ultra' as SessionConfig['effort'] }, { list })).toBeNull();
    expect(modelSummary(config, { list })).toBe('M · 高');
    expect(modelSummary({ ...config, effort: 'ultra' as SessionConfig['effort'] }, { list })).toBe('M');
    expect(modelSummary({ ...config, model: 'gone' }, { list })).toBe('gone（不可用）');

    // 未知值显示原名；未声明档位不补固定四档或内置模型
    const dynamic = engineModels({ models: [
      { id: 'p', name: 'P', efforts: ['off', 'custom', 'low'], defaultEffort: 'custom' },
      { id: 'q', name: 'Q', efforts: ['high'], defaultEffort: 'high' },
      { id: 'plain', name: 'Plain', efforts: [] },
    ] }, 'pi')!;
    const pItems = buildModelMenu({ engine: 'pi', model: 'p', effort: 'custom' as SessionConfig['effort'] }, vi.fn(), true, { list: dynamic });
    const pSub = find(pItems, 'effort').submenu!.filter((e): e is MenuItem => e.kind === undefined);
    expect(pSub.map((e) => e.key)).toEqual(['e:none', 'e:custom', 'e:low']);
    expect(pSub.map((e) => e.label)).toEqual(['关闭', 'custom', '低']);
    expect(pSub[1]).toMatchObject({ label: 'custom', checked: true, badge: '默认' });
    expect(buildModelMenu({ engine: 'pi', model: 'plain', effort: 'none' }, vi.fn(), true, { list: dynamic }).find((e) => e.key === 'effort')).toBeUndefined();
    const onChange = vi.fn();
    const qMenu = buildModelMenu({ engine: 'pi', model: 'p', effort: 'custom' as SessionConfig['effort'] }, onChange, true, { list: dynamic });
    find(qMenu, 'm:q').onSelect!();
    expect(onChange).toHaveBeenLastCalledWith({ engine: 'pi', model: 'q', effort: 'high' });
    const pickEffort = vi.fn();
    const effortMenu = buildModelMenu({ engine: 'pi', model: 'p', effort: 'low' }, pickEffort, true, { list: dynamic });
    (find(effortMenu, 'effort').submenu!.find((e) => e.kind === undefined && e.key === 'e:custom') as MenuItem).onSelect!();
    expect(pickEffort).toHaveBeenLastCalledWith({ engine: 'pi', model: 'p', effort: 'custom' });
  });

  it('Pi 已知档位统一短中文（最大 / 极致 / 持续 等），未知 ID 原样保留', () => {
    const list = engineModels({ models: [{
      id: 'p/all', name: 'All',
      efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'off', 'vendor/custom'],
    }] }, 'pi')!;
    const items = buildModelMenu({ engine: 'pi', model: 'p/all', effort: 'medium' }, vi.fn(), true, { list });
    const sub = find(items, 'effort').submenu!.filter((e): e is MenuItem => e.kind === undefined);
    expect(sub.map((e) => [e.key, e.label])).toEqual([
      ['e:minimal', '极低'],
      ['e:low', '低'],
      ['e:medium', '中等'],
      ['e:high', '高'],
      ['e:xhigh', '超高'],
      ['e:max', '最大'],
      ['e:ultra', '极致'],
      ['e:persistent', '持续'],
      ['e:none', '关闭'],
      ['e:vendor/custom', 'vendor/custom'],
    ]);
    expect(sub.at(-1)?.disabled).toBe(true);
    expect(sub.at(-1)?.onSelect).toBeUndefined();
  });

  it('Pi 列表缺失显示加载中、空列表显示暂无模型；模型被移除时不伪装支持；非 Pi 保持旧行为', () => {
    const piCfg: SessionConfig = { engine: 'pi', model: 'p', effort: 'low' };
    expect(buildModelMenu(piCfg, vi.fn(), true, { list: undefined })).toEqual([
      { kind: 'text', key: 'loading', text: '正在加载模型…' },
    ]);
    expect(buildModelMenu(piCfg, vi.fn(), true, { list: [] })).toEqual([
      { kind: 'text', key: 'empty', text: '该账号暂无可用模型' },
    ]);
    const list = engineModels({ models: [
      { id: 'p', name: 'P', efforts: ['low'] },
      { id: 'q', name: 'Q', efforts: ['high'] },
      { id: 'u', name: 'U', efforts: ['low'], unsupportedEfforts: ['ultra'], effortDescriptions: { ultra: '需要更新 Pi' } },
    ] }, 'pi')!;
    const gone = buildModelMenu({ ...piCfg, model: 'removed' }, vi.fn(), true, { list });
    expect(gone.some((e) => e.kind === 'text' && e.key === 'current-missing')).toBe(true);
    expect(find(gone, 'effort')).toBeUndefined();
    const removedEffort = buildModelMenu({ ...piCfg, model: 'q', effort: 'medium' }, vi.fn(), true, { list });
    expect(find(removedEffort, 'effort').submenu!.some((e) => e.kind === 'text' && e.key === 'effort-missing')).toBe(true);
    const uSub = find(buildModelMenu({ ...piCfg, model: 'u', effort: 'low' }, vi.fn(), true, { list }), 'effort')
      .submenu!.filter((e): e is MenuItem => e.kind === undefined);
    expect(uSub.map((e) => e.key)).toEqual(['e:low', 'e:ultra']);
    expect(uSub[1]).toMatchObject({
      label: '极致', disabled: true, note: '暂不可用',
      tooltip: '当前 pi 不支持该档位\n需要更新 Pi',
    });
    // Agy 等非 Pi 引擎保持旧行为（缺列表按暂无模型）
    expect(buildModelMenu({ ...cfg, engine: 'agy' }, vi.fn(), true, { list: undefined })).toEqual([
      { kind: 'text', key: 'empty', text: '该账号暂无可用模型' },
    ]);
  });

  it('前 4 项是常用模型，带快捷键 / 默认 / 勾选 / 备注', () => {
    const items = buildModelMenu(cfg, () => {});
    expect(items.slice(0, 4).map((i) => (i as MenuItem).shortcut)).toEqual(['1', '2', '3', '4']);
    expect(find(items, 'm:sonnet').badge).toBe('默认');
    expect(find(items, 'm:sonnet').checked).toBe(true);
    expect(find(items, 'm:opus').checked).toBe(false);
    expect(find(items, 'm:fable').note).toContain('November 16');
  });
  it('选择模型 / 强度 / Ultracode 会产生新 config', () => {
    const onChange = vi.fn();
    const items = buildModelMenu(cfg, onChange);
    find(items, 'm:opus').onSelect!();
    expect(onChange).toHaveBeenLastCalledWith({ model: 'opus', effort: 'medium' });
    const eff = find(items, 'effort').submenu!.filter((e) => e.kind === undefined) as MenuItem[];
    expect(eff.map((e) => e.label)).toEqual(['低', '中等', '高', '超高', '最高', 'Ultracode']);
    eff[3].onSelect!();
    expect(onChange).toHaveBeenLastCalledWith({ model: 'sonnet', effort: 'xhigh' });
    eff[5].onSelect!();
    expect(onChange).toHaveBeenLastCalledWith({ model: 'sonnet', effort: 'medium', ultracode: true });
    expect(eff[1].checked).toBe(true);
  });
  it('更多模型子菜单：每行可复制模型 id', () => {
    const more = find(buildModelMenu(cfg, () => {}), 'more').submenu! as MenuItem[];
    expect(more.length).toBeGreaterThan(5);
    expect(more.every((e) => e.kind === undefined && e.copy === e.key.slice('m:'.length))).toBe(true);
  });
  it('常用项不带复制按钮', () => {
    expect(buildModelMenu(cfg, () => {}).slice(0, 4).map((i) => (i as MenuItem).copy)).toEqual([undefined, undefined, undefined, undefined]);
  });
  it('数字热键 1–4', () => {
    const onChange = vi.fn();
    const done = vi.fn();
    modelHotkeys(cfg, onChange, done)['4']();
    expect(onChange).toHaveBeenCalledWith({ model: 'haiku', effort: 'medium' });
    expect(done).toHaveBeenCalled();
  });
});

// 订阅账号 initialize 报告的列表（节选，与 shared/fixtures/control-probe.jsonl 一致）
const ALL5 = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const SUB: CliModel[] = [
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', efforts: [...ALL5] },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', efforts: [...ALL5] },
  { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', efforts: [...ALL5] },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', efforts: [...ALL5] },
  { value: 'claude-fable-5-1', displayName: 'Fable 5.1', efforts: [...ALL5] },
  { value: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5' },
  { value: 'claude-opus-4-6', displayName: 'Opus 4.6', efforts: ['low', 'medium', 'high', 'max'] },
];

describe('CLI 列表驱动的菜单', () => {
  const find = (items: ReturnType<typeof buildModelMenu>, key: string) => items.find((i) => i.key === key) as MenuItem | undefined;

  it('常用项 = 列表里的别名，其余进「更多模型」，备注沿用内置表', () => {
    const { primary, more, moreLabel } = menuModels(SUB, null);
    expect(primary.map((m) => [m.id, m.key])).toEqual([['opus', '1'], ['sonnet', '2'], ['fable', '3'], ['haiku', '4']]);
    expect(primary.find((m) => m.id === 'sonnet')!.isDefault).toBe(true);
    expect(primary.find((m) => m.id === 'fable')!.note).toContain('November 16');
    expect(more.map((m) => m.id)).toEqual(['claude-fable-5-1', 'claude-haiku-4-5-20251001', 'claude-opus-4-6']);
    expect(moreLabel).toBe('更多模型');
  });

  it('列表里缺的别名不显示，热键按顺序补位', () => {
    const { primary } = menuModels(SUB.filter((m) => m.value !== 'opus'), null);
    expect(primary.map((m) => [m.id, m.key])).toEqual([['sonnet', '1'], ['fable', '2'], ['haiku', '3']]);
    const onChange = vi.fn();
    modelHotkeys(cfg, onChange, () => {}, { list: SUB.filter((m) => m.value !== 'opus') })['3']();
    expect(onChange).toHaveBeenCalledWith({ model: 'haiku', effort: 'medium' });
  });

  it('第三方 Base URL：displayName 只有「Opus」时从 description 取带版本的名字', () => {
    const list: CliModel[] = [{ value: 'opus', displayName: 'Opus', description: 'Opus 5.5 · Best for complex work · $4/$20 per Mtok', efforts: [...ALL5] }];
    expect(menuModels(list, null).primary[0]!.label).toBe('Opus 5.5');
    expect(modelSummary({ model: 'opus', effort: 'low' }, { list })).toBe('Opus 5.5 · 低');
  });

  it('会话里的全名 / 去掉日期的 id 也能勾到对应项', () => {
    expect(findModel('claude-haiku-4-5', SUB)?.value).toBe('claude-haiku-4-5-20251001');
    expect(findModel('claude-opus-5-5', SUB)?.value).toBe('opus');
    expect(findModel('claude-sonnet-5-5[1m]', SUB)?.value).toBe('sonnet');
    const more = find(buildModelMenu({ model: 'claude-haiku-4-5', effort: 'low' }, () => {}, true, { list: SUB }), 'more')!.submenu!;
    expect((more.find((e) => e.key === 'm:claude-haiku-4-5-20251001') as MenuItem).checked).toBe(true);
  });

  it('强度子菜单按模型裁剪；不支持强度的模型隐藏整项，触发文字也不带强度', () => {
    const eff = (model: string) => find(buildModelMenu({ model, effort: 'medium' }, () => {}, true, { list: SUB }), 'effort');
    const labels = (model: string) => (eff(model)!.submenu!.filter((e) => e.kind === undefined && e.key.startsWith('e:')) as MenuItem[]).map((e) => e.label);
    expect(labels('opus')).toEqual(['低', '中等', '高', '超高', '最高']);
    expect(labels('claude-opus-4-6')).toEqual(['低', '中等', '高', '最高']);
    expect(eff('claude-haiku-4-5-20251001')).toBeUndefined();
    expect(modelSummary({ model: 'claude-haiku-4-5-20251001', effort: 'medium' }, { list: SUB })).toBe('Haiku 4.5');
  });

  it('换模型时强度落到最接近的支持档位', () => {
    expect(clampEffort('xhigh', ['low', 'medium', 'high', 'max'])).toBe('high');
    expect(clampEffort('low', ['high', 'max'])).toBe('high');
    expect(clampEffort('medium', null)).toBe('medium');
    expect(effortsFor('whatever', null)).toEqual([...ALL5]);
    expect(effortsFor('claude-haiku-4-5-20251001', SUB)).toBeNull();
    const onChange = vi.fn();
    const items = buildModelMenu({ model: 'opus', effort: 'xhigh' }, onChange, true, { list: SUB });
    (find(items, 'more')!.submenu!.find((e) => e.key === 'm:claude-opus-4-6') as MenuItem).onSelect!();
    expect(onChange).toHaveBeenLastCalledWith({ model: 'claude-opus-4-6', effort: 'high' });
  });

  it('有映射：只留映射过的别名，显示名 映射 label → CLI displayName；「自定义模型」= 映射的自定义条目', () => {
    const list: CliModel[] = [
      { value: 'opus', displayName: 'Opus', description: 'Opus 5.5 · …' },
      { value: 'sonnet', displayName: 'minimax-m2.5', resolvedModel: 'minimax-m2.5[1m]', efforts: [...ALL5] },
      { value: 'haiku', displayName: 'Grok', resolvedModel: 'grok-4.7', efforts: [...ALL5] },
    ];
    const map = { alias: { sonnet: { id: 'minimax-m2.5', m1: true }, haiku: { id: 'grok-4.7', label: '小 Grok' } }, extra: [{ id: 'gpt-5.6-sol' }] };
    const r = menuModels(list, map);
    expect(r.primary.map((m) => [m.id, m.label, m.key])).toEqual([['sonnet', 'minimax-m2.5', '1'], ['haiku', '小 Grok', '2']]);
    expect(r.primary[0]!.note).toBe('1M 上下文');
    // 「自定义模型」列全部映射模型：别名在前，target 记实际模型
    expect(r.more.map((m) => [m.id, m.target])).toEqual([['sonnet', 'minimax-m2.5'], ['haiku', 'grok-4.7'], ['gpt-5.6-sol', undefined]]);
    expect(r.moreLabel).toBe('自定义模型');
    // 自定义条目不在 CLI 列表里：强度按全部 5 档
    expect(effortsFor('gpt-5.6-sol', list)).toEqual([...ALL5]);
    expect(modelSummary({ model: 'gpt-5.6-sol', effort: 'high' }, { list, map })).toBe('gpt-5.6-sol · 高');
  });

  it('「自定义模型」子菜单：别名在前（选中仍传别名）、分隔线、自定义条目去重；复制的是实际模型名', () => {
    const map = {
      alias: { opus: { id: 'claude-opus-5.5' }, haiku: { id: 'claude-haiku-5.5', label: '小 Haiku', m1: true } },
      extra: [{ id: 'claude-opus-4.6' }, { id: 'claude-opus-5.5' }],
    };
    const onChange = vi.fn();
    const sub = find(buildModelMenu({ model: 'opus', effort: 'medium' }, onChange, true, { map }), 'more')!.submenu!;
    expect(sub.map((e) => (e.kind === 'sep' ? '—' : (e as MenuItem).label))).toEqual(['claude-opus-5.5', '小 Haiku', '—', 'claude-opus-4.6']);
    const rows = sub.filter((e): e is MenuItem => e.kind === undefined);
    expect(rows.map((e) => e.copy)).toEqual(['claude-opus-5.5', 'claude-haiku-5.5', 'claude-opus-4.6']);
    expect(rows[0]!.checked).toBe(true);
    expect(rows[1]!.note).toBe('1M 上下文');
    rows[1]!.onSelect!();
    expect(onChange).toHaveBeenLastCalledWith({ model: 'haiku', effort: 'medium' });
    rows[2]!.onSelect!();
    expect(onChange).toHaveBeenLastCalledWith({ model: 'claude-opus-4.6', effort: 'medium' });
  });

  it('「刷新模型列表」：传了 onRefresh 才有，不关菜单；刷新中禁用', () => {
    expect(find(buildModelMenu(cfg, () => {}), 'refresh')).toBeUndefined();
    const onRefresh = vi.fn();
    const r = find(buildModelMenu(cfg, () => {}, true, { list: SUB, onRefresh }), 'refresh')!;
    expect(r.keepOpen).toBe(true);
    r.onSelect!();
    expect(onRefresh).toHaveBeenCalled();
    expect(find(buildModelMenu(cfg, () => {}, true, { list: SUB, onRefresh, refreshing: true }), 'refresh')!.disabled).toBe(true);
  });
});

describe('Codex 模型与真实思考强度', () => {
  const find = (items: ReturnType<typeof buildModelMenu>, key: string) => items.find((i) => i.key === key) as MenuItem | undefined;
  const ASTRA = engineModels({
    id: 'codex',
    models: [{
      id: 'gpt-5.3-codex',
      name: 'GPT-5.3 Codex',
      efforts: ['persistent', 'ultra', 'max', 'xhigh', 'high', 'medium', 'low'],
      defaultEffort: 'low',
    }],
  })!;

  it('engineModels 保留模型真实档位与默认值，不补档、不伪造缺省能力', () => {
    expect(ASTRA[0]).toEqual({
      value: 'gpt-5.3-codex',
      displayName: 'GPT-5.3 Codex',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
      defaultEffort: 'low',
    });
    expect(engineModels({ id: 'codex', models: [{ id: 'x', name: 'X' }] })![0]).not.toHaveProperty('efforts');
    expect(engineModels({ id: 'codex', models: [{ id: 'x', name: 'X', efforts: [] }] })![0]!.efforts).toEqual([]);
  });

  it('主菜单：默认项提示实际档位，真实档位按序含持续（最后、带说明），无推荐徽标', () => {
    const onChange = vi.fn();
    const cfg: SessionConfig = { engine: 'codex', model: 'gpt-5.3-codex', effort: 'default' };
    const sub = find(buildModelMenu(cfg, onChange, true, { list: ASTRA }), 'effort')!.submenu!;
    const efforts = sub.filter((e): e is MenuItem => e.kind === undefined && e.key.startsWith('e:'));
    expect(efforts.map((e) => e.key)).toEqual([
      'e:default', 'e:low', 'e:medium', 'e:high', 'e:xhigh', 'e:max', 'e:ultra', 'e:persistent',
    ]);
    expect(efforts.map((e) => e.label)).toEqual(['默认', '低', '中等', '高', '超高', '最高', '极高', '持续']);
    expect(efforts[0]!.note).toBe('模型默认：低');
    expect(efforts[0]!.checked).toBe(true);
    expect(efforts.at(-1)!.note).toBe('适合长时间任务');
    expect(efforts.every((e) => !e.badge)).toBe(true);
    expect(modelSummary(cfg, { list: ASTRA })).toBe('GPT-5.3 Codex · 默认');
    expect(modelSummary({ ...cfg, effort: 'medium' }, { list: ASTRA })).toBe('GPT-5.3 Codex · 中等');
    efforts.find((e) => e.key === 'e:persistent')!.onSelect!();
    expect(onChange).toHaveBeenLastCalledWith({ ...cfg, effort: 'persistent' });
    efforts[0]!.onSelect!();
    expect(onChange).toHaveBeenLastCalledWith({ ...cfg, effort: 'default' });
  });

  it('换模型：仍支持的档位保留，不支持的 Codex 档位回 default；未知能力不伪造选项', () => {
    const list = engineModels({
      id: 'codex',
      models: [
        { id: 'a', name: 'A', efforts: ['low', 'high'], defaultEffort: 'high' },
        { id: 'b', name: 'B', efforts: ['low', 'persistent'], defaultEffort: 'low' },
        { id: 'u', name: 'U' },
        { id: 'empty', name: 'Empty', efforts: [] },
      ],
    });
    const onChange = vi.fn();
    const items = buildModelMenu({ engine: 'codex', model: 'a', effort: 'high' }, onChange, true, { list });
    find(items, 'm:b')!.onSelect!();
    expect(onChange).toHaveBeenLastCalledWith({ engine: 'codex', model: 'b', effort: 'default' });

    const onChange2 = vi.fn();
    const items2 = buildModelMenu({ engine: 'codex', model: 'a', effort: 'low' }, onChange2, true, { list });
    find(items2, 'm:b')!.onSelect!();
    expect(onChange2).toHaveBeenLastCalledWith({ engine: 'codex', model: 'b', effort: 'low' });

    const unknown = buildModelMenu({ engine: 'codex', model: 'u', effort: 'high' }, () => {}, true, { list });
    expect(find(unknown, 'effort')).toBeUndefined();
    expect(modelSummary({ engine: 'codex', model: 'u', effort: 'high' }, { list })).toBe('U · 高');
    const empty = buildModelMenu({ engine: 'codex', model: 'empty', effort: 'high' }, () => {}, true, { list });
    expect(find(empty, 'effort')).toBeUndefined();
    expect(modelSummary({ engine: 'codex', model: 'empty', effort: 'high' }, { list })).toBe('Empty');
  });
});
