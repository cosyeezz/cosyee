import { describe, expect, it } from 'vitest';
import { splitJobTitles } from './taskFormat';

describe('splitJobTitles', () => {
  it('提取共同前缀，保留第一个冒号后的完整实例标题', () => {
    expect(splitJobTitles(['登录态续期：Google · a@example.com', '登录态续期：GitHub：octo'])).toEqual({
      prefix: '登录态续期',
      suffixes: ['Google · a@example.com', 'GitHub：octo'],
    });
  });

  it.each([
    [['续期：Google']],
    [['续期：Google', '同步：GitHub']],
    [['续期：Google', '续期']],
    [['续期：Google', '续期： ']],
    [['：Google', '：GitHub']],
    [['会话回收', '会话回收']],
  ])('不满足条件时保留原逻辑 %j', (titles) => {
    expect(splitJobTitles(titles)).toBeNull();
  });
});
