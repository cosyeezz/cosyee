import { describe, expect, it } from 'vitest';
import type { Effort } from '@cosyee/shared';
import type { V2MainEngine } from './host/mainEngine.js';
import { claudeCaps, type EngineHooks, type MainEngine } from './types.js';
import type { RunnerHooks } from '../claude/runnerTypes.js';
import { pickPiEffort, validateEngineConfig } from './validate.js';

// 编译即测试：V2MainEngine 必须满足 MainEngine，EngineHooks 与 RunnerHooks 结构相同
const _engine: MainEngine = {} as V2MainEngine;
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
    expect(() => validateEngineConfig('pi', { model: 'm', effort: 'low', permissionMode: 'x' as never })).toThrow('permissionMode');
  });
  it('Codex 接受真实档位与 default 占位，其他引擎仍拒绝 Codex 扩展档位', () => {
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'default'] as const) {
      expect(() => validateEngineConfig('codex', { model: 'gpt-5', effort })).not.toThrow();
    }
    expect(() => validateEngineConfig('codex', { model: 'gpt-5', effort: 'bogus' as never })).toThrow('effort');
    expect(() => validateEngineConfig('claude', { model: 'sonnet', effort: 'persistent' })).toThrow('effort');
    for (const effort of ['none', 'persistent', 'default', 'ultra']) {
      expect(() => validateEngineConfig('agy', { model: 'm', effort })).toThrow('effort');
    }
  });
  it('CodeBuddy、DeepSeek Harness 接受模型档位和 default；Kiro 没有思考强度，只接受 default', () => {
    for (const engine of ['codebuddy', 'dsh'] as const) {
      for (const effort of ['default', 'low', 'max']) expect(() => validateEngineConfig(engine, { model: 'm', effort: effort as Effort })).not.toThrow();
      expect(() => validateEngineConfig(engine, { model: 'm', effort: 'bad value' as Effort })).toThrow('effort');
    }
    expect(() => validateEngineConfig('kirocli', { model: 'm', effort: 'default' })).not.toThrow();
    expect(() => validateEngineConfig('kirocli', { model: 'm', effort: 'high' })).toThrow('effort');
    for (const engine of ['codebuddy', 'dsh', 'kirocli'] as const) expect(() => validateEngineConfig(engine, { model: '', effort: 'default' })).toThrow('model');
  });
  it('Pi 接受声明顺序的动态档位并限制 effort 语法；其他引擎保持原规则', () => {
    for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'custom.level-1']) {
      expect(() => validateEngineConfig('pi', { model: 'm', effort: effort as Effort }), effort).not.toThrow();
    }
    for (const effort of ['', 'bad value', 'a/b', 'a\nb', 'x'.repeat(65), '.hidden', '  ']) {
      expect(() => validateEngineConfig('pi', { model: 'm', effort: effort as Effort }), JSON.stringify(effort)).toThrow('effort');
    }
    // 不放宽其它引擎：Agy 仍只接受原四档，Claude 仍按 validateConfig
    for (const effort of ['none', 'minimal', 'max', 'ultra', 'custom', 'persistent', 'default'] as const) {
      expect(() => validateEngineConfig('agy', { model: 'm', effort: effort as Effort }), `agy:${effort}`).toThrow('effort');
    }
    expect(() => validateEngineConfig('agy', { model: 'm', effort: 'high' })).not.toThrow();
    expect(() => validateEngineConfig('claude', { model: 'sonnet', effort: 'none' })).toThrow('effort');
    expect(() => validateEngineConfig('claude', { model: 'sonnet', effort: 'max' })).not.toThrow();
  });
  it('Pi 按模型元数据校验档位；空模型表或未声明 efforts 只查语法，不假造四档', () => {
    const meta = { id: 'm', efforts: ['none', 'low', 'max', 'custom-1'] };
    for (const effort of ['none', 'low', 'max', 'custom-1']) {
      expect(() => validateEngineConfig('pi', { model: 'm', effort: effort as Effort }, [meta]), effort).not.toThrow();
    }
    for (const effort of ['medium', 'high', 'bogus']) {
      expect(() => validateEngineConfig('pi', { model: 'm', effort: effort as Effort }, [meta]), effort).toThrow('effort');
    }
    const blocked = { id: 'm', efforts: ['none', 'low', 'high'], unsupportedEfforts: ['low'] };
    expect(() => validateEngineConfig('pi', { model: 'm', effort: 'none' }, [blocked])).not.toThrow();
    expect(() => validateEngineConfig('pi', { model: 'm', effort: 'low' }, [blocked])).toThrow('effort');
    expect(() => validateEngineConfig('pi', { model: 'm', effort: 'high' }, [blocked])).not.toThrow();
    // 模型明确不支持可选档位（efforts: []）时只接受 none，不把四档当默认
    const noneOnly = { id: 'm', efforts: [] };
    expect(() => validateEngineConfig('pi', { model: 'm', effort: 'none' }, [noneOnly])).not.toThrow();
    expect(() => validateEngineConfig('pi', { model: 'm', effort: 'medium' }, [noneOnly])).toThrow('effort');
    // 空目录 / 旧 string 模型表 / 未声明 efforts：只做语法与模型存在性检查
    expect(() => validateEngineConfig('pi', { model: 'm', effort: 'custom-1' as Effort }, [])).not.toThrow();
    expect(() => validateEngineConfig('pi', { model: 'm', effort: 'custom-1' as Effort }, ['m'])).not.toThrow();
    expect(() => validateEngineConfig('pi', { model: 'other', effort: 'low' }, ['m'])).toThrow('model');
    expect(() => validateEngineConfig('pi', { model: 'm', effort: 'bad value' as Effort }, [])).toThrow('effort');
  });
  it('pickPiEffort 保留可用值、尊重 defaultEffort 与声明顺序，空努力不支持时不伪造档位', () => {
    const meta = { id: 'm', efforts: ['max', 'low', 'none'], defaultEffort: 'low' };
    expect(pickPiEffort(meta, 'max')).toBe('max');
    expect(pickPiEffort(meta, 'medium')).toBe('low');
    expect(pickPiEffort(meta)).toBe('low');
    const blocked = { id: 'm', efforts: ['none', 'low', 'high'], unsupportedEfforts: ['low'], defaultEffort: 'low' };
    expect(pickPiEffort(blocked, 'low')).toBe('none');
    expect(pickPiEffort(blocked, 'high')).toBe('high');
    expect(pickPiEffort({ id: 'm', efforts: [] }, 'high')).toBe('none');
    expect(pickPiEffort(undefined, 'custom-1' as Effort)).toBe('custom-1');
  });
});
