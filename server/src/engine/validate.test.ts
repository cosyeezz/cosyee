import { describe, expect, it } from 'vitest';
import { MAIN_ENGINES, defaultMainEffort, mainModelPolicy, isSafeEffortValue, type MainEngineId, isMainEffort, type Effort, type PermissionMode, type SessionConfig } from '@cosyee/shared';
import { validateConfig } from '../claude/runnerTypes.js';
import { effortAllowedForEngine, isPiModelEffortAllowed, pickPiEffort, validateEngineConfig } from './validate.js';

// a877c2fb 的完整配置校验顺序；不调用拆分后的单字段校验。
function original(engine: MainEngineId, c: SessionConfig, models?: { id: string; efforts: string[] }[]) {
  const { mode } = mainModelPolicy(engine);
  if (mode === 'account') return validateConfig(c);
  if (!c || typeof c.model !== 'string' || !c.model.trim()) throw new Error('model 不合法');
  const meta = models?.find(m => m.id === c.model);
  if (mode === 'dynamic') {
    if (!isSafeEffortValue(c.effort)) throw new Error('effort 不合法');
    if (models?.length) {
      if (!meta) throw new Error('model 不合法');
      if (!isPiModelEffortAllowed(meta, c.effort)) throw new Error('effort 不合法');
    }
  } else {
    if (models?.length && !meta) throw new Error('model 不合法');
    if (!isMainEffort(engine, c.effort)) throw new Error('effort 不合法');
    if (mode === 'declared' && c.effort !== 'default' && meta && !meta.efforts.includes(c.effort)) throw new Error('effort 不合法');
  }
  if (c.permissionMode !== undefined && c.permissionMode !== 'auto' && c.permissionMode !== 'plan') throw new Error('permissionMode 不合法');
}

const outcome = (run: () => void) => { try { run(); return 'ok'; } catch (e) { return String(e); } };
it.each((Object.keys(MAIN_ENGINES) as MainEngineId[]).flatMap(engine => {
  const valid = defaultMainEffort(engine);
  return [undefined, [], [{ id: 'sonnet', efforts: [valid] }]].flatMap(models =>
    [null, ...[valid, 'custom', 'bad/effort', 1, null].flatMap(effort => ['sonnet', 'missing'].map(model => ({ model, effort })))].map(value =>
      ({ engine, models, value: value as SessionConfig })));
}))('完整配置拆分前后相同 $engine $models $value', ({ engine, models, value }) => {
  expect(outcome(() => validateEngineConfig(engine, value, models))).toBe(outcome(() => original(engine, value, models)));
});

it.each([
  { id: 'invalid', efforts: ['vendor/custom'] },
  { id: 'empty', efforts: [], unsupportedEfforts: ['none'] },
  { id: 'blocked', efforts: ['low'], unsupportedEfforts: ['low', 'none'] },
])('Pi $id 无可用档位：只接受 none，拟合结果能通过校验', meta => {
  expect(isPiModelEffortAllowed(meta, 'none')).toBe(true);
  const effort = pickPiEffort(meta, 'high');
  expect(effort).toBe('none');
  expect(() => validateEngineConfig('pi', { model: meta.id, effort }, [meta])).not.toThrow();
  expect(isPiModelEffortAllowed(meta, 'high')).toBe(false);
  expect(isPiModelEffortAllowed(meta, 'low')).toBe(false);
  expect(isPiModelEffortAllowed(meta, 'vendor/custom')).toBe(false);
});

describe('validateConfig 与 validateEngineConfig 逐项校验', () => {
  it('共享校验与运行时都只给 Claude 开放第五档', () => {
    for (const check of [isMainEffort, effortAllowedForEngine]) {
      expect(check('agy', 'max')).toBe(false);
      expect(check('claude', 'max')).toBe(true);
      for (const effort of ['low', 'medium', 'high', 'xhigh']) expect(check('agy', effort)).toBe(true);
    }
  });

  describe('claude 引擎（validateConfig 与 validateEngineConfig("claude") 等价）', () => {
    const checkBoth = (cfg: unknown) => {
      const a = () => validateConfig(cfg as SessionConfig);
      const b = () => validateEngineConfig('claude', cfg as SessionConfig);
      return { a, b };
    };

    it('空配置或非对象配置抛 model 错误', () => {
      for (const bad of [null, undefined, {}, { effort: 'low' }]) {
        const { a, b } = checkBoth(bad);
        expect(a, JSON.stringify(bad)).toThrow('model');
        expect(b, JSON.stringify(bad)).toThrow('model');
      }
    });

    it('非法 model 逐项抛错，合法 model（含第三方 provider/model:tag 与 120 字符边界）通过', () => {
      const invalidModels: unknown[] = [
        '',
        '   ',
        'a b',
        'claude\nsonnet',
        '"sonnet"',
        'model$1',
        'a'.repeat(121),
        123,
      ];
      for (const model of invalidModels) {
        const { a, b } = checkBoth({ model, effort: 'low' });
        expect(a, JSON.stringify(model)).toThrow('model');
        expect(b, JSON.stringify(model)).toThrow('model');
      }

      const validModels = [
        'sonnet',
        'claude-sonnet-4-6',
        'anthropic/claude-opus-4-6:2026+v1@prod[1]',
        'a'.repeat(120),
      ];
      for (const model of validModels) {
        const { a, b } = checkBoth({ model, effort: 'medium' });
        expect(a, model).not.toThrow();
        expect(b, model).not.toThrow();
      }
    });

    it('非法 effort 逐项抛错，五档合法 effort 全部通过', () => {
      for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
        const { a, b } = checkBoth({ model: 'sonnet', effort });
        expect(a, effort).not.toThrow();
        expect(b, effort).not.toThrow();
      }

      for (const effort of ['', 'none', 'minimal', 'huge', 'ultra', 'default', 'persistent', 'HIGH', null, undefined]) {
        const { a, b } = checkBoth({ model: 'sonnet', effort });
        expect(a, JSON.stringify(effort)).toThrow('effort');
        expect(b, JSON.stringify(effort)).toThrow('effort');
      }
    });

    it('非法 permissionMode 逐项抛错，undefined / auto / plan 通过', () => {
      for (const permissionMode of [undefined, 'auto', 'plan'] as const) {
        const { a, b } = checkBoth({ model: 'sonnet', effort: 'high', permissionMode });
        expect(a, String(permissionMode)).not.toThrow();
        expect(b, String(permissionMode)).not.toThrow();
      }

      for (const permissionMode of ['yolo', '', 'bypassPermissions', 'default', 'PLAN', null, 1]) {
        const { a, b } = checkBoth({ model: 'sonnet', effort: 'high', permissionMode: permissionMode as PermissionMode });
        expect(a, JSON.stringify(permissionMode)).toThrow('permissionMode');
        expect(b, JSON.stringify(permissionMode)).toThrow('permissionMode');
      }
    });
  });

  describe('codex / agy / pi 引擎（validateEngineConfig）', () => {
    it.each(['codex', 'agy', 'pi'] as const)('%s：空配置、非法 model 与不在模型表中的 model 均抛错', (engine) => {
      expect(() => validateEngineConfig(engine, null as unknown as SessionConfig)).toThrow('model');
      expect(() => validateEngineConfig(engine, undefined as unknown as SessionConfig)).toThrow('model');
      for (const model of ['', '   ', '\t\n', 42, null]) {
        expect(
          () => validateEngineConfig(engine, { model: model as string, effort: 'low' }),
          `${engine}:${JSON.stringify(model)}`,
        ).toThrow('model');
      }
      // 传入非空模型列表时必须命中
      expect(() => validateEngineConfig(engine, { model: 'missing-model', effort: 'low' }, ['allowed-a', 'allowed-b'])).toThrow('model');
      expect(() => validateEngineConfig(engine, { model: 'allowed-a', effort: 'low' }, ['allowed-a', 'allowed-b'])).not.toThrow();
      // 传入空数组时不强制限制模型白名单
      expect(() => validateEngineConfig(engine, { model: 'any-model', effort: 'low' }, [])).not.toThrow();
    });

    it.each(['codex', 'agy', 'pi'] as const)('%s：非法 permissionMode 逐项抛错，undefined / auto / plan 通过', (engine) => {
      for (const permissionMode of [undefined, 'auto', 'plan'] as const) {
        expect(() => validateEngineConfig(engine, { model: 'm1', effort: 'low', permissionMode })).not.toThrow();
      }
      for (const permissionMode of ['yolo', '', 'bypassPermissions', 'read-only', null, 0]) {
        expect(
          () => validateEngineConfig(engine, { model: 'm1', effort: 'low', permissionMode: permissionMode as PermissionMode }),
          `${engine}:${JSON.stringify(permissionMode)}`,
        ).toThrow('permissionMode');
      }
    });

    it('各引擎 effort 规则：agy 仅四档、codex 含扩展档与 default、pi 按语法与模型元数据限制', () => {
      // agy 拒绝四档之外的 effort
      for (const effort of ['', 'none', 'minimal', 'max', 'ultra', 'default', 'persistent', 'huge']) {
        expect(effortAllowedForEngine('agy', effort)).toBe(false);
        expect(() => validateEngineConfig('agy', { model: 'gemini', effort: effort as Effort })).toThrow('effort');
      }
      for (const effort of ['low', 'medium', 'high', 'xhigh'] as const) {
        expect(effortAllowedForEngine('agy', effort)).toBe(true);
        expect(() => validateEngineConfig('agy', { model: 'gemini', effort })).not.toThrow();
      }

      // codex 拒绝非白名单 effort
      for (const effort of ['', 'huge', 'custom', 'bad value']) {
        expect(effortAllowedForEngine('codex', effort)).toBe(false);
        expect(() => validateEngineConfig('codex', { model: 'gpt-5', effort: effort as Effort })).toThrow('effort');
      }

      // pi：语法边界 + unsupportedEfforts + efforts: [] 仅允许 none
      for (const effort of ['', ' ', 'a b', 'a/b', 'a\nb', '.dot', '-dash', 'x'.repeat(65)]) {
        expect(effortAllowedForEngine('pi', effort)).toBe(false);
        expect(() => validateEngineConfig('pi', { model: 'pi-m', effort: effort as Effort })).toThrow('effort');
      }
      const meta = { id: 'pi-m', efforts: ['none', 'low', 'high'], unsupportedEfforts: ['low'] };
      expect(isPiModelEffortAllowed(meta, 'low')).toBe(false);
      expect(isPiModelEffortAllowed(meta, 'high')).toBe(true);
      expect(() => validateEngineConfig('pi', { model: 'pi-m', effort: 'low' }, [meta])).toThrow('effort');
      expect(() => validateEngineConfig('pi', { model: 'pi-m', effort: 'high' }, [meta])).not.toThrow();

      const emptyEfforts = { id: 'pi-fixed', efforts: [] };
      expect(() => validateEngineConfig('pi', { model: 'pi-fixed', effort: 'none' }, [emptyEfforts])).not.toThrow();
      expect(() => validateEngineConfig('pi', { model: 'pi-fixed', effort: 'low' }, [emptyEfforts])).toThrow('effort');
    });
  });
});
