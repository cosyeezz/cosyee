import { describe, expect, it } from 'vitest';
import { canonicalModel } from '@cosyee/shared';
import { resolveSessionConfig } from './sessionConfig';

const DEF = { model: 'opus', effort: 'high' as const };

describe('canonicalModel', () => {
  it('完整 id 归一成菜单 id', () => {
    expect(canonicalModel('claude-sonnet-5-5-20260101')).toBe('sonnet');
    expect(canonicalModel('claude-opus-5-5')).toBe('opus');
    expect(canonicalModel('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5');
    expect(canonicalModel('claude-opus-4-8')).toBe('claude-opus-4-8');
    expect(canonicalModel('sonnet')).toBe('sonnet');
  });
  it('带 [1m] 后缀 / 未知 / synthetic', () => {
    expect(canonicalModel('claude-opus-5-5[1m]')).toBe('opus');
    expect(canonicalModel('<synthetic>')).toBeUndefined();
    expect(canonicalModel('gpt-4')).toBeUndefined();
    expect(canonicalModel(undefined)).toBeUndefined();
  });
});

describe('resolveSessionConfig', () => {
  it('旧配置中的模式不进入当前会话或草稿，模型和强度保留', () => {
    const legacy = { ...DEF, permissionMode: 'obsolete' } as unknown as typeof DEF;
    expect(resolveSessionConfig({ config: legacy }, DEF)).toEqual(DEF);
    expect(resolveSessionConfig(null, legacy)).toEqual(DEF);
  });
  it('服务端记录优先', () => {
    expect(resolveSessionConfig({ config: { model: 'haiku', effort: 'low' }, lastModel: 'claude-opus-5-5' }, DEF)).toEqual({ model: 'haiku', effort: 'low' });
  });
  it('没有服务端结果时不自行用历史模型覆盖默认值', () => {
    expect(resolveSessionConfig({ lastModel: 'claude-sonnet-5-5-20260101' }, DEF)).toEqual(DEF);
  });
  it('什么都没有：全局默认', () => {
    expect(resolveSessionConfig(undefined, DEF)).toEqual(DEF);
    expect(resolveSessionConfig({ lastModel: '<synthetic>' }, DEF)).toEqual(DEF);
  });
});
