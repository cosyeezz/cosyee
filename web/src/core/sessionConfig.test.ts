import { describe, expect, it } from 'vitest';
import { canonicalModel } from '@cosyee/shared';
import { applyServerMode, resolveSessionConfig } from './sessionConfig';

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
  it('服务端记录优先', () => {
    expect(resolveSessionConfig({ config: { model: 'haiku', effort: 'low' }, lastModel: 'claude-opus-5-5' }, DEF)).toEqual({ model: 'haiku', effort: 'low' });
  });
  it('没有记录：用历史推断的模型 + 全局默认的强度', () => {
    expect(resolveSessionConfig({ lastModel: 'claude-sonnet-5-5-20260101' }, DEF)).toEqual({ model: 'sonnet', effort: 'high' });
  });
  it('什么都没有：全局默认', () => {
    expect(resolveSessionConfig(undefined, DEF)).toEqual(DEF);
    expect(resolveSessionConfig({ lastModel: '<synthetic>' }, DEF)).toEqual(DEF);
  });
});

describe('applyServerMode', () => {
  it('命中当前会话：更新缓存并返回新配置；已是目标模式则返回 null', () => {
    const cache = new Map([['s1', { model: 'sonnet', effort: 'medium' as const, permissionMode: 'auto' as const }]]);
    const next = applyServerMode(
      { sessionId: 's1', permissionMode: 'plan' },
      's1',
      { model: 'sonnet', effort: 'medium', permissionMode: 'auto' },
      cache,
    );
    expect(next).toEqual({ model: 'sonnet', effort: 'medium', permissionMode: 'plan' });
    expect(cache.get('s1')?.permissionMode).toBe('plan');

    const same = applyServerMode({ sessionId: 's1', permissionMode: 'plan' }, 's1', next!, cache);
    expect(same).toBeNull();
  });

  it('非当前会话：只更新缓存中已有会话的配置，返回 null', () => {
    const cache = new Map([['s2', { model: 'opus', effort: 'high' as const, permissionMode: 'auto' as const }]]);
    const res = applyServerMode(
      { sessionId: 's2', permissionMode: 'plan' },
      's1',
      { model: 'sonnet', effort: 'medium', permissionMode: 'auto' },
      cache,
    );
    expect(res).toBeNull();
    expect(cache.get('s2')?.permissionMode).toBe('plan');

    // 未缓存的其它会话不凭空创建
    applyServerMode(
      { sessionId: 's3', permissionMode: 'plan' },
      's1',
      { model: 'sonnet', effort: 'medium', permissionMode: 'auto' },
      cache,
    );
    expect(cache.has('s3')).toBe(false);
  });
});
