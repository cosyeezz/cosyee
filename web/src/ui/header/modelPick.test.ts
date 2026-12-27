import { describe, expect, it } from 'vitest';
import { defaultMainEffort, type ModelListItem } from '@cosyee/shared';
import { engineModels } from '../../app/useEngineData';
import { fitMainEffort, initialEffort, mainEffortOptions } from '../../core/effort';
import { buildModelMenu } from '../menus/modelMenuItems';
import {
  effortSelectHint, effortSelectLabel, modelOptionList, NO_MODEL_SOURCE,
} from './modelPick';

describe('主会话目录矩阵', () => {
  it.each([
    // 引擎、存储默认、草稿默认、无目录菜单首项、缺档位、空档位、可选项、high 换模型后
    ['claude', 'medium', 'medium', 'm:opus', undefined, [], ['low', 'max'], 'low'],
    ['agy', 'medium', 'medium', 'empty', ['low', 'medium', 'high', 'xhigh'], ['low', 'medium', 'high', 'xhigh'], ['low'], 'low'],
    ['codex', 'medium', 'default', 'empty', undefined, [], ['default', 'none', 'low', 'max'], 'default'],
    ['pi', 'medium', 'medium', 'loading', undefined, [], ['max', 'none', 'low'], 'none'],
    ['codebuddy', 'default', 'default', 'loading', [], [], ['default', 'none', 'low', 'max'], 'default'],
    ['dsh', 'default', 'default', 'loading', [], [], ['default', 'none', 'low', 'max'], 'default'],
    ['kirocli', 'default', 'default', 'loading', [], [], [], 'default'],
  ] as const)('%s', (engine, stored, draft, first, absent, empty, options, fitted) => {
    expect(defaultMainEffort(engine)).toBe(stored);
    expect(initialEffort(engine)).toBe(draft);
    expect(buildModelMenu({ engine, model: 'a', effort: 'high' }, () => {})[0]?.key).toBe(first);
    expect(engineModels(undefined, engine)).toBeUndefined();
    expect(engineModels({ models: [] }, engine)).toEqual([]);
    const models = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B', efforts: [] },
      { id: 'c', name: 'C', efforts: ['max', 'none', 'low'], defaultEffort: 'none' }];
    const list = engine === 'claude'
      ? models.map(m => ({ value: m.id, displayName: m.name, efforts: m.efforts }))
      : engineModels({ models }, engine)!;
    expect(list[0]?.efforts).toEqual(absent);
    expect(list[1]?.efforts).toEqual(empty);
    expect(mainEffortOptions(engine, 'c', list, 'select').map(o => o.id)).toEqual(options);
    expect(fitMainEffort(engine, 'high', 'c', list)).toBe(fitted);
  });
});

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
    const options = mainEffortOptions('pi', 'p/a', PI_LIST, 'select');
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
    expect(mainEffortOptions('pi', 'p/b', PI_LIST, 'select')).toEqual([]);
    expect(mainEffortOptions('pi', 'p/missing', PI_LIST, 'select')).toEqual([]);
    expect(mainEffortOptions('pi', 'p/a', undefined, 'select')).toEqual([]);
  });

  it('换模型适配：合法动态值保留，非法值优先 defaultEffort，空档位用 none', () => {
    expect(fitMainEffort('pi', 'high', 'p/a', PI_LIST)).toBe('high');
    expect(fitMainEffort('pi', 'none', 'p/a', PI_LIST)).toBe('none');
    expect(fitMainEffort('pi', 'max', 'p/a', PI_LIST)).toBe('none');
    expect(fitMainEffort('pi', 'medium', 'p/b', PI_LIST)).toBe('none');
    expect(fitMainEffort('pi', 'low', 'removed', PI_LIST)).toBe('low');
  });

  it('缺目录时 Claude 回退内置模型与五档，Agy 只接受四档', () => {
    expect(modelOptionList(NO_MODEL_SOURCE, null, 'claude').length).toBeGreaterThan(0);
    expect(mainEffortOptions('claude', 'whatever', null, 'select').map((e) => e.id))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(mainEffortOptions('agy', 'whatever', null, 'select').map((e) => e.id))
      .toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(fitMainEffort('agy', 'max', 'whatever', null)).toBe('xhigh');
    expect(fitMainEffort('claude', 'low', 'whatever', null)).toBe('low');
  });
});
