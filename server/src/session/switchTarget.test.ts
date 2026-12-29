import { describe, expect, it, vi } from 'vitest';
import {
  MAIN_ENGINE_IDS, MAIN_ENGINES, defaultMainEffort, supportsVm,
  type AccountPlace, type MainEngineId, type Route,
} from '@cosyee/shared';
import { AccountDatabase, type AccountRecord } from '../accounts/database.js';
import type { VmStatus } from '../engine/contract.js';
import type { EngineConfigModels } from '../engine/validate.js';
import { checkSwitchTarget, type SwitchTargetRequest, type SwitchTargetPorts } from './switchTarget.js';

function fixture(engine: MainEngineId = 'codex', place: AccountPlace = 'host') {
  const account = { family: MAIN_ENGINES[engine].family, id: 'acct1' };
  const row: AccountRecord = {
    ...account, generation: 1, place, dir: null, label: '', createdAt: 1, position: 1,
    removedAt: null, disabled: false, shown: true,
    ...(engine === 'kirocli' ? { api: { kind: 'kiro' as const } } : {}),
  };
  const request: SwitchTargetRequest = {
    source: { engine: 'claude', place: 'host', using: [] },
    engine, account, model: 'model1', effort: defaultMainEffort(engine),
  };
  const state = { loggedIn: true, loggingIn: false, bindable: true };
  const vmStatus = vi.fn((): VmStatus | null => ({ kind: 'wsl2', state: 'running' }));
  const routeOf = vi.fn((): Route => row.place === 'vm' ? { place: 'vm', via: 'direct' } : { place: 'host' });
  const models = vi.fn((): EngineConfigModels | undefined => [{ id: 'model1', efforts: ['medium'] }]);
  const ports: SwitchTargetPorts = {
    accounts: { resolveMovedToResult: () => ({ ok: true, record: row }) },
    status: () => state, occupation: () => 'idle', routeOf, vmStatus, models,
  };
  const check = () => checkSwitchTarget(request, ports);
  const preview = () => {
    const result = check();
    if (!result.ok) throw new Error(result.reason);
    return result;
  };
  return { row, request, state, ports, routeOf, vmStatus, models, check, preview };
}

type Fixture = ReturnType<typeof fixture>;

describe('目标账号', () => {
  it.each<[string, (f: Fixture) => void]>([
    ['account-missing', f => {
      f.ports.accounts.resolveMovedToResult = () => ({ ok: false, reason: 'account-missing', message: '账号迁移链成环:' });
    }],
    ['account-missing', f => { f.request.account.id = ''; }],
    ['account-disabled', f => { f.row.disabled = true; }],
    ['login-in-progress', f => { f.state.loggingIn = true; }],
    ['not-logged-in', f => { f.state.loggedIn = false; }],
    ['account-type', f => { f.request.account.family = 'pi'; }],
    ['account-unbindable', f => { f.state.bindable = false; }],
    ['occupied', f => { f.ports.occupation = () => 'exclusive'; }],
    ['place-missing', f => { delete f.row.place; }],
    ['route-changed', f => { f.routeOf.mockReturnValue({ place: 'vm', via: 'direct' }); }],
    ['account-unavailable', f => { f.ports.accounts.resolveMovedToResult = () => { throw new Error('账号迁移链成环:'); }; }],
  ])('%s 不回落默认账号', (reason, change) => {
    const f = fixture();
    change(f);
    expect(f.check()).toEqual({ ok: false, reason });
    expect(f.models).not.toHaveBeenCalled();
    expect(f.vmStatus).not.toHaveBeenCalled();
  });

  it('普通会话使用不是独占操作', () => {
    const f = fixture();
    f.ports.occupation = () => 'session';
    expect(f.check().ok).toBe(true);
  });

  it('桥接投影不按普通接口账号放行', () => {
    const f = fixture('claude');
    f.row.api = { kind: 'codebuddy', codebuddyAccountId: 'buddy1' };
    f.ports.status = row => ({ ...f.state, bindable: !row.api?.codebuddyAccountId });
    expect(f.check()).toEqual({ ok: false, reason: 'account-unbindable' });
  });

  it('同存储族也要核对实际类型', () => {
    const f = fixture('claude');
    f.row.api = { kind: 'kiro' };
    expect(f.check()).toEqual({ ok: false, reason: 'account-type' });
  });

  it.each(['acct3', 'acct1', 'lost1', null])('真实迁移链第二跳 → %s', end => {
    const f = fixture();
    const db = new AccountDatabase({ file: ':memory:' });
    try {
      // 正常写入会拒绝成环，直接给内存库造损坏的旧数据。
      const insert = db['db'].prepare(`INSERT INTO accounts(family,id,dir,label,created,position,removed,moved_to,place)
        VALUES ('codex',?,?, '',1,1,?,?,'host')`);
      insert.run('acct1', 'a', 1, 'acct2');
      insert.run('acct2', 'b', 1, end);
      insert.run('acct3', 'c', null, null);
      f.ports.accounts = db;
      if (end === 'acct3') {
        expect(f.preview().target.account.id).toBe('acct3');
        expect(f.models).toHaveBeenCalledWith('codex', 'acct3');
        expect(f.request.account.id).toBe('acct1');
      } else {
        expect(f.check()).toEqual({ ok: false, reason: end === 'acct1' ? 'migration-cycle' : 'migration-broken' });
      }
    } finally { db.close(); }
  });
});

describe('位置与网络', () => {
  it.each(MAIN_ENGINE_IDS)('%s 本机只读，零次查询虚拟机', engine => {
    const f = fixture(engine);
    f.request.source.place = 'vm';
    const first = f.preview();
    expect(checkSwitchTarget(f.request, f.ports, first.target)).toEqual(first);
    expect(f.vmStatus).not.toHaveBeenCalled();
  });

  it.each([...MAIN_ENGINE_IDS.filter(id => !supportsVm(id)), 'unknown'])('%s 未开放', engine => {
    const f = fixture('codex', 'vm');
    f.request.engine = engine as MainEngineId;
    if (MAIN_ENGINE_IDS.includes(f.request.engine)) {
      f.request.account.family = f.row.family = MAIN_ENGINES[f.request.engine].family;
    }
    expect(f.check()).toEqual({ ok: false, reason: engine === 'unknown' ? 'account-type' : 'vm-unsupported' });
    expect(f.vmStatus).not.toHaveBeenCalled();
  });

  it.each<[string, (f: Fixture) => void]>([
    ['network-unavailable', f => { f.routeOf.mockReturnValue({ place: 'vm', via: 'unset' }); }],
    ['network-unavailable', f => { f.routeOf.mockImplementation(() => { throw new Error('offline'); }); }],
    ['vm-stopped', f => { f.vmStatus.mockReturnValue({ kind: 'wsl2', state: 'stopped' }); }],
    ['vm-unavailable', f => { f.vmStatus.mockReturnValue({ kind: 'none', state: 'unsupported' }); }],
    ['vm-unavailable', f => { f.vmStatus.mockReturnValue(null); }],
    ['vm-unavailable', f => { f.vmStatus.mockImplementation(() => { throw new Error('fault'); }); }],
  ])('%s', (reason, change) => {
    const f = fixture('codex', 'vm');
    change(f);
    expect(f.check()).toEqual({ ok: false, reason });
    expect(f.models).not.toHaveBeenCalled();
  });
});

it('普通 Pi 预检仍按目录校验 default', () => {
  const f = fixture('pi');
  f.request.effort = 'default';
  f.models.mockReturnValue([{ id: 'model1', efforts: ['high'] }]);
  expect(f.check()).toEqual({ ok: false, reason: 'effort-invalid' });
});

describe('模型和强度', () => {
  it.each<[string, EngineConfigModels | undefined]>([
    ['models-unavailable', undefined], ['models-unavailable', []], ['model-missing', ['other']],
    ['efforts-unavailable', ['model1']],
    ['effort-invalid', [{ id: 'model1', efforts: ['high'] }]],
    ['effort-invalid', [{ id: 'model1', efforts: [] }]],
    ['effort-invalid', [{ id: 'model1', efforts: ['medium'], unsupportedEfforts: ['medium'] }]],
  ])('%s %j', (reason, models) => {
    const f = fixture();
    f.models.mockReturnValue(models);
    expect(f.check()).toEqual({ ok: false, reason });
  });

  it('目录异常不透出原文', () => {
    const f = fixture();
    f.models.mockImplementation(() => { throw new Error('offline'); });
    expect(f.check()).toEqual({ ok: false, reason: 'models-unavailable' });
  });

  it('Claude 也必须命中目标目录', () => {
    const f = fixture('claude');
    f.models.mockReturnValue(['other']);
    expect(f.check()).toEqual({ ok: false, reason: 'model-missing' });
  });

  it('模型声明不能放宽引擎档位', () => {
    const f = fixture();
    f.request.effort = 'invalid';
    f.models.mockReturnValue([{ id: 'model1', efforts: ['invalid'] }]);
    expect(f.check()).toEqual({ ok: false, reason: 'effort-invalid' });
  });

  it('支持跟随默认值的空档位模型不能指定 none', () => {
    const f = fixture('codex');
    f.models.mockReturnValue([{ id: 'model1', efforts: [] }]);
    f.request.effort = 'none';
    expect(f.check()).toEqual({ ok: false, reason: 'effort-invalid' });
  });

  it('空档位按引擎校验关闭思考和默认值', () => {
    for (const engine of ['pi', 'codex'] as const) {
      const f = fixture(engine);
      f.models.mockReturnValue([{ id: 'model1', efforts: [] }]);
      f.request.effort = engine === 'pi' ? 'none' : 'default';
      expect(f.preview().needsTrial).toBe(true);
    }
  });
});

describe('分类、降级与确认后复核', () => {
  it.each(MAIN_ENGINE_IDS.flatMap(from => MAIN_ENGINE_IDS.map(to => [from, to] as const)))(
    '%s → %s', (from, to) => {
      const f = fixture(to);
      f.request.source.engine = from;
      expect(f.preview().mode).toBe('new-native');
      f.request.source.place = 'vm';
      expect(f.preview().mode).toBe('new-native');
    },
  );

  it('仅凭接口类型不能证明原生身份连续', () => {
    const f = fixture('claude', 'vm');
    f.row.api = { kind: 'api' };
    expect(f.preview().mode).toBe('new-native');
  });

  it('只报告源实际使用且目标缺少的能力', () => {
    const f = fixture('kirocli');
    f.request.source.using = ['plan', 'images', 'fork', 'rewind', 'subagents', 'background', 'images'];
    expect(f.preview().losses).toEqual([
      { capability: 'rewind' }, { capability: 'fork' }, { capability: 'images' }, { capability: 'subagents' },
    ]);
    f.request.source.engine = 'agy';
    expect(f.preview().losses).toEqual([{ capability: 'fork' }, { capability: 'images' }]);
  });

  it.each<[string, (f: Fixture) => void]>([
    ['账号代次', f => { f.row.generation++; }],
    ['迁移终点', f => { f.row.id = 'acct2'; }],
    ['位置', f => { f.row.place = 'vm'; }],
    ['目标模型', f => { f.request.model = 'other'; f.models.mockReturnValue([{ id: 'other', efforts: ['medium'] }]); }],
    ['模型档位', f => { f.models.mockReturnValue([{ id: 'model1', efforts: ['medium', 'high'] }]); }],
    ['强度', f => { f.request.effort = 'default'; }],
    ['默认强度', f => { f.models.mockReturnValue([{ id: 'model1', efforts: ['medium'], defaultEffort: 'medium' }]); }],
    ['不支持的强度', f => { f.models.mockReturnValue([{ id: 'model1', efforts: ['medium'], unsupportedEfforts: ['high'] }]); }],
  ])('确认后%s变化', (_, change) => {
    const f = fixture();
    const { target } = f.preview();
    change(f);
    expect(checkSwitchTarget(f.request, f.ports, target)).toEqual({ ok: false, reason: 'target-changed' });
  });

  it('别名没变但实际模型已变化', () => {
    const f = fixture('claude');
    const meta = { id: 'model1', resolvedModel: 'first', efforts: ['medium'] };
    f.models.mockReturnValue([meta]);
    const { target } = f.preview();
    meta.resolvedModel = 'second';
    expect(checkSwitchTarget(f.request, f.ports, target)).toEqual({ ok: false, reason: 'target-changed' });
  });

  it('确认时不能复用原来可用的目录或档位', () => {
    const f = fixture();
    const { target } = f.preview();
    f.models.mockReturnValue(['other']);
    expect(checkSwitchTarget(f.request, f.ports, target)).toEqual({ ok: false, reason: 'model-missing' });
    f.models.mockReturnValue([{ id: 'model1', efforts: ['high'] }]);
    expect(checkSwitchTarget(f.request, f.ports, target)).toEqual({ ok: false, reason: 'effort-invalid' });
  });

  it('确认后重新检查虚拟机状态，停机时不推断账号已退出', () => {
    const f = fixture('codex', 'vm');
    const { target } = f.preview();
    f.state.loggedIn = false;
    f.vmStatus.mockReturnValue({ kind: 'wsl2', state: 'stopped' });
    expect(checkSwitchTarget(f.request, f.ports, target)).toEqual({ ok: false, reason: 'vm-stopped' });
  });

  it('确认后重新检查出口和账号可用性', () => {
    const f = fixture('codex', 'vm');
    const { target } = f.preview();
    f.routeOf.mockReturnValue({ place: 'vm', via: 'node', nodeId: 'other' });
    expect(checkSwitchTarget(f.request, f.ports, target)).toEqual({ ok: false, reason: 'target-changed' });
    f.row.disabled = true;
    expect(checkSwitchTarget(f.request, f.ports, target)).toEqual({ ok: false, reason: 'account-disabled' });
  });
});
