import { describe, expect, it } from 'vitest';
import { MAIN_ENGINE_IDS, mainModelPolicy, supportsVm } from '@cosyee/shared';
import { switchEngineChoices, type SwitchEngineAccount, type SwitchEngineInput } from './switchEngineChoices';

const account: SwitchEngineAccount = {
  id: 'one', label: '个人', place: 'host', quota: null,
  models: { map: null, list: [
    { value: 'first', displayName: '甲', efforts: ['low', 'high'], unsupportedEfforts: ['high'] },
    { value: 'second', displayName: '乙', efforts: ['medium'] },
  ] },
};
const source = MAIN_ENGINE_IDS.find(supportsVm)!;
const input: SwitchEngineInput = {
  from: { engine: source, id: account.id, place: 'host' }, now: 100,
  accounts: { [source]: [account, { ...account, place: 'vm' }] },
};

describe('switchEngineChoices', () => {
  it.each(MAIN_ENGINE_IDS)('%s 可作目标，同名账号按引擎区分，强度排除不支持项', engine => {
    const from = { ...input.from, engine: MAIN_ENGINE_IDS.find(id => id !== engine)! };
    const c = switchEngineChoices({ ...input, from, accounts: { [from.engine]: [account], [engine]: [account] } });
    expect(c.engines.map(e => e.id)).toEqual(MAIN_ENGINE_IDS);
    expect(c.choice).toMatchObject({ engine, model: 'first', account: { id: 'one', place: 'host' }, organize: { id: 'one' } });
    if (mainModelPolicy(engine).mode === 'defaultOnly') expect(c.efforts.map(e => e.id)).toEqual(['default']);
    else expect(c.efforts.map(e => e.id)).toContain('low');
    expect(c.efforts.map(e => e.id)).not.toContain('high');
  });

  it('空档位不能补回目录明确禁止的占位强度', () => {
    for (const [engine, blocked] of [['pi', 'none'], ['codex', 'default']] as const) {
      const target = { ...account, models: { map: null, list: [{ value: 'm', displayName: '甲', efforts: [], unsupportedEfforts: [blocked] }] } };
      const c = switchEngineChoices({ ...input, from: { ...input.from, engine: 'claude' },
        accounts: { claude: [account], [engine]: [target] } }, { engine });
      expect(c.efforts).toEqual([]);
      expect(c.choice).toBeUndefined();
    }
  });
  it('空目录档位、缺少档位、明确关闭和默认不互换', () => {
    const pick = (engine: 'pi' | 'codex', efforts?: string[], effort?: string) => {
      const target = { ...account, models: { map: null, list: [{ value: 'm', displayName: '甲', efforts }] } };
      return switchEngineChoices({ ...input, from: { ...input.from, engine: 'claude' },
        accounts: { claude: [account], [engine]: [target] } }, { engine, effort });
    };
    expect(pick('pi', []).choice?.effort).toBe('none');
    expect(pick('pi').choice).toBeUndefined();
    expect(pick('codex', []).choice?.effort).toBe('default');
    expect(pick('codex', [], 'none')).toMatchObject({ effort: 'none', invalidEffort: true, choice: undefined });
    expect(pick('pi', ['none'], 'none').choice?.effort).toBe('none');
    expect(pick('pi', ['low'], 'high')).toMatchObject({ effort: 'high', invalidEffort: true, choice: undefined });
  });

  it('同引擎同账号必须换位置，不能靠改模型提交', () => {
    expect(switchEngineChoices(input, { engine: source, account: input.from, model: 'second' }).choice).toBeUndefined();
    expect(switchEngineChoices(input).choice?.account).toEqual({ id: 'one', place: 'vm' });
  });

  it('无账号、停用、额度耗尽、空目录均不可选；过期窗口不阻挡', () => {
    const engine = MAIN_ENGINE_IDS.find(id => id !== source)!;
    const quota = [{ label: '周', key: 'week', percent: 100, resetsAt: 101, severity: 'normal' as const }];
    const data = { ...input, accounts: { ...input.accounts, [engine]: [
      { ...account, disabled: true, note: '未登录' }, { ...account, id: 'two', quota },
      { ...account, id: 'three', models: { list: [], map: null } },
    ] } };
    const c = switchEngineChoices(data, { engine });
    expect(c.engines.find(e => e.id === engine)?.reason).toBe('未登录');
    expect(c.accounts.map(a => a.reason)).toEqual(['未登录', expect.stringContaining('已用尽'), '没有可用模型']);
    expect(c.choice).toBeUndefined();
    expect(switchEngineChoices({ ...data, now: 102 }, { engine }).choice?.account.id).toBe('two');
    expect(switchEngineChoices(input).engines.find(e => e.id === engine)?.reason).toBe('没有可用账号');
  });

  it('账号偏好先于首项，显式选择失效时不替换账号或模型', () => {
    const vm = { ...account, place: 'vm' as const, preferred: { model: 'second', effort: 'medium' } };
    const c = switchEngineChoices({ ...input, accounts: { [source]: [account, vm] } });
    expect(c.choice?.model).toBe('second');
    expect(switchEngineChoices(input, { account: { id: 'gone', place: 'host' } }).choice).toBeUndefined();
    expect(switchEngineChoices(input, { model: 'gone' }).choice).toBeUndefined();
    expect(switchEngineChoices(input, { engine: 'gone' as typeof source })).toMatchObject({ engine: 'gone', choice: undefined });
  });
});
