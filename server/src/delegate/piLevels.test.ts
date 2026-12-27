import { describe, expect, it } from 'vitest';
import {
  effortToPiLevel,
  effortsForLevels,
  fitPiLevel,
  parsePiModelList,
  parsePiThinkingLevels,
  piLevelToEffort,
  supportedPiLevels,
} from '../engine/adapters/pi/levels.js';

const MODELS = {
  models: [
    { id: 'm-think', name: 'Think', provider: 'prov', reasoning: true, contextWindow: 200_000, thinkingLevelMap: { xhigh: 'xhigh' } },
    { id: 'm-plain', name: 'Plain', provider: 'prov', reasoning: false, contextWindow: 64_000 },
    { id: 'other', name: 'Other', provider: 'elsewhere', reasoning: true },
  ],
};

describe('思考强度与模型列表', () => {
  it('档位映射', () => {
    expect(piLevelToEffort('off')).toBe('none');
    expect(piLevelToEffort('high')).toBe('high');
    expect(effortToPiLevel('none')).toBe('off');
    expect(effortToPiLevel('ultra')).toBe('ultra');
    expect(effortToPiLevel('persistent' as any)).toBe('persistent');
    expect(supportedPiLevels({ reasoning: false })).toEqual(['off']);
    expect(supportedPiLevels({ reasoning: true })).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
    expect(supportedPiLevels({ reasoning: true, thinkingLevelMap: { xhigh: 'x', minimal: null } })).toEqual(['off', 'low', 'medium', 'high', 'xhigh']);
  });

  it('parsePiModelList 只取账号提供方的模型，effortsForLevels 给出可选强度', () => {
    const ms = parsePiModelList(MODELS, 'prov');
    expect(ms.map((m) => m.id)).toEqual(['m-think', 'm-plain']);
    expect(ms[0]).toMatchObject({ id: 'm-think', name: 'Think' });
    expect(effortsForLevels(ms[0]!.levels)).toContain('xhigh');
    expect(effortsForLevels(ms[1]!.levels)).toEqual([]);
  });

  it('fitPiLevel 落到最近的支持档；不支持强度返回 null', () => {
    const [think, plain] = parsePiModelList(MODELS, 'prov');
    expect(fitPiLevel(think, 'xhigh')).toBe('xhigh');
    expect(fitPiLevel(think, 'max')).toBe('xhigh');
    expect(fitPiLevel(plain, 'high')).toBeNull();
    expect(fitPiLevel(undefined, 'low')).toBe('low');
    expect(fitPiLevel(undefined, 'ultra')).toBeNull();
    expect(fitPiLevel(think, null)).toBeNull();
  });

  it('自定义能力按声明顺序取交集，扩展档位进入 unsupportedEfforts，默认档与描述经校验透传', () => {
    const caps = {
      'm-think': {
        levels: ['high', 'off', 'ultra', 'persistent'],
        defaultEffort: 'off',
        effortDescriptions: { off: '关闭', high: '高强度' },
      },
    };
    const ms = parsePiModelList(MODELS, 'prov', { capabilities: caps });
    expect(ms[0]).toMatchObject({
      id: 'm-think',
      levels: ['high', 'off'],
      unsupportedEfforts: ['ultra', 'persistent'],
      defaultEffort: 'none',
      effortDescriptions: { none: '关闭', high: '高强度' },
    });
    expect(effortsForLevels(ms[0]!.levels)).toEqual(['high', 'none']);
    // 默认档不在交集内时不冒充支持
    const bad = parsePiModelList(MODELS, 'prov', { capabilities: { 'm-think': { levels: ['low', 'high'], defaultEffort: 'max' } } })[0]!;
    expect(bad.defaultEffort).toBeUndefined();
    const plainCaps = parsePiModelList(MODELS, 'prov', { capabilities: { 'm-plain': { levels: ['high'], defaultEffort: 'high' } } })
      .find((m) => m.id === 'm-plain')!;
    expect(plainCaps.defaultEffort).toBeUndefined();
    expect(effortsForLevels(plainCaps.levels)).toEqual([]);
  });

  it('当前模型 RPC 空级别不回填默认档；单个非 off 支持档不丢；非推理仅 off', () => {
    const empty = parsePiModelList(MODELS, 'prov', { current: { model: 'm-think', levels: [] } })[0]!;
    expect(empty.levels).toEqual([]);
    expect(effortsForLevels(empty.levels)).toEqual([]);
    const single = parsePiModelList({
      models: [{
        id: 's', provider: 'prov', reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: null, medium: null },
      }],
    }, 'prov')[0]!;
    expect(single.levels).toEqual(['high']);
    expect(effortsForLevels(single.levels)).toEqual(['high']);
    expect(fitPiLevel(single, 'high')).toBe('high');
    const nonReasoning = parsePiModelList(MODELS, 'prov', { current: { model: 'm-think', levels: ['off'] } })[0]!;
    expect(nonReasoning.levels).toEqual(['off']);
    expect(effortsForLevels(nonReasoning.levels)).toEqual([]);
  });

  it('动态新原生档位不受固定常量白名单限制；非当前模型优先使用 thinkingLevelMap 动态键', () => {
    expect(effortToPiLevel('turbo' as any)).toBe('turbo');
    expect(parsePiThinkingLevels({ levels: ['off', 'low', 'turbo'] })).toEqual(['off', 'low', 'turbo']);
    const current = parsePiModelList(MODELS, 'prov', { current: { model: 'm-think', levels: ['off', 'low', 'turbo'] } })[0]!;
    expect(current.levels).toEqual(['off', 'low', 'turbo']);
    expect(effortsForLevels(current.levels)).toEqual(['none', 'low', 'turbo']);
    const metadata = parsePiModelList({
      models: [{
        id: 'future', provider: 'prov', reasoning: true,
        thinkingLevelMap: { off: 'off', minimal: null, low: 'low', medium: null, high: 'high', turbo: 'turbo' },
      }],
    }, 'prov')[0]!;
    expect(metadata.levels).toEqual(['off', 'low', 'high', 'turbo']);
    expect(effortsForLevels(metadata.levels)).toEqual(['none', 'low', 'high', 'turbo']);
    expect(fitPiLevel(metadata, 'turbo' as any)).toBe('turbo');
  });
});
