import { expect, it, vi } from 'vitest';
import { cwd, directoryFixture } from './directoryFixture.js';
import { runningPins } from './sessionFixture.js';
import { summaryAccounts } from './summaryAccounts.js';

function sources() {
  const source = (engine: string) => ({ accountFor: vi.fn((id: string) => id === engine) });
  return {
    claude: { activeId: vi.fn((): string | null => 'default'), sessionAccountState: vi.fn((id: string) => ({ missing: id === 'removed' })) },
    agy: source('agy'), codex: source('codex'), pi: source('pi'), codebuddy: source('codebuddy'), dsh: source('dsh'), kirocli: source('kirocli'),
  };
}

it.each(['default', null])('默认账号 %s 批内只读一次，换批重新读取', value => {
  const pools = sources();
  const active = pools.claude.activeId.mockReturnValue(value);
  const { accountOf } = summaryAccounts(() => ({ engine: 'claude' }), pools);
  const batch = { states: new Map() };
  expect(accountOf('a', batch)).toBe(value);
  active.mockReturnValue('changed');
  expect(accountOf('b', batch)).toBe(value);
  expect(active).toHaveBeenCalledTimes(1);
  expect(accountOf('a', { states: new Map() })).toBe('changed');
  expect(active).toHaveBeenCalledTimes(2);
});

it('不带批次每次现读，未知引擎不回退到 Claude', () => {
  const pools = sources();
  const { accountOf, accountMissingOf } = summaryAccounts(engine => ({ engine }), pools);
  expect(accountOf('claude')).toBe('default');
  pools.claude.activeId.mockReturnValue('next');
  expect(accountOf('claude')).toBe('next');
  expect(accountOf('unknown')).toBeNull();
  let missing: boolean | undefined;
  expect(() => { missing = accountMissingOf('unknown'); }).not.toThrow();
  expect(missing).toBe(false);
  expect(pools.claude.activeId).toHaveBeenCalledTimes(2);
  expect(pools.claude.sessionAccountState).not.toHaveBeenCalled();
});

it.each(['claude', 'agy', 'codex', 'pi', 'codebuddy', 'dsh', 'kirocli'])('%s 使用自己的账号源判断缺失', engine => {
  const pools = sources();
  const { accountOf, accountMissingOf } = summaryAccounts(id => ({ engine, accountId: id === 'empty' ? undefined : id === 'removed' ? 'gone' : engine }), pools);
  expect(accountOf('removed')).toBe('gone');
  expect(accountMissingOf('removed')).toBe(true);
  expect(accountMissingOf('ok')).toBe(false);
  expect(accountMissingOf('empty')).toBe(engine !== 'claude');
  expect(pools.claude.sessionAccountState.mock.calls).toEqual(engine === 'claude' ? [['removed'], ['ok']] : []);
});

it.each(['shared', undefined])('同批置顶占位按引擎隔离账号 %s 的缺失状态', async accountId => {
  const pools = sources();
  const deps = summaryAccounts(id => ({ engine: id.split('-')[0]!, accountId }), pools);
  const check = vi.spyOn(deps, 'accountMissingOf');
  const { sessions } = directoryFixture().open({ pins: runningPins(cwd, 'claude', 'pi', 'pi-copy'), ...deps });
  vi.spyOn(sessions, 'locate').mockResolvedValue(null);
  const rows = await sessions.pins();
  expect(rows.map(r => [r.id, r.account, r.accountMissing])).toEqual([
    ['claude', accountId ?? 'default', undefined], ['pi', accountId ?? 'default', true], ['pi-copy', accountId ?? 'default', true],
  ]);
  expect(check).toHaveBeenCalledTimes(2);
});
