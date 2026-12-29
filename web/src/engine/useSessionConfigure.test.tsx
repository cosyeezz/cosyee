// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { settingChanges, useSessionConfigure } from './useSessionConfigure';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base: SessionConfig = { model: 'x', effort: 'medium' };
let root: Root;
let current: string;
let api: ReturnType<typeof useSessionConfigure>;
const http = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const spies = { fallback: vi.fn(), restore: vi.fn(), notify: vi.fn() };
const accepted = vi.fn();
function Probe() {
  api = useSessionConfigure({ isCurrent: (id) => id === current, ...spies });
  return null;
}
beforeEach(() => {
  current = 's';
  for (const spy of [http, accepted, ...Object.values(spies)]) spy.mockReset();
  vi.stubGlobal('fetch', http);
  root = createRoot(document.createElement('div'));
  act(() => root.render(<Probe />));
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

const change = (next: Partial<SessionConfig>, prev = base) => {
  const value = { ...prev, ...next };
  api.configure('s', prev, value, settingChanges(prev, value), accepted);
  return value;
};
const flush = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r)); });
const ok = (fields: object) => Response.json({ revision: 1, fields });
const bodies = () => http.mock.calls.map(([, init]) => JSON.parse(String(init.body)));

it('两个会话的配置完成后都不再延后提交', async () => {
  http.mockResolvedValueOnce(ok({ model: { actual: 'new', effective: 'now' } }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }));
  for (const id of ['s', 'other']) api.configure(id, base, { ...base, model: 'new' }, ['model'], accepted);
  await flush();
  expect(accepted).toHaveBeenCalledOnce();
  expect(spies.restore).toHaveBeenCalledWith('other', base);
  expect(['s', 'other'].map(id => api.defer(id, base, base, vi.fn()))).toEqual([false, false]);
});

it('只有模型与强度的改动走配置接口', () => {
  expect(settingChanges(base, { ...base, engine: 'pi', ultracode: false, model: 'y' })).toEqual(['model']);
  expect(settingChanges(base, { ...base, model: 'y', effort: 'high' })).toEqual(['model', 'effort']);
  expect(settingChanges(base, { ...base, effort: 'high', ultracode: true })).toEqual([]);
  expect(settingChanges(base, { ...base, permissionMode: 'plan' })).toEqual([]);
  expect(settingChanges(base, { ...base, model: '' })).toEqual([]);
  expect(settingChanges(base, { ...base, engine: 'pi' })).toEqual([]);
});

it('成功时只提交一次，恢复默认强度传 null，提示实际值与生效时机', async () => {
  http.mockResolvedValueOnce(ok({
    model: { actual: 'y', effective: 'next-turn' }, effort: { actual: 'low', effective: 'next-turn' },
  }));
  change({ model: 'y', effort: 'default' });
  await flush();
  expect(http).toHaveBeenCalledTimes(1);
  expect(http.mock.calls[0]).toEqual(['/api/engine/sessions/s', expect.objectContaining({ method: 'PATCH' })]);
  expect(bodies()).toEqual([{ model: 'y', effort: null }]);
  expect(spies.fallback).not.toHaveBeenCalled();
  expect(spies.restore).not.toHaveBeenCalled();
  expect(accepted).toHaveBeenCalledTimes(1);
  expect(spies.notify).toHaveBeenCalledWith('模型：实际采用 y · 下一轮生效；思考强度：实际采用 low · 下一轮生效', false);
});

it('没有配置接口时改走原通道，不提示失败', async () => {
  http.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const next = change({ model: 'y' });
  await flush();
  expect(spies.fallback.mock.calls).toEqual([['s', next]]);
  expect(accepted).toHaveBeenCalledTimes(1);
  expect(spies.notify).not.toHaveBeenCalled();
});

it.each([
  ['字段被拒绝', () => Promise.resolve(ok({ model: { error: { message: '模型已下线' } } })), '模型未更改，模型已下线'],
  ['服务出错', () => Promise.resolve(new Response(null, { status: 503 })), '设置未更改，请求失败（HTTP 503）'],
  ['断网', () => Promise.reject(new Error('网络断开')), '设置未更改，网络断开'],
])('%s时退回原值且不记为默认', async (_name, answer, message) => {
  http.mockImplementationOnce(answer);
  change({ model: 'y' });
  await flush();
  expect(spies.restore.mock.calls).toEqual([['s', { model: 'x', effort: 'medium' }]]);
  expect(spies.fallback).not.toHaveBeenCalled();
  expect(accepted).not.toHaveBeenCalled();
  expect(spies.notify.mock.calls).toEqual([[message, true]]);
});

it('连续改动逐个提交，前一个失败时只退回失败的部分，原通道的下发排在最后', async () => {
  let answer!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  http.mockResolvedValueOnce(ok({ effort: { actual: 'high', effective: 'now' } }));
  const run = vi.fn();
  expect(api.defer('s', base, base, run)).toBe(false);
  const first = change({ model: 'y' });
  change({ effort: 'high' }, first);
  expect(api.defer('s', base, base, run)).toBe(true);
  await flush();
  expect(http).toHaveBeenCalledTimes(1);
  await act(async () => answer(new Response(null, { status: 500 })));
  await flush();
  expect(bodies()).toEqual([{ model: 'y', effort: 'medium' }, { effort: 'high' }]);
  expect(spies.restore.mock.calls).toEqual([['s', { model: 'x', effort: 'high' }]]);
  expect(run.mock.calls).toEqual([[{ model: 'x', effort: 'high' }]]);
});

it.each([
  ['后一个成功', true, { model: 'z', effort: 'medium' }],
  ['后一个也失败', false, { model: 'x', effort: 'medium' }],
])('夹在两次改模型之间的其他配置只带已确认的模型，%s', async (_name, success, final) => {
  let answer!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  http.mockResolvedValueOnce(success
    ? ok({ model: { actual: 'z', effective: 'next-turn' } }) : new Response(null, { status: 500 }));
  const first = change({ model: 'y' });
  const second = { ...first, permissionMode: 'plan' } as SessionConfig;
  const sent = vi.fn(() => http.mock.calls.length);
  expect(api.defer('s', first, second, sent)).toBe(true);
  change({ model: 'z' }, second);
  await flush();
  expect(sent).not.toHaveBeenCalled();
  await act(async () => answer(new Response(null, { status: 500 })));
  await flush();
  expect(sent.mock.calls).toEqual([[{ model: 'x', effort: 'medium' }]]);
  // 下发时后一个改动还没有提交
  expect(sent.mock.results[0].value).toBe(1);
  expect(http).toHaveBeenCalledTimes(2);
  expect(spies.restore.mock.calls).toEqual([['s', final]]);
});

it('排队的配置自己也改了强度时保留这次改动，不被前面的失败退回', async () => {
  http.mockResolvedValueOnce(new Response(null, { status: 500 }));
  const first = change({ model: 'y' });
  const run = vi.fn();
  api.defer('s', first, { ...first, effort: 'high', ultracode: true }, run);
  await flush();
  expect(run.mock.calls).toEqual([[{ model: 'x', effort: 'high' }]]);
  expect(spies.restore.mock.calls).toEqual([['s', { model: 'x', effort: 'high' }]]);
});

it.each(['配置接口', '原通道'])('推送后旧提交失败不再回滚：%s', async path => {
  let answer!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
  const first = change({ model: 'old' });
  if (path === '原通道') {
    expect(api.defer('s', first, { ...first, ultracode: true }, () => { throw new Error('连接已断开'); })).toBe(true);
  }
  await flush();
  api.receive('s', { model: 'server', effort: 'high' });
  answer(path === '原通道' ? ok({ model: { actual: 'old', effective: 'now' } }) : new Response(null, { status: 500 }));
  await flush();
  expect(spies.notify).toHaveBeenCalledWith(expect.any(String), true);
  expect(spies.restore).not.toHaveBeenCalled();
});

it('前项失败后推送接管，末项成功不再回滚', async () => {
  let answer!: (response: Response) => void;
  http.mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
  const first = change({ model: 'old' });
  change({ model: 'next' }, first);
  await flush();
  expect(spies.notify).toHaveBeenCalledWith(expect.any(String), true);
  expect(http).toHaveBeenCalledTimes(2);
  api.receive('s', { model: 'server', effort: 'high' });
  answer(ok({ model: { actual: 'next', effective: 'now' } }));
  await flush();
  expect(accepted).toHaveBeenCalledOnce();
  expect(spies.restore).not.toHaveBeenCalled();
});

it('推送后再改强度，旧请求成功也不能改变新请求失败时的回滚基线', async () => {
  http.mockResolvedValueOnce(ok({ model: { actual: 'y', effective: 'now' } }));
  http.mockResolvedValueOnce(new Response(null, { status: 500 }));
  change({ model: 'y' });
  const server = { ...base, model: 'server' };
  api.receive('s', server);
  change({ effort: 'high' }, server);
  await flush();
  expect(spies.restore.mock.calls).toEqual([['s', server]]);
});

it('后面还排着其他配置时，成功提示仍会显示', async () => {
  http.mockResolvedValueOnce(ok({ model: { actual: 'y', effective: 'next-turn' } }));
  const first = change({ model: 'y' });
  api.defer('s', first, first, vi.fn());
  await flush();
  expect(spies.notify.mock.calls).toEqual([['模型：实际采用 y · 下一轮生效', false]]);
  expect(spies.restore).not.toHaveBeenCalled();
});

it('切走会话后迟到的结果只更新该会话的记录，不打扰当前界面', async () => {
  let answer!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  change({ model: 'y' });
  await flush();
  current = 'other';
  await act(async () => answer(new Response(null, { status: 500 })));
  await flush();
  expect(spies.restore).toHaveBeenCalledWith('s', { model: 'x', effort: 'medium' });
  expect(spies.notify).not.toHaveBeenCalled();
});

it('后一个改动改走原通道时，前一个的成功提示仍会显示', async () => {
  http.mockResolvedValueOnce(ok({ model: { actual: 'y', effective: 'next-turn' } }));
  http.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const first = change({ model: 'y' });
  change({ effort: 'high' }, first);
  await flush();
  expect(spies.fallback).toHaveBeenCalledTimes(1);
  expect(spies.notify.mock.calls).toEqual([['模型：实际采用 y · 下一轮生效', false]]);
});

it('原通道下发出错时提示并退回，之后的改动仍能提交', async () => {
  http.mockResolvedValueOnce(new Response(null, { status: 404 }));
  spies.fallback.mockImplementationOnce(() => { throw new Error('连接已断开'); });
  const first = change({ model: 'y' });
  api.defer('s', first, { ...first, effort: 'high', ultracode: true }, () => { throw new Error('连接已断开'); });
  await flush();
  expect(spies.notify.mock.calls).toEqual([['设置未更改，连接已断开', true], ['设置未更改，连接已断开', true]]);
  expect(spies.restore.mock.calls).toEqual([['s', { model: 'x', effort: 'medium' }]]);
  expect(accepted).not.toHaveBeenCalled();
  http.mockResolvedValueOnce(ok({ model: { actual: 'z', effective: 'now' } }));
  change({ model: 'z' });
  await flush();
  expect(http).toHaveBeenCalledTimes(2);
  expect(accepted).toHaveBeenCalledTimes(1);
});
