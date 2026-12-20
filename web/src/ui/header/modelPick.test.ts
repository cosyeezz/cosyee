import { describe, expect, it } from 'vitest';
import type { ModelListItem } from '@cosyee/shared';
import {
  clampEffortFor, effortOptionList, effortSelectHint, effortSelectLabel, modelOptionList, NO_MODEL_SOURCE,
} from './modelPick';

const PI_LIST: ModelListItem[] = [
  {
    value: 'p/a', displayName: 'A', description: '模型 A',
    efforts: ['high', 'none'], defaultEffort: 'none',
    effortDescriptions: {
      none: '关闭', high: '高强度',
      ultra: 'Maximum reasoning with automatic task delegation',
      persistent: 'Keep working on long-running tasks',
    },
    unsupportedEfforts: ['ultra', 'persistent'],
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

  it('强度选项按返回顺序、短中文标签、悬停描述、未支持项禁用并带原因；不伪造空/缺失档位', () => {
    const options = effortOptionList('p/a', PI, 'pi');
    expect(options).toEqual([
      { id: 'high', label: '高', description: '高强度' },
      { id: 'none', label: '关闭', description: '关闭' },
      {
        id: 'ultra', label: '极致', description: 'Maximum reasoning with automatic task delegation',
        disabled: true, reason: '当前 pi 不支持该档位',
      },
      {
        id: 'persistent', label: '持续', description: 'Keep working on long-running tasks',
        disabled: true, reason: '当前 pi 不支持该档位',
      },
    ]);
    expect(effortSelectLabel(options[0]!)).toBe('高');
    expect(effortSelectHint(options[0]!)).toBe('高强度');
    expect(effortSelectHint(options[1]!)).toBeUndefined();
    expect(effortSelectLabel(options[2]!)).toBe('极致（暂不可用）');
    expect(effortSelectLabel(options[2]!)).not.toContain('Maximum');
    expect(effortSelectHint(options[2]!)).toBe(
      '当前 pi 不支持该档位\nMaximum reasoning with automatic task delegation',
    );
    expect(effortSelectLabel(options[3]!)).toBe('持续（暂不可用）');
    expect(effortSelectHint(options[3]!)).toBe(
      '当前 pi 不支持该档位\nKeep working on long-running tasks',
    );
    expect(effortOptionList('p/b', PI, 'pi')).toEqual([]);
    expect(effortOptionList('p/missing', PI, 'pi')).toEqual([]);
    expect(effortOptionList('p/a', { list: undefined, map: null }, 'pi')).toEqual([]);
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
