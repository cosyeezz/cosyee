import { describe, expect, it } from 'vitest';
import {
  PERSISTENT_EFFORT_NOTE,
  codexDefaultEffortLabel,
  codexDefaultEffortNote,
  codexEfforts,
  codexModelEfforts,
  effortLabel,
  fitCodexDelegateEffort,
  fitCodexEffort,
  followsModelEffort,
  initialEffort,
} from './effort';

describe('core/effort', () => {
  it('文案：Codex 档位中文名与「持续」说明', () => {
    expect(effortLabel('none')).toBe('关闭');
    expect(effortLabel('minimal')).toBe('极低');
    expect(effortLabel('medium')).toBe('中等');
    expect(effortLabel('ultra')).toBe('极高');
    expect(effortLabel('persistent')).toBe('持续');
    expect(effortLabel('default')).toBe('默认');
    expect(PERSISTENT_EFFORT_NOTE).toBe('适合长时间任务');
  });

  it('codexEfforts 只保留模型真实返回的档位，按固定顺序且不含 default', () => {
    expect(codexEfforts(['persistent', 'bogus', 'low', 'max', 'ultra', 'default', 'none', 'minimal', 'xhigh', 'high', 'medium']))
      .toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
    expect(codexEfforts([])).toEqual([]);
    expect(codexEfforts(undefined)).toEqual([]);
    expect(codexModelEfforts('astra', [{ value: 'astra', efforts: ['low', 'persistent'] }])).toEqual(['low', 'persistent']);
    expect(codexModelEfforts('missing', [{ value: 'astra', efforts: ['low'] }])).toBeUndefined();
    expect(codexModelEfforts('astra', null)).toBeUndefined();
  });

  it('默认项备注 / 下拉标签写出真实默认档位，缺失时只说「默认」', () => {
    expect(codexDefaultEffortNote('low')).toBe('模型默认：低');
    expect(codexDefaultEffortLabel('low')).toBe('默认（低）');
    expect(codexDefaultEffortLabel('persistent')).toBe('默认（持续）');
    expect(codexDefaultEffortNote(null)).toBeUndefined();
    expect(codexDefaultEffortNote('default')).toBeUndefined();
    expect(codexDefaultEffortLabel(null)).toBe('默认');
    expect(codexDefaultEffortLabel('default')).toBe('默认');
  });

  it('fitCodexEffort：支持保留，明确不支持回 default，能力未知保留原值', () => {
    expect(fitCodexEffort('high', ['low', 'medium', 'high'])).toBe('high');
    expect(fitCodexEffort('persistent', ['low', 'medium', 'high', 'persistent'])).toBe('persistent');
    expect(fitCodexEffort('medium', ['low', 'high'])).toBe('default');
    expect(fitCodexEffort('xhigh', ['low', 'high'])).toBe('default');
    expect(fitCodexEffort('default', ['low', 'high'])).toBe('default');
    expect(fitCodexEffort('high', undefined)).toBe('high');
    expect(fitCodexEffort('high', null)).toBe('high');
    expect(fitCodexEffort('medium', [])).toBe('default');
  });

  it('fitCodexDelegateEffort：支持保留，明确不支持回 null，能力未知或默认保持原值', () => {
    expect(fitCodexDelegateEffort('high', ['low', 'medium', 'high'])).toBe('high');
    expect(fitCodexDelegateEffort('persistent', ['low', 'persistent'])).toBe('persistent');
    expect(fitCodexDelegateEffort('medium', ['low', 'high'])).toBeNull();
    expect(fitCodexDelegateEffort('high', undefined)).toBe('high');
    expect(fitCodexDelegateEffort('high', null)).toBe('high');
    expect(fitCodexDelegateEffort('high', [])).toBeNull();
    expect(fitCodexDelegateEffort(null, ['low', 'high'])).toBeNull();
    expect(fitCodexDelegateEffort('default', ['low', 'high'])).toBeNull();
  });

  it('Codex、CodeBuddy、DeepSeek Harness、Kiro 先用模型默认强度，其余从中等开始', () => {
    for (const engine of ['codex', 'codebuddy', 'dsh', 'kirocli']) {
      expect(followsModelEffort(engine)).toBe(true);
      expect(initialEffort(engine)).toBe('default');
    }
    for (const engine of ['claude', 'agy', 'pi', undefined, null]) {
      expect(followsModelEffort(engine)).toBe(false);
      expect(initialEffort(engine)).toBe('medium');
    }
  });
});
