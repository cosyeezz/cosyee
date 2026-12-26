import { expect, it } from 'vitest';
import {
  ACCOUNT_FAMILIES, DELEGATE_ACCOUNT_GROUPS, DELEGATE_BACKEND_IDS, DELEGATE_LABELS, ENGINE_LABELS,
  MAIN_ENGINE_IDS, USAGE_ENGINE_IDS, familyForBackend, familyForGroup, isMainEngineId,
} from './protocol.ts';
import { TUNABLE_DELEGATE_BACKENDS } from './delegateTuning.ts';

it('主会话、委派、费用和可调工具保留各自顺序与显示名', () => {
  expect(MAIN_ENGINE_IDS).toEqual(['claude', 'agy', 'codex', 'pi', 'codebuddy', 'dsh', 'kirocli']);
  expect(DELEGATE_BACKEND_IDS).toEqual(['claude', 'agy', 'codex', 'codebuddy', 'dsh', 'pi', 'kirocli']);
  expect(USAGE_ENGINE_IDS).toEqual(['claude', 'codex', 'agy', 'codebuddy', 'dsh', 'pi', 'kirocli']);
  expect(TUNABLE_DELEGATE_BACKENDS).toEqual(['claude', 'codex', 'agy', 'codebuddy', 'dsh', 'kirocli']);
  expect(Object.values(ENGINE_LABELS)).toEqual(['Claude', 'Antigravity', 'Codex', 'Pi', 'CodeBuddy', 'DeepSeek Harness', 'Kiro CLI']);
  expect(Object.values(DELEGATE_LABELS)).toEqual(['Claude', 'Antigravity', 'Codex', 'CodeBuddy', 'DeepSeek', 'Pi', 'Kiro CLI']);
});

it('委派组保留 API 和 Kiro，Kiro CLI 使用 Claude 账号族', () => {
  expect(DELEGATE_ACCOUNT_GROUPS).toEqual(['claude', 'api', 'kiro', 'agy', 'codex', 'codebuddy', 'dsh', 'pi', 'kirocli']);
  expect(ACCOUNT_FAMILIES).toEqual(['claude', 'agy', 'codex', 'codebuddy', 'dsh', 'pi']);
  expect(DELEGATE_ACCOUNT_GROUPS.map(familyForGroup)).toEqual(['claude', 'claude', 'claude', 'agy', 'codex', 'codebuddy', 'dsh', 'pi', 'claude']);
  expect(DELEGATE_ACCOUNT_GROUPS.map(familyForBackend)).toEqual(['claude', null, null, 'agy', 'codex', 'codebuddy', 'dsh', 'pi', 'claude']);
  expect(isMainEngineId('toString')).toBe(false);
});

it.each(['unknown', 'toString', 'constructor', '__proto__', '', null, 42])('未知账号组 %j 原样返回，未知后端返回 null', value => {
  expect(familyForGroup(value as typeof DELEGATE_ACCOUNT_GROUPS[number])).toBe(value);
  expect(familyForBackend(value as string)).toBeNull();
});
