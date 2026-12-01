// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, isTransientDisconnectError } from './api';

afterEach(() => vi.unstubAllGlobals());

describe('isTransientDisconnectError', () => {
  it('WS 断开或重连中时，任何读取错误都视为瞬时断线错误', () => {
    expect(isTransientDisconnectError(new Error('任意错误'), false)).toBe(true);
    expect(isTransientDisconnectError(new ApiError('Internal Server Error', 500, {}), false)).toBe(true);
    expect(isTransientDisconnectError(new ApiError('Not Found', 404, {}), false)).toBe(true);
    expect(isTransientDisconnectError(null, false)).toBe(true);
  });

  it('HTTP 502 / 503 / 504（ApiError 或带 status 的对象或消息文本）返回 true', () => {
    expect(isTransientDisconnectError(new ApiError('HTTP 502', 502, {}), true)).toBe(true);
    expect(isTransientDisconnectError(new ApiError('Bad Gateway', 502, {}), true)).toBe(true);
    expect(isTransientDisconnectError(new ApiError('Service Unavailable', 503, {}), true)).toBe(true);
    expect(isTransientDisconnectError(new ApiError('Gateway Timeout', 504, {}), true)).toBe(true);
    expect(isTransientDisconnectError({ status: 503 }, true)).toBe(true);
    expect(isTransientDisconnectError(new Error('HTTP 502'), true)).toBe(true);
    expect(isTransientDisconnectError(new Error('HTTP 503'), true)).toBe(true);
    expect(isTransientDisconnectError(new Error('HTTP 504'), true)).toBe(true);
    expect(isTransientDisconnectError('HTTP 502', true)).toBe(true);
  });

  it('fetch 网络错误（TypeError 或 Failed to fetch / NetworkError / Load failed）返回 true', () => {
    expect(isTransientDisconnectError(new TypeError('Failed to fetch'), true)).toBe(true);
    expect(isTransientDisconnectError(new TypeError('Load failed'), true)).toBe(true);
    expect(isTransientDisconnectError(new TypeError('NetworkError when attempting to fetch resource.'), true)).toBe(true);
    expect(isTransientDisconnectError(new TypeError('fetch failed'), true)).toBe(true);
    expect(isTransientDisconnectError(new Error('Failed to fetch'), true)).toBe(true);
    expect(isTransientDisconnectError('Failed to fetch', true)).toBe(true);
  });

  it('非网关类 HTTP 错误（4xx / 500）与普通业务错误在 WS 正常时返回 false', () => {
    expect(isTransientDisconnectError(new ApiError('HTTP 500', 500, {}), true)).toBe(false);
    expect(isTransientDisconnectError(new ApiError('HTTP 404', 404, {}), true)).toBe(false);
    expect(isTransientDisconnectError(new ApiError('HTTP 403', 403, {}), true)).toBe(false);
    expect(isTransientDisconnectError(new ApiError('HTTP 502 in body', 400, {}), true)).toBe(false);
    expect(isTransientDisconnectError({ status: 500 }, true)).toBe(false);
    expect(isTransientDisconnectError(new Error('HTTP 500'), true)).toBe(false);
    expect(isTransientDisconnectError(new Error('目录不存在'), true)).toBe(false);
    expect(isTransientDisconnectError(null, true)).toBe(false);
    expect(isTransientDisconnectError(undefined, true)).toBe(false);
  });
});

describe('api.req 暴露 HTTP 状态码', () => {
  it('非 2xx 响应抛出带 status 的 ApiError，502 可被 isTransientDisconnectError 识别', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => { throw new SyntaxError('Unexpected token <'); },
    }));
    const err = await api.pins().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(502);
    expect((err as ApiError).message).toBe('HTTP 502');
    expect(isTransientDisconnectError(err, true)).toBe(true);
  });

  it('500 响应在 WS 正常时不静默，WS 断开时静默', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: '内部错误' }),
    }));
    const err = await api.deleted().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(500);
    expect((err as ApiError).message).toBe('内部错误');
    expect(isTransientDisconnectError(err, true)).toBe(false);
    expect(isTransientDisconnectError(err, false)).toBe(true);
  });

  it('fetch 抛出 TypeError("Failed to fetch") 时被识别为瞬时断线错误', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const err = await api.sessions('F:\\proj').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(isTransientDisconnectError(err, true)).toBe(true);
  });

  it('200 返回 null 时原样返回 null', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => null,
    }));
    expect(await api.account()).toBeNull();
  });
});
