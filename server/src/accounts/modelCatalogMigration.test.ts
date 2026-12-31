import { afterEach, expect, it, vi } from 'vitest';
import type { SubagentRoute } from '@cosyee/shared';
import { sanitize, type StateStore } from '../workspaces.js';
import { migratePiRoutes } from './modelCatalogMigration.js';

function pi(model: string | null = 'small', pinAccount?: string): SubagentRoute {
  return { backend: 'pi', group: 'pi', model, effort: 'high', pinAccount };
}
function fixture() {
  const state = sanitize({});
  state.piAccounts.list = ['aaaa', 'bbbb', 'cccc'].map(id => ({
    id, label: id, dir: id, createdAt: 0, provider: 'demo', authType: 'custom',
  }));
  state.disabledAccounts.pi = ['cccc'];
  state.subagents = { delegate: { default: pi() } };
  const save = vi.fn();
  const stub: Pick<StateStore, 'state' | 'save' | 'isAccountDisabled'> = {
    state, save, isAccountDisabled: (family, id) => !!state.disabledAccounts[family]?.includes(id),
  };
  const store = stub as StateStore;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  return { state, store, save, warn };
}
afterEach(() => { vi.restoreAllMocks(); });

it('迁移镜像、各预设及备选，重复完整 ID 不冲突；不改会话，重入不再读取或写盘', () => {
  const { state, store, save, warn } = fixture();
  const profile = state.toolProfiles[state.currentProfile]!;
  const other: SubagentRoute = { backend: 'codex', group: 'codex', model: 'small', effort: null,
    pinAccount: 'aaaa', fallbacks: [{ group: 'pi', model: 'small', effort: 'high' }] };
  profile.subagents = { delegate: { default: pi(), agents: { other, full: pi('old/small'), empty: pi(null) } } };
  state.toolProfiles.other = structuredClone(profile);
  state.sessionConfigs.session = { engine: 'pi', model: 'small', effort: 'high' };
  const models = vi.fn(() => ['demo/small']);
  migratePiRoutes(store, models);
  migratePiRoutes(store, models);
  expect(models.mock.calls).toEqual([['aaaa'], ['bbbb']]);
  expect(state.subagents.delegate.default).toEqual(pi('demo/small'));
  for (const p of [profile, state.toolProfiles.other]) {
    const { delegate } = p!.subagents;
    expect(delegate.default).toEqual(pi('demo/small'));
    expect(delegate.agents!.other).toMatchObject({ model: 'small', fallbacks: [{ model: 'demo/small', effort: 'high' }] });
    expect(delegate.agents!.full).toEqual(pi('old/small'));
    expect(delegate.agents!.empty).toEqual(pi(null));
  }
  expect(state.sessionConfigs.session.model).toBe('small');
  expect(save).toHaveBeenCalledTimes(1);
  expect(warn).not.toHaveBeenCalled();
});

it.each([null, [], ['other/small'], ['invalid'], ['demo/small', 'other/small']].map(list => ({ list })))('目录不完整或冲突时只迁移能确定的指定账号：$list', ({ list }) => {
  const { state, store, warn } = fixture();
  const pinned = pi('small', 'aaaa');
  const disabled = pi('small', 'cccc');
  state.subagents.delegate.agents = { pinned, disabled };
  migratePiRoutes(store, id => id === 'aaaa' ? ['demo/small'] : list);
  expect(state.subagents.delegate.default).toEqual(pi());
  expect(pinned.model).toBe('demo/small');
  expect(disabled.model).toBe('small');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('重新选择'));
});

it('不猜后缀、也不写入会在重启时被清空的 ID；目录补齐后按当前选择重试', () => {
  const { state, store, save } = fixture();
  migratePiRoutes(store, () => ['provider/org/small', `${'x'.repeat(125)}/small`]);
  expect(save).not.toHaveBeenCalled();
  state.subagents.delegate.default = pi('new');
  migratePiRoutes(store, () => ['demo/small', 'demo/new']);
  expect(state.subagents.delegate.default.model).toBe('demo/new');
});

it('辅助、邮件、保险库及账号模型与交接偏好按各自范围迁移', () => {
  const { state, store } = fixture();
  state.auxiliary!.translate.route = pi();
  state.mail!.digest.route = pi();
  state.vault!.ai.organize.imageRoute = pi();
  state.engineConfigs = { 'pi:aaaa': { engine: 'pi', model: 'large', effort: 'high' } };
  state.handoffPrefs.default = { target: { engine: 'pi', account: 'bbbb', model: 'large' } };
  state.handoffPrefs['pi:aaaa'] = { target: { engine: 'codex', account: 'aaaa', model: 'large' } };
  migratePiRoutes(store, id => ['demo/small', `${id}/large`]);
  for (const route of [state.auxiliary!.translate.route, state.mail!.digest.route, state.vault!.ai.organize.imageRoute]) {
    expect(route.model).toBe('demo/small');
  }
  expect(state.engineConfigs['pi:aaaa'].model).toBe('aaaa/large');
  expect(state.handoffPrefs.default.target.model).toBe('bbbb/large');
  expect(state.handoffPrefs['pi:aaaa'].target.model).toBe('large');
});
