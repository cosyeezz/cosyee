import { afterEach, describe, expect, it, vi } from 'vitest';
import { engineApi } from './client';

afterEach(() => vi.unstubAllGlobals());

describe('Engine HTTP', () => {
  const type = '任意 /+';
  const id = 's/2?';
  const machine = 'remote & 1';

  it('使用契约路径，编码不透明标识，保留跨机查询和显式 false', async () => {
    const http = vi.fn().mockImplementation(async () => Response.json([]));
    vi.stubGlobal('fetch', http);
    const signal = new AbortController().signal;
    await engineApi.engines();
    await engineApi.accounts(type, { machine });
    await engineApi.models(type, { machine, accountId: 'a #', fresh: false }, signal);
    await engineApi.quota(type, { fresh: true });
    const scope = { machine, sessionId: id, cwd: '/a b', accountId: undefined };
    await engineApi.tools(type, scope);
    await engineApi.skills(type, scope);
    await engineApi.mcp(type, scope);
    await engineApi.policy(type, { machine });
    await engineApi.session(id);
    await engineApi.context(id, { machine });

    const prefix = '/api/engines/' + encodeURIComponent(type);
    const query = '?machine=remote+%26+1';
    const scoped = query + '&sessionId=s%2F2%3F&cwd=%2Fa+b';
    expect(http.mock.calls.map(([url]) => url)).toEqual([
      '/api/engines?v=2', prefix + '/accounts' + query, prefix + '/models' + query + '&accountId=a+%23&fresh=false',
      prefix + '/quota?fresh=true', prefix + '/tools' + scoped, prefix + '/skills' + scoped, prefix + '/mcp' + scoped,
      prefix + '/policy' + query, '/api/engine/sessions/s%2F2%3F', '/api/engine/sessions/s%2F2%3F/context' + query,
    ]);
    expect(http.mock.calls[2][1]).toMatchObject({ method: 'GET', signal });
  });

  it('保存默认策略、修改会话、调用能力各用独立动词和请求体', async () => {
    const http = vi.fn().mockImplementation(async () => Response.json({}));
    vi.stubGlobal('fetch', http);
    const policy = { tools: { disableCategories: ['edit'] } };
    const patch = { effort: null };
    const invoke = { cap: 'fork', op: 'create', payload: { messageId: 'm' } };
    const q = { machine: 'there' };
    await engineApi.setPolicy('type', policy, q);
    await engineApi.configure(id, patch, q);
    await engineApi.invoke(id, invoke, q);
    expect(http.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)])).toEqual([
      ['/api/engines/type/policy?machine=there', 'PUT', policy],
      ['/api/engine/sessions/s%2F2%3F?machine=there', 'PATCH', patch],
      ['/api/engine/sessions/s%2F2%3F/invoke?machine=there', 'POST', invoke],
    ]);
  });

  it('保留结构化错误和重试时间，非 JSON 网关错误不回显响应内容', async () => {
    const error = { code: 'FUTURE', message: '暂不可用', retryable: true, retryAt: 123 };
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ error }, { status: 429 }))
      .mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 502 })));
    await expect(engineApi.engines()).rejects.toMatchObject({ name: 'EngineHttpError', error, status: 429 });
    await expect(engineApi.session(id)).rejects.toMatchObject({ status: 502, message: '请求失败（HTTP 502）' });
  });

  it('未知额度和上下文保持 null', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(null)));
    expect(await engineApi.quota(type)).toBeNull();
    expect(await engineApi.context(id)).toBeNull();
  });
});
