import { describe, expect, it } from 'vitest';
import { captureInputs, changedInputs, type StartInputSource } from './startInputs.js';

describe('claude/startInputs', () => {
  it('captureInputs 记录每个 key 的 sha1，未变时 changedInputs 返回空数组', () => {
    let mode = 'native';
    let globalMain = '';
    const sources: StartInputSource[] = [
      { key: 'mode', read: () => mode },
      { key: 'globalMain', read: () => globalMain },
    ];

    const snap = captureInputs(sources);
    expect(Object.keys(snap)).toEqual(['mode', 'globalMain']);
    expect(snap.mode).toMatch(/^[0-9a-f]{40}$/);
    expect(snap.globalMain).toMatch(/^[0-9a-f]{40}$/);
    expect(changedInputs(sources, snap)).toEqual([]);

    mode = 'delegate';
    expect(changedInputs(sources, snap)).toEqual(['mode']);

    globalMain = '用户全局偏好：\n- 简洁';
    expect(changedInputs(sources, snap)).toEqual(['mode', 'globalMain']);

    // 改回原值后不再视为变更
    mode = 'native';
    globalMain = '';
    expect(changedInputs(sources, snap)).toEqual([]);
  });

  it('快照缺少某个 key 时视为已变更', () => {
    const sources: StartInputSource[] = [
      { key: 'a', read: () => 'x' },
      { key: 'b', read: () => 'y' },
    ];
    const snap = captureInputs([sources[0]!]);
    expect(changedInputs(sources, snap)).toEqual(['b']);
  });
});
