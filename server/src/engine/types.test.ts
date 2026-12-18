import { describe, expect, it } from 'vitest';
import type { Runner } from '../claude/runner.js';
import { claudeCaps, type EngineHooks, type MainEngine } from './types.js';
import type { RunnerHooks } from '../claude/runner.js';
import { validateEngineConfig } from './validate.js';

// 编译即测试：Runner 必须满足 MainEngine，EngineHooks 与 RunnerHooks 结构相同
const _engine: MainEngine = {} as Runner;
const _h1: EngineHooks = {} as RunnerHooks;
const _h2: RunnerHooks = {} as EngineHooks;
void [_engine, _h1, _h2];

describe('claudeCaps', () => {
  it('controlRequests 含 6 个 subtype', () => {
    expect([...claudeCaps.controlRequests].sort()).toEqual(
      ['apply_flag_settings', 'get_context_usage', 'get_settings', 'mcp_status', 'mcp_toggle', 'rename_session'],
    );
    expect(claudeCaps).toMatchObject({ steer: true, rewind: 'native', fork: true, compact: 'native', images: true });
  });
});

describe('validateEngineConfig', () => {
  it('agy 按完整 id 匹配账号模型', () => {
    const config = { model: 'gemini-4-hydrogen-high', effort: 'low' } as const;
    expect(() => validateEngineConfig('agy', config, [config.model])).not.toThrow();
    expect(() => validateEngineConfig('agy', config, ['gemini-4-hydrogen-low'])).toThrow('model');
  });
  it('claude 沿用 validateConfig', () => {
    expect(() => validateEngineConfig('claude', { model: 'sonnet', effort: 'max' })).not.toThrow();
    expect(() => validateEngineConfig('claude', { model: 'bad model', effort: 'low' })).toThrow('model');
  });
  it('其他引擎只校验形状', () => {
    expect(() => validateEngineConfig('agy', { model: 'gemini-4 neon', effort: 'high' })).not.toThrow();
    expect(() => validateEngineConfig('pi', { model: '', effort: 'high' })).toThrow('model');
    expect(() => validateEngineConfig('pi', { model: 'm', effort: 'max' })).toThrow('effort');
    expect(() => validateEngineConfig('pi', { model: 'm', effort: 'low', permissionMode: 'x' as never })).toThrow('permissionMode');
  });
  it('Codex 接受真实档位与 default 占位，其他引擎仍拒绝 Codex 扩展档位', () => {
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'default'] as const) {
      expect(() => validateEngineConfig('codex', { model: 'gpt-5', effort })).not.toThrow();
    }
    expect(() => validateEngineConfig('codex', { model: 'gpt-5', effort: 'bogus' as never })).toThrow('effort');
    expect(() => validateEngineConfig('claude', { model: 'sonnet', effort: 'persistent' })).toThrow('effort');
    for (const engine of ['agy', 'pi'] as const) {
      for (const effort of ['none', 'persistent', 'default'] as const) {
        expect(() => validateEngineConfig(engine, { model: 'm', effort })).toThrow('effort');
      }
    }
  });
});
