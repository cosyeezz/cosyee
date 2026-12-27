import { describe, expect, it } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { handoffDefaults, handoffSummaryText, resetHandoffChoices } from './handoffDefaults';

const MODELS = {
  list: [
    { value: 'm1', displayName: 'M1', efforts: ['low', 'medium', 'high'] },
    { value: 'm2', displayName: 'M2', efforts: ['low', 'medium', 'high'] },
  ] as never,
  map: null,
};
const base = {
  from: 'a',
  memory: { a: { model: 'm2', effort: 'low' as const } },
  defaults: { model: 'm1', effort: 'medium' as const },
  models: { a: MODELS },
};
const pref = { organize: { account: 'b', model: 'm1', effort: 'high' as const }, target: { account: 'b', model: 'm2' } };

describe('handoffDefaults', () => {
  it('无记忆：整理取会话当前模型，新会话取原账号默认模型', () => {
    expect(handoffDefaults({ ...base, session: { model: 'm1', effort: 'high' } })).toEqual({
      organize: { account: 'a', model: 'm1', effort: 'high' },
      target: { account: 'a', model: 'm2', effort: 'low' },
    });
  });
  it('无记忆也无会话配置：两组都取原账号默认', () => {
    const d = handoffDefaults(base);
    expect(d.organize).toEqual({ account: 'a', model: 'm2', effort: 'low' });
    expect(d.target).toEqual(d.organize);
  });
  it('有记忆：原样取记忆（拷贝，不共享引用）', () => {
    const d = handoffDefaults({ ...base, pref });
    expect(d).toEqual(pref);
    expect(d.organize).not.toBe(pref.organize);
  });
  it('Pi 动态模型：无记忆时按模型 defaultEffort 取默认档，记忆里的动态值保留', () => {
    const models = {
      a: {
        list: [
          { value: 'p/a', displayName: 'A', efforts: ['high', 'none'], defaultEffort: 'none' },
          { value: 'p/b', displayName: 'B', efforts: ['custom', 'low'], defaultEffort: 'custom' },
        ] as never,
        map: null,
      },
    };
    expect(handoffDefaults({
      from: 'a', memory: {}, defaults: { model: '', effort: 'medium' }, models, engine: 'pi',
    }).target).toEqual({ account: 'a', model: 'p/a', effort: 'none' });
    expect(handoffDefaults({
      from: 'a', memory: { a: { model: 'p/b', effort: 'custom' as SessionConfig['effort'] } }, defaults: { model: '', effort: 'medium' }, models, engine: 'pi',
    }).target).toEqual({ account: 'a', model: 'p/b', effort: 'custom' });
    expect(handoffDefaults({
      from: 'a', memory: {}, defaults: { model: '', effort: 'medium' }, models, engine: 'pi',
      session: { model: 'removed', effort: 'high' },
    }).organize).toEqual({ account: 'a', model: 'p/a', effort: 'none' });
  });
});

describe('resetHandoffChoices', () => {
  it('Agy 立即整理沿用原强度，像到点执行一样由驱动选变体', () => {
    const choices = resetHandoffChoices({
      ...base, engine: 'agy', session: { model: 'a', effort: 'high' },
      models: { a: { map: null, list: [{ value: 'a', displayName: 'A', efforts: ['low', 'xhigh'] }] } },
    });
    expect(choices.organize).toEqual({ account: 'a', model: 'a', effort: 'high' });
  });
  it('到点交接：整理与新会话都取记忆（记忆的新会话账号 / 模型生效）', () => {
    expect(resetHandoffChoices({ ...base, pref, session: { model: 'm1', effort: 'high' } })).toEqual({
      organize: pref.organize,
      target: pref.target,
    });
  });
  it('没有记忆：整理 = 原账号 + 会话当前模型', () => {
    expect(resetHandoffChoices({ ...base, session: { model: 'm1', effort: 'high' } }).organize).toEqual({ account: 'a', model: 'm1', effort: 'high' });
  });
});

describe('handoffSummaryText', () => {
  it.each([
    ['claude', '整理 a·m1 → 新会话 Agy b·m2'],
    ['agy', '整理 a·m1 → 新会话 b·m2'],
  ] as const)('从 %s 交给 Agy 仅跨引擎时显示类型名', (source, expected) => {
    expect(handoffSummaryText(
      { organize: { account: 'a', model: 'm1' }, target: { engine: 'agy', account: 'b', model: 'm2' } },
      (id) => id, (_, model) => model, source,
    )).toBe(expected);
  });

  it('「整理 账号·模型 → 新会话 账号·模型」', () => {
    const text = handoffSummaryText(
      { organize: { account: 'a', model: 'm1' }, target: { account: 'b', model: 'm2' } },
      (id) => ({ a: '个人', b: '团队' })[id] ?? id,
      (_acct, m) => m.toUpperCase(),
    );
    expect(text).toBe('整理 个人·M1 → 新会话 团队·M2');
  });
});

describe('Codex 交接默认', () => {
  const models = {
    a: {
      list: [
        { value: 'astra', displayName: 'Astra', efforts: ['low', 'medium', 'high', 'persistent'], defaultEffort: 'low' },
        { value: 'mini', displayName: 'Mini', efforts: ['low', 'high'], defaultEffort: 'high' },
      ] as never,
      map: null,
    },
  };
  const codexBase = {
    from: 'a',
    engine: 'codex' as const,
    memory: { a: { model: 'astra', effort: 'persistent' as const } },
    defaults: { model: 'astra', effort: 'default' as const },
    models,
  };

  it('无记忆：整理保留会话当前的持久档位，新会话取原账号默认', () => {
    expect(handoffDefaults({ ...codexBase, memory: undefined, session: { model: 'astra', effort: 'persistent' } })).toEqual({
      organize: { account: 'a', model: 'astra', effort: 'persistent' },
      target: { account: 'a', model: 'astra', effort: 'default' },
    });
  });

  it('记忆 / 会话档位不被模型支持时回 default', () => {
    expect(handoffDefaults({
      ...codexBase,
      memory: { a: { model: 'mini', effort: 'persistent' } },
      defaults: { model: 'mini', effort: 'default' },
      session: { model: 'mini', effort: 'persistent' },
    })).toEqual({
      organize: { account: 'a', model: 'mini', effort: 'default' },
      target: { account: 'a', model: 'mini', effort: 'default' },
    });
  });
});
