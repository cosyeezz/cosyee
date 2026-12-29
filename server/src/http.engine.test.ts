import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import { DELEGATE_ACCOUNT_GROUPS, backendForGroup, handoffPrefKey } from '@cosyee/shared';
import { createHandler, type HttpDeps } from './http.js';
import { decide } from './session/coordinator/occupancy.js';

function fixture(sessionEngine?: string, engineConfigs = {}) {
  const calls: unknown[] = [];
  const handler = createHandler({
    port: () => 12345, agentToken: 'mock',
    accounts: {},
    store: {
      setLastDraftAccount: (account: string) => calls.push(`remember:${account}`),
      state: { engineConfigs, defaults: { model: 'sonnet' }, accounts: { list: [{ id: 'shared01' }] }, kirocliAccounts: { list: [] } },
      rememberModelChoice: () => calls.push('account'),
      rememberEngineChoice: (engine: string) => calls.push(engine),
      setHandoffPref: (key: string) => calls.push(key),
    },
    manager: {
      engineIdOf: () => sessionEngine,
      sessionConfigOf: () => ({}),
      pendingAccountSwitch: () => false,
      listActiveSessions: () => [{ id: 's1' }],
      validateAccountSwitch: () => {
        const admission = decide(['quota-compact'], 'switch-account');
        return admission.action === 'reject' ? { ok: false, code: 409, error: admission.error } : { ok: true };
      },
      setDraftAccount: () => ({}),
      setStopOnReset: () => { calls.push('compact'); return { ok: true }; },
      validateEngineModels: (engine: string) => { calls.push(`validate:${engine}`); },
      engineList: (_account: string, _refresh: boolean, engine: string) => { calls.push(`load:${engine}`); return []; },
      createDraft: (_id: string, _cwd: string, config: unknown) => { calls.push(config); },
    },
    delegateModels: () => [],
  } as unknown as HttpDeps);
  async function request(url: string, body?: unknown, method = body ? 'POST' : 'GET') {
    const req = Object.assign(new PassThrough(), { method, url, headers: { host: '127.0.0.1:12345', 'x-cosyee-agent-token': body ? undefined : 'mock' } });
    let status = 0, result: unknown;
    const res = { req, writeHead(code: number) { status = code; }, end(data: string) { result = JSON.parse(data); } };
    req.end(JSON.stringify(body));
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    return { status, result };
  }
  return { request, calls };
}

it.each([
  ['claude', [], 'account', 'medium', 200, 'default'],
  ['agy', [], 'agy', 'medium', 200, 'agy:default'],
  ['codex', ['validate:codex'], 'codex', 'medium', 200, 'codex:default'],
  ['pi', ['load:pi'], 'pi', 'medium', 403, 'pi:default'],
  ['codebuddy', ['validate:codebuddy'], 'codebuddy', 'default', 200, 'codebuddy:default'],
  ['dsh', ['validate:dsh'], 'dsh', 'default', 200, 'dsh:default'],
  ['kirocli', ['validate:kirocli'], 'kirocli', 'default', 200, 'kirocli:default'],
] as const)('%s 草稿准备、默认配置、交接键和刷新权限', async (engine, prep, owner, effort, refresh, key) => {
  const { request, calls } = fixture(engine);
  expect((await request('/api/sessions', { engine, cwd: '/mock' })).status).toBe(200);
  expect(calls.splice(0)).toEqual([...prep, owner === 'account' ? { engine, model: 'sonnet' } : { engine }]);
  expect((await request('/api/defaults', { engine, model: 'sonnet', effort })).status).toBe(200);
  const validation = owner === 'account' ? [] : [`validate:${engine}`];
  expect(calls.splice(0)).toEqual([...validation, owner]);
  const compact = { account: 'default', model: 'sonnet' };
  expect((await request('/api/sessions/s1/retry-action', { action: 'compact', compact })).status).toBe(200);
  expect(calls.splice(0)).toEqual([...validation, 'compact']);
  expect(await request('/api/sessions/s1/account', { ...compact, effort })).toEqual({ status: 409, result: { error: '会话正在压缩并切回原账号' } });
  expect(calls.splice(0)).toEqual(validation);
  expect((await request('/api/sessions/s1/draft-account', { cwd: '/mock', account: 'default' })).status).toBe(200);
  expect(calls.splice(0)).toEqual(owner === 'account' ? ['remember:default'] : []);
  expect(handoffPrefKey(engine, 'default')).toBe(key);
  for (const url of [`/api/engines?engine=${engine}`, `/api/delegate/models?backend=${engine}`]) {
    expect((await request(`${url}&refresh=1`)).status).toBe(refresh);
  }
});

it('新草稿配置优先级：请求覆盖账号专属或引擎通用值，专属优先于通用', async () => {
  const { request } = fixture('codex', {
    'codex:': { model: 'generic', effort: 'low' },
    'codex:work': { model: 'specific', effort: 'high' },
  });
  for (const [account, model, effort] of [['work', 'specific', 'high'], ['other', 'generic', 'low']]) {
    const body = { cwd: '/mock', engine: 'codex', account };
    expect(await request('/api/sessions', body)).toMatchObject({ status: 200, result: { config: { model, effort } } });
    expect(await request('/api/sessions', { ...body, config: { model: 'explicit' } }))
      .toMatchObject({ status: 200, result: { config: { model: 'explicit', effort } } });
  }
});

it('旧草稿、委派组、跨引擎同族账号及刷新鉴权顺序', async () => {
  const { request, calls } = fixture();
  expect((await request('/api/sessions', { cwd: '/mock' })).status).toBe(200);
  expect(calls.splice(0)).toEqual([{ engine: 'claude', model: 'sonnet' }]);
  expect(handoffPrefKey(undefined, 'default')).toBe('default');
  expect(DELEGATE_ACCOUNT_GROUPS).toEqual(['claude', 'api', 'kiro', 'agy', 'codex', 'codebuddy', 'dsh', 'pi', 'kirocli']);
  expect(backendForGroup('kiro')).toBe('claude');
  expect(backendForGroup('api')).toBe('claude');
  const organize = { account: 'shared01', model: 'sonnet', effort: 'medium' };
  const target = { ...organize, engine: 'kirocli', effort: 'default' };
  expect((await request('/api/handoff-prefs/shared01', { organize, target }, 'PUT')).status).toBe(200);
  expect(calls.splice(0)).toEqual(['validate:claude', 'validate:kirocli', 'shared01']);
  expect(await request('/api/defaults', { engine: 'kirocli', model: 'm', effort: 'high', account: 42 })).toEqual({ status: 400, result: { error: 'effort 不合法' } });
  expect(calls).toEqual([]);
  for (const suffix of ['', '&engine=bad&engine=pi']) {
    expect(await request(`/api/engines?refresh=1${suffix}`)).toEqual({ status: 403, result: { error: '仅允许界面会话管理 Pi 模型' } });
  }
});
