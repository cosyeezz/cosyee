import { expect, it } from 'vitest';
import { parsePatch } from './settings.js';

it('页面提交只认开关和门槛，不合法整份拒绝', () => {
  expect(parsePatch({ enabled: false, thresholdTokens: 2_000, headTokens: 1 })).toEqual({ enabled: false, thresholdTokens: 2_000 });
  for (const bad of [null, [], {}, { enabled: 1 }, { thresholdTokens: 1_999 }, { thresholdTokens: 100_001 }, { thresholdTokens: 2_000.5 }, { thresholdTokens: '3000' }]) {
    expect(parsePatch(bad)).toBeNull();
  }
});
