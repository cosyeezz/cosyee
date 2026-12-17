import { describe, expect, it } from 'vitest';
import { RESERVED_PREFIXES, generatePrefix, validatePrefix } from './nameGen';

const seq = (...values: number[]) => {
  let i = 0;
  return () => values[i++ % values.length]!;
};

describe('nameGen', () => {
  it('可注入随机函数得到确定的人名前缀', () => {
    // first（第二个随机值 >= 0.5 时不拼姓）
    expect(generatePrefix([], { random: seq(0, 0.9) })).toBe('alice');
    // first.last（第二个随机值 < 0.5 时拼姓：alice + baker）
    const p = generatePrefix([], { random: seq(0, 0.1, 0.04) });
    expect(p).toBe('alice.baker');
    expect(p).toMatch(/^[a-z]+\.[a-z]+$/);
  });

  it('避开已有前缀与保留名', () => {
    const existing = ['alice', 'alice.baker', 'postmaster'];
    const p = generatePrefix(existing, { random: seq(0, 0.9, 0, 0.1, 0.02, 0, 0.1, 0.04) });
    expect(p).toBe('alice.allen');
    expect(existing).not.toContain(p);
    for (const r of RESERVED_PREFIXES) expect(p).not.toBe(r);
  });

  it('多次碰撞后追加数字后缀', () => {
    const existing = ['alice.adams'];
    const p = generatePrefix(existing, { random: () => 0, attempts: 2 });
    expect(p).toBe('alice.adams1');
  });

  it('前缀格式与保留名校验', () => {
    expect(validatePrefix('alice')).toBeNull();
    expect(validatePrefix('alice.chen')).toBeNull();
    expect(validatePrefix('a')).toBeNull();
    expect(validatePrefix('Alice')).toBeNull();
    expect(validatePrefix('postmaster')).toContain('保留');
    expect(validatePrefix('noreply')).toContain('保留');
    expect(validatePrefix('')).toBe('请填写前缀');
    expect(validatePrefix('-bad')).toContain('前缀只能包含');
    expect(validatePrefix('bad_')).toContain('前缀只能包含');
    expect(validatePrefix('has space')).toContain('前缀只能包含');
  });
});
