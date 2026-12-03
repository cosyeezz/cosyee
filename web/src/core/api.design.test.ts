// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';

afterEach(() => vi.unstubAllGlobals());

describe('api 设计规范', () => {
  it('designOverview：GET /api/design，session 与可选 cwd 进查询串', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ root: 'F:/proj', exists: true, activeId: 'stone', spec: {}, designs: [] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    await api.designOverview('s1', 'F:\\proj');
    const url = new URL(String(fetchMock.mock.calls[0]![0]), 'http://x');
    expect(url.pathname).toBe('/api/design');
    expect(url.searchParams.get('session')).toBe('s1');
    expect(url.searchParams.get('cwd')).toBe('F:\\proj');
    expect(fetchMock.mock.calls[0]![1].method).toBe('GET');
  });

  it('designPut / designDelete / designApply / designCheck / designInit：URL、method 与 body', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) });
    vi.stubGlobal('fetch', fetchMock);

    await api.designPut('s1', 'ocean', { id: 'ocean', name: '深海' }, 'F:\\proj');
    await api.designDelete('s1', 'ocean', 'F:\\proj');
    await api.designApply('s1', 'ocean', 'F:\\proj');
    await api.designCheck('s1', 'F:\\proj');
    await api.designInit('s1');

    const [u1, o1] = fetchMock.mock.calls[0]!;
    expect(u1).toBe('/api/design/ocean');
    expect(o1.method).toBe('PUT');
    expect(JSON.parse(o1.body)).toEqual({ session: 's1', cwd: 'F:\\proj', design: { id: 'ocean', name: '深海' } });

    const [u2, o2] = fetchMock.mock.calls[1]!;
    const delUrl = new URL(String(u2), 'http://x');
    expect(delUrl.pathname).toBe('/api/design/ocean');
    expect(delUrl.searchParams.get('session')).toBe('s1');
    expect(delUrl.searchParams.get('cwd')).toBe('F:\\proj');
    expect(o2.method).toBe('DELETE');

    const [u3, o3] = fetchMock.mock.calls[2]!;
    expect(u3).toBe('/api/design/apply');
    expect(o3.method).toBe('POST');
    expect(JSON.parse(o3.body)).toEqual({ session: 's1', cwd: 'F:\\proj', id: 'ocean' });

    const [u4, o4] = fetchMock.mock.calls[3]!;
    expect(u4).toBe('/api/design/check');
    expect(o4.method).toBe('POST');
    expect(JSON.parse(o4.body)).toEqual({ session: 's1', cwd: 'F:\\proj' });

    const [u5, o5] = fetchMock.mock.calls[4]!;
    expect(u5).toBe('/api/design/init');
    expect(o5.method).toBe('POST');
    expect(JSON.parse(o5.body)).toEqual({ session: 's1' });
  });

  it('designBoards / designBoardGet / designBoardPut / designBoardDelete / designCodegen', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) });
    vi.stubGlobal('fetch', fetchMock);
    const data = { content: [], root: { props: {} } };

    await api.designBoards('s1', 'F:\\proj');
    await api.designBoardGet('s1', 'home', 'F:\\proj');
    await api.designBoardPut('s1', 'home', { name: '首页', data }, 'F:\\proj');
    await api.designBoardDelete('s1', 'home', 'F:\\proj');
    await api.designCodegen('s1', { id: 'home', name: 'HomeView' }, 'F:\\proj');

    const [u1, o1] = fetchMock.mock.calls[0]!;
    const listUrl = new URL(String(u1), 'http://x');
    expect(listUrl.pathname).toBe('/api/design/boards');
    expect(listUrl.searchParams.get('session')).toBe('s1');
    expect(listUrl.searchParams.get('cwd')).toBe('F:\\proj');
    expect(o1.method).toBe('GET');

    const [u2, o2] = fetchMock.mock.calls[1]!;
    const getUrl = new URL(String(u2), 'http://x');
    expect(getUrl.pathname).toBe('/api/design/boards/home');
    expect(getUrl.searchParams.get('session')).toBe('s1');
    expect(getUrl.searchParams.get('cwd')).toBe('F:\\proj');
    expect(o2.method).toBe('GET');

    const [u3, o3] = fetchMock.mock.calls[2]!;
    expect(u3).toBe('/api/design/boards/home');
    expect(o3.method).toBe('PUT');
    expect(JSON.parse(o3.body)).toEqual({ session: 's1', cwd: 'F:\\proj', name: '首页', data });

    const [u4, o4] = fetchMock.mock.calls[3]!;
    const delUrl = new URL(String(u4), 'http://x');
    expect(delUrl.pathname).toBe('/api/design/boards/home');
    expect(delUrl.searchParams.get('session')).toBe('s1');
    expect(delUrl.searchParams.get('cwd')).toBe('F:\\proj');
    expect(o4.method).toBe('DELETE');

    const [u5, o5] = fetchMock.mock.calls[4]!;
    expect(u5).toBe('/api/design/codegen');
    expect(o5.method).toBe('POST');
    expect(JSON.parse(o5.body)).toEqual({ session: 's1', cwd: 'F:\\proj', id: 'home', name: 'HomeView' });
  });
});
