import { describe, expect, it } from 'vitest';
import { fitEffortForModel, modelEffortOptions, piEffortLabel, type ModelListItem } from './models.ts';

it('仅指定空档回退时过滤非法值、将全禁用视为无档位，不改变未知目录', () => {
  const item = { value: 'p', displayName: 'P', efforts: ['vendor/custom', 'low'], unsupportedEfforts: ['low'] };
  expect(fitEffortForModel('high', item, undefined, 'none')).toBe('none');
  expect(fitEffortForModel('high', item)).toBe('vendor/custom');
  expect(fitEffortForModel('high', { ...item, efforts: undefined }, undefined, 'none')).toBe('high');
  expect(fitEffortForModel('high', { ...item, efforts: ['vendor/custom', 'custom'], defaultEffort: 'vendor/custom' }, undefined, 'none')).toBe('custom');
});

describe('piEffortLabel', () => {
  it('Pi 动态档位用短中文；off 归一为 none；未知 ID 原样保留', () => {
    expect([
      'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'none', 'off', 'default', 'vendor/custom',
    ].map(piEffortLabel)).toEqual([
      '极低', '低', '中等', '高', '超高', '最大', '极致', '持续', '关闭', '关闭', '默认', 'vendor/custom',
    ]);
  });
});

describe('modelEffortOptions', () => {
  it('动态顺序、短标签、悬停描述、默认信息与未支持项禁用原因', () => {
    const model: ModelListItem = {
      value: 'p/m',
      displayName: 'M',
      efforts: ['high', 'off', 'custom', 'low'],
      defaultEffort: 'off',
      effortDescriptions: {
        high: '更深入分析', off: '关闭', custom: '保留原文',
        ultra: 'Maximum reasoning with automatic task delegation',
        persistent: 'Keep working on long-running tasks',
      },
      unsupportedEfforts: ['ultra', 'persistent', 'minimal', 'vendor/blocked'],
    };
    expect(modelEffortOptions(model)).toEqual([
      { id: 'high', label: '高', description: '更深入分析' },
      { id: 'none', label: '关闭', description: '关闭' },
      { id: 'custom', label: 'custom', description: '保留原文' },
      { id: 'low', label: '低' },
      {
        id: 'ultra', label: '极致', description: 'Maximum reasoning with automatic task delegation',
        disabled: true, reason: '当前 pi 不支持该档位',
      },
      {
        id: 'persistent', label: '持续', description: 'Keep working on long-running tasks',
        disabled: true, reason: '当前 pi 不支持该档位',
      },
      { id: 'minimal', label: '极低', disabled: true, reason: '当前 pi 不支持该档位' },
      { id: 'vendor/blocked', label: 'vendor/blocked', disabled: true, reason: '当前 pi 不支持该档位' },
    ]);
    expect(modelEffortOptions({ value: 'p/plain', displayName: 'Plain', efforts: [] })).toEqual([]);
    expect(modelEffortOptions(undefined)).toEqual([]);
  });
});
