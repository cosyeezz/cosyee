import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { setupIssueOf, type EgressInfo, type EngineAccountInfo, type SetupNeed } from '@cosyee/shared';
import { createEngineRegistry, type RuntimeRegistry } from './index.js';
import { fakeAdapter } from './fake-adapter.js';
import { accountReady } from './ready.js';
import { testMailbox } from '../testing/mailbox.js';
import { createTestResources } from './testing.js';

const types = ['claude', 'codex', 'pi', 'agy', 'kirocli', 'codebuddy', 'dsh'];
const registries: RuntimeRegistry[] = [];
afterEach(async () => { for (const r of registries.splice(0)) await r.dispose(); });

const blocked = (need: EgressInfo['need']): EgressInfo => ({ mode: 'proxy', state: 'blocked', reason: '缺 ' + need, need });
const absent = { available: false, reason: '没有安装' };

describe.each(types)('%s 缺配置', type => {
  const target = { type, accountId: 'a' };
  it.each<[SetupNeed, string, EngineAccountInfo['state'] | undefined, EgressInfo | undefined]>([
    // 每一行都同时缺后面的全部项，只应报第一项。
    ['engine', 'EGRESS_BLOCKED', undefined, blocked('engine')],
    ['account', 'ACCOUNT_NOT_FOUND', undefined, blocked('network')],
    ['account', 'ACCOUNT_UNAVAILABLE', 'disabled', blocked('network')],
    ['login', 'ACCOUNT_UNAVAILABLE', 'auth-required', blocked('network')],
    ['network', 'EGRESS_BLOCKED', 'ready', blocked('network')],
    ['vm', 'EGRESS_BLOCKED', 'ready', blocked('vm')],
    ['install', 'ENGINE_UNAVAILABLE', 'ready', { mode: 'proxy', state: 'ok' }],
  ])('%s：%s（账号 %s）', (need, code, state, egress) => {
    const error = accountReady(target, state && { state }, egress, absent);
    expect(error?.code).toBe(code);
    expect(setupIssueOf(error)).toEqual({ need, type, accountId: 'a' });
  });

  it('登录状态未知、网关还没启动都放行', () => {
    for (const state of ['ready', 'unknown'] as const) {
      expect(accountReady(target, { state })).toBeUndefined();
      expect(accountReady(target, { state }, { mode: 'proxy', state: 'idle' }, { available: true })).toBeUndefined();
    }
  });
});

function setup() {
  const f = fakeAdapter();
  let info: EgressInfo = { mode: 'proxy', state: 'blocked', reason: '请先选择网络', need: 'network' };
  let vm = false;
  let loggedIn = true;
  const accounts = f.adapter.accounts;
  f.adapter.accounts = async () => (await accounts()).map(a => loggedIn ? a : { ...a, state: 'auth-required' as const });
  const registry: RuntimeRegistry = createEngineRegistry({
    createMailbox: testMailbox(() => registry),
    machine: 'local', database: ':memory:', resources: createTestResources(),
    route: { routeOf: r => (r.accountId === 'a' && vm ? { place: 'vm', via: 'unset' } : { place: 'host' }), onChange: () => () => {} },
    bindings: { namespaceOf: ref => ref.accountId === 'a' && vm ? '' : null,
      info: ref => ref.accountId === 'a' && vm ? info : { mode: 'direct', state: 'ok' }, onChange: () => () => {} },
    spawn: () => { throw new Error('测试不启动进程'); }, fetch: async () => { throw new Error('测试不联网'); },
  });
  registries.push(registry);
  registry.register(f.adapter);
  return { ...f, registry, setVm: (v: boolean) => { vm = v; }, setLogin: (v: boolean) => { loggedIn = v; },
    setInfo: (v: EgressInfo) => { info = v; } };
}
const ref = (accountId: string) => ({ machine: 'local', type: 'scripted', accountId });
const text = (messageId: string) => ({ messageId, content: [{ type: 'text' as const, text: messageId }] });

describe('发送时检查', () => {
  it('没登录时说明原因，登录后同一条消息重发成功，不用重启', async () => {
    const f = setup();
    f.setLogin(false);
    const engine = await f.registry.get('scripted');
    const failed = await engine.open({ account: ref('a'), cwd: tmpdir() }).catch(e => e);
    expect(setupIssueOf(failed)).toEqual({ need: 'login', type: 'scripted', accountId: 'a' });
    f.setLogin(true);
    const session = await engine.open({ account: ref('a'), cwd: tmpdir() });
    await session.send(text('one'));
    expect(f.lastRequest()?.messages[0]).toMatchObject({ messageId: 'one' });
  });

  it('会话开着时退出登录：这条发送失败，登录后原样重发成功', async () => {
    const f = setup();
    const session = await (await f.registry.get('scripted')).open({ account: ref('a'), cwd: tmpdir() });
    f.setLogin(false);
    const failed = await session.send(text('one')).catch(e => e);
    expect(setupIssueOf(failed)).toMatchObject({ need: 'login' });
    f.setLogin(true);
    await session.send(text('one'));
    expect(f.lastRequest()?.messages[0]).toMatchObject({ messageId: 'one' });
  });

  it('一个账号缺网络不影响其他账号的会话', async () => {
    const f = setup();
    f.setVm(true);
    const engine = await f.registry.get('scripted');
    const main = await engine.open({ account: ref('b'), cwd: tmpdir() });
    const failed = await engine.open({ account: ref('a'), cwd: tmpdir(), kind: 'delegate', unattended: true }).catch(e => e);
    expect(setupIssueOf(failed)).toEqual({ need: 'network', type: 'scripted', accountId: 'a' });
    expect(failed.message).toBe('请先为账号选择网络');
    await main.send(text('main'));
    expect(f.lastRequest()?.messages[0]).toMatchObject({ messageId: 'main' });
  });

  it('checkAccount 与发送用同一套判断', async () => {
    const f = setup();
    await expect(f.registry.checkAccount('scripted', 'a')).resolves.toBeUndefined();
    expect(setupIssueOf(await f.registry.checkAccount('scripted', 'disabled').catch(e => e))).toMatchObject({ need: 'account' });
    expect(setupIssueOf(await f.registry.checkAccount('scripted', 'gone').catch(e => e))).toMatchObject({ need: 'account', accountId: 'gone' });
  });
});
