import { describe, expect, it } from 'vitest';
import type { CliModel } from '@cosyee/shared';
import { clampEffortFor, effortOptionList, modelOptionList, NO_MODEL_SOURCE } from './modelPick';

const PI_LIST: CliModel[] = [
  {
    value: 'p/a', displayName: 'A', description: '模型 A',
    efforts: ['high', 'none'], defaultEffort: 'none',
    effortDescriptions: { none: '关闭', high: '高强度' }, unsupportedEfforts: ['ultra'],
  },
  { value: 'p/b', displayName: 'B', efforts: [] },
];
const PI = { list: PI_LIST, map: null };

describe('modelPick（Pi 动态模型）', () => {
  it('模型选项保留顺序与描述；缺失/未加载为空，不再回退内置模型', () => {
    expect(modelOptionList(PI, null, 'pi')).toEqual([
      { id: 'p/a', label: 'A', description: '模型 A' },
      { id: 'p/b', label: 'B' },
    ]);
    expect(modelOptionList(PI, 'removed', 'pi')).toEqual([
      { id: 'removed', label: 'removed（不可用）' },
      { id: 'p/a', label: 'A', description: '模型 A' },
      { id: 'p/b', label: 'B' },
    ]);
    expect(modelOptionList({ list: [], map: null }, 'old', 'pi')).toEqual([]);
    expect(modelOptionList({ list: undefined, map: null }, 'old', 'pi')).toEqual([]);
    expect(modelOptionList({ list: [], map: null }, 'old', 'pi')).not.toContainEqual(expect.objectContaining({ id: 'sonnet' }));
  });

  it('强度选项按返回顺序用简短中文标签，描述仅随选项透传；未支持项禁用并带原因；不伪造空/缺失档位', () => {
    expect(effortOptionList('p/a', PI, 'pi')).toEqual([
      { id: 'high', label: '高', description: '高强度' },
      { id: 'none', label: '关闭', description: '关闭' },
      { id: 'ultra', label: '极致', disabled: true, reason: '当前 pi 不支持该档位' },
    ]);
    expect(effortOptionList('p/b', PI, 'pi')).toEqual([]);
    expect(effortOptionList('p/missing', PI, 'pi')).toEqual([]);
    expect(effortOptionList('p/a', { list: undefined, map: null }, 'pi')).toEqual([]);
  });

  it('Pi 已知档位映射简短中文，其他已知名称保留，未知原始 ID，描述不顶替标签', () => {
    const list = [
      {
        value: 'p/all',
        displayName: 'All',
        efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'custom'],
        effortDescriptions: { off: '关闭思考', low: '省 Token', high: '高强度', max: '最大推理', custom: '自定义说明' },
      },
    ] as never;
    expect(effortOptionList('p/all', { list, map: null }, 'pi')).toMatchObject([
      { id: 'none', label: '关闭', description: '关闭思考' },
      { id: 'minimal', label: '极低' },
      { id: 'low', label: '低', description: '省 Token' },
      { id: 'medium', label: '中等' },
      { id: 'high', label: '高', description: '高强度' },
      { id: 'xhigh', label: '超高' },
      { id: 'max', label: '最大', description: '最大推理' },
      { id: 'ultra', label: '极致' },
      { id: 'persistent', label: '持续' },
      { id: 'custom', label: 'custom', description: '自定义说明' },
    ]);
  });

  it('Pi 禁用档位的可见标签为短中文，英文描述只保留在 description 供悬停', () => {
    const list = [{
      value: 'p/c', displayName: 'C',
      efforts: ['low', 'persistent'], unsupportedEfforts: ['persistent'],
      effortDescriptions: { persistent: 'Keep working on long-running tasks' },
    }] as never;
    expect(effortOptionList('p/c', { list, map: null }, 'pi')).toMatchObject([
      { id: 'low', label: '低' },
      {
        id: 'persistent', label: '持续', disabled: true,
        reason: '当前 pi 不支持该档位', description: 'Keep working on long-running tasks',
      },
    ]);
  });

  it('换模型适配：合法动态值保留，非法值优先 defaultEffort，空档位用 none', () => {
    expect(clampEffortFor('high', 'p/a', PI, 'pi')).toBe('high');
    expect(clampEffortFor('none', 'p/a', PI, 'pi')).toBe('none');
    expect(clampEffortFor('max', 'p/a', PI, 'pi')).toBe('none');
    expect(clampEffortFor('medium', 'p/b', PI, 'pi')).toBe('none');
    expect(clampEffortFor('low', 'removed', PI, 'pi')).toBe('low');
  });

  it('非 Pi 保持旧行为（缺列表仍按内置模型表 / 固定五档）', () => {
    expect(modelOptionList(NO_MODEL_SOURCE, null, 'claude').length).toBeGreaterThan(0);
    expect(effortOptionList('whatever', NO_MODEL_SOURCE, 'claude').map((e) => e.id))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(effortOptionList('whatever', NO_MODEL_SOURCE, 'agy').map((e) => e.id))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(clampEffortFor('low', 'whatever', NO_MODEL_SOURCE, 'claude')).toBe('low');
  });
});
