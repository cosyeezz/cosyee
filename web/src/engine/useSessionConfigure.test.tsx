// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { executionGate, waitForConfiguration } from '../core/api';
import { settingChanges, useSessionConfigure } from './useSessionConfigure';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const base: SessionConfig = { model: 'x', effort: 'medium' };
let root: Root;
let current: string;
let api: ReturnType<typeof useSessionConfigure>;
const http = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const spies = { restore: vi.fn(), notify: vi.fn(), publish: vi.fn() };
const accepted = vi.fn();
function Probe() {
  api = useSessionConfigure({ isCurrent: id => id === current, ...spies });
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
  return api.configure('s', prev, value, settingChanges(prev, value), accepted);
};
const ok = (fields: object, revision = 1) => Response.json({ revision, fields });
const success = { ok: true, effective: 'next-turn' };
const bodies = () => http.mock.calls.map(([, init]) => JSON.parse(String(init.body)));

it.each(['ok', 'failed', 'switched'])('用户执行共用关口等待配置，失败或切走退回原文：%s', async mode => {
  let resolve!: (r: Response) => void;
  http.mockReturnValueOnce(new Promise(r => { resolve = r; }));
  const saving = change({ model: 'new' });
  const sent: string[] = [], returned: string[] = [];
  const sending = executionGate('s', () => current, () => returned.push('原文'))!.then(ok => {
    if (ok) sent.push('发送', '立即执行');
  });
  expect(sent).toEqual([]);
  if (mode === 'switched') current = 'other';
  resolve(ok({ model: mode === 'failed' ? { ok: false } : success }));
  await Promise.all([saving, sending]);
  expect(sent).toEqual(mode === 'ok' ? ['发送', '立即执行'] : []);
  expect(returned).toEqual(mode === 'ok' ? [] : ['原文']);
});

it('两个会话的配置完成后都不再延后提交', async () => {
  http.mockResolvedValueOnce(ok({ model: { ...success, actual: 'new', effective: 'now' } }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }));
  const ids = ['s', 'other'];
  const requests = ids.map(id => api.configure(id, base, { ...base, model: 'new' }, ['model'], accepted));
  const waits = ids.map(waitForConfiguration);
  await Promise.all(requests);
  expect(await Promise.all(waits)).toEqual([true, false]);
  expect(accepted).toHaveBeenCalledOnce();
  expect(spies.restore).toHaveBeenCalledWith('other', { model: 'x' });
  expect(spies.publish).toHaveBeenCalledWith('other', base);
  expect(ids.map(waitForConfiguration)).toEqual([undefined, undefined]);
});

it('只提交有改动的宿主配置字段', () => {
  expect(settingChanges(base, { ...base, model: 'y', effort: 'high' })).toEqual(['model', 'effort']);
  expect(settingChanges(base, { ...base, effort: 'high', ultracode: true })).toEqual(['effort', 'ultracode']);
  expect(settingChanges(base, { ...base, permissionMode: 'plan' })).toEqual(['permissionMode']);
  expect(settingChanges(base, { ...base, model: '' })).toEqual([]);
  expect(settingChanges(base, { ...base, engine: 'pi' })).toEqual([]);
  expect(settingChanges(base, { ...base, engine: 'pi', ultracode: false, model: 'y' })).toEqual(['model']);
  expect(settingChanges(base, { ...base, effort: 'high', ultracode: true, permissionMode: 'plan' })).toEqual(['effort', 'permissionMode', 'ultracode']);
});

it('默认档发 null，记实际值与生效时机', async () => {
  http.mockResolvedValueOnce(ok({ effort: { ...success, actual: 'low' } }));
  await change({ effort: 'default' });
  expect(bodies()).toEqual([{ effort: null }]);
  expect(http.mock.calls[0][0]).toBe('/api/sessions/s/config');
  expect(http.mock.calls[0][1].method).toBe('PATCH');
  expect(accepted).toHaveBeenCalledWith({ ...base, effort: 'low' });
  expect(spies.restore).not.toHaveBeenCalled();
  expect(spies.notify).toHaveBeenCalledWith(expect.stringContaining('实际采用 low · 下一轮生效'), false);
});

it('新推送先到时丢弃旧回执，同窗口仍有选择未确认时不覆盖乐观值', async () => {
  http.mockResolvedValueOnce(ok({ model: success }, 2)).mockResolvedValueOnce(ok({ effort: success }, 4));
  const a = change({ model: 'opus' });
  const b = change({ effort: 'high' });
  api.push('s', { ...base, model: 'haiku' }, 3);
  await a;
  expect(accepted).not.toHaveBeenCalled();
  expect(spies.publish).not.toHaveBeenCalled();
  await b;
  api.push('s', { ...base, model: 'opus' }, 2);
  expect(spies.publish).toHaveBeenCalledTimes(1);
  expect(spies.publish).toHaveBeenCalledWith('s', { ...base, model: 'haiku', effort: 'high' });
  expect(spies.restore).not.toHaveBeenCalled();
});

it('模型和默认强度一次提交，提示实际采用值和生效时机', async () => {
  http.mockResolvedValueOnce(ok({ model: { ...success, actual: 'z' }, effort: { ...success, actual: 'low' } }));
  await change({ model: 'y', effort: 'default' });
  expect(http).toHaveBeenCalledTimes(1);
  expect(http.mock.calls[0]).toEqual(['/api/sessions/s/config', expect.objectContaining({ method: 'PATCH' })]);
  expect(bodies()).toEqual([{ model: 'y', effort: null }]);
  expect(spies.restore).not.toHaveBeenCalled();
  expect(accepted.mock.calls).toEqual([[{ model: 'z', effort: 'low' }]]);
  expect(spies.notify.mock.calls).toEqual([['模型：实际采用 z · 下一轮生效；思考强度：实际采用 low · 下一轮生效', false]]);
});

it.each([
  ['字段被拒绝', () => Promise.resolve(ok({ model: { ok: false, error: { message: '模型已下线' } } })), '模型未更改，模型已下线'],
  ['服务出错', () => Promise.resolve(new Response(null, { status: 503 })), '设置未更改，HTTP 503'],
  ['断网', () => Promise.reject(new Error('网络断开')), '设置未更改，网络断开'],
])('%s时退回原值且不记为默认', async (_name, answer, message) => {
  http.mockImplementationOnce(answer);
  await change({ model: 'y' });
  expect(spies.restore.mock.calls).toEqual([['s', { model: 'x' }]]);
  expect(spies.publish.mock.calls).toEqual([['s', base]]);
  expect(accepted).not.toHaveBeenCalled();
  expect(spies.notify.mock.calls).toEqual([[message, true]]);
});

it('连续改动逐个提交，前一个失败时只退回失败的部分', async () => {
  let answer!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  http.mockResolvedValueOnce(ok({ effort: { ...success, actual: 'high', effective: 'now' } }));
  expect(waitForConfiguration('s')).toBeUndefined();
  const first = change({ model: 'y' });
  const second = change({ effort: 'high' }, { ...base, model: 'y' });
  const waiting = waitForConfiguration('s');
  await Promise.resolve();
  expect(http).toHaveBeenCalledTimes(1);
  answer(new Response(null, { status: 500 }));
  await Promise.all([first, second]);
  expect(await waiting).toBe(false);
  expect(bodies()).toEqual([{ model: 'y' }, { effort: 'high' }]);
  expect(spies.restore.mock.calls).toEqual([['s', { model: 'x', effort: 'high' }]]);
  expect(accepted.mock.calls).toEqual([[{ model: 'x', effort: 'high' }]]);
});

it.each([
  ['后一个成功', true, { model: 'z', effort: 'medium' }],
  ['后一个也失败', false, { model: 'x', effort: 'medium' }],
] as const)('夹在两次改模型之间的权限只按已确认的模型记忆，%s', async (_name, lastOk, final) => {
  let answer!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }))
    .mockResolvedValueOnce(ok({ permissionMode: success }, 2))
    .mockResolvedValueOnce(lastOk ? ok({ model: success }, 3) : new Response(null, { status: 500 }));
  const sent = vi.fn((actual: SessionConfig) => [actual, http.mock.calls.length]);
  const first = change({ model: 'y' });
  const prev = { ...base, model: 'y' };
  const next: SessionConfig = { ...prev, permissionMode: 'plan' };
  const second = api.configure('s', prev, next, ['permissionMode'], sent);
  const third = change({ model: 'z' }, next);
  await Promise.resolve();
  expect(sent).not.toHaveBeenCalled();
  expect(http).toHaveBeenCalledTimes(1);
  answer(new Response(null, { status: 500 }));
  await Promise.all([first, second, third]);
  expect(sent.mock.calls).toEqual([[{ ...base, permissionMode: 'plan' }]]);
  expect(sent.mock.results[0].value).toEqual([{ ...base, permissionMode: 'plan' }, 2]);
  expect(bodies()).toEqual([{ model: 'y' }, { permissionMode: 'plan' }, { model: 'z' }]);
  expect(spies.restore.mock.calls).toEqual([['s', { model: final.model, permissionMode: 'plan' }]]);
  expect(spies.publish.mock.calls).toEqual([['s', { ...final, permissionMode: 'plan' }]]);
});

it('排队的配置自己也改了强度时保留这次改动，不被前面的失败退回', async () => {
  http.mockResolvedValueOnce(new Response(null, { status: 500 }));
  const first = change({ model: 'y' });
  http.mockResolvedValueOnce(ok({ effort: success, ultracode: success }));
  const second = change({ effort: 'high', ultracode: true }, { ...base, model: 'y' });
  await Promise.all([first, second]);
  expect(bodies()).toEqual([{ model: 'y' }, { effort: 'high', ultracode: true }]);
  expect(accepted.mock.calls).toEqual([[{ model: 'x', effort: 'high', ultracode: true }]]);
  expect(spies.restore.mock.calls).toEqual([['s', { model: 'x', effort: 'high', ultracode: true }]]);
});

it.each(['模型', '超强模式'])('推送后旧提交失败不再回滚：%s', async path => {
  let answer!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
  const first = change({ model: 'old' });
  http.mockRejectedValueOnce(new Error('连接已断开'));
  const second = path === '超强模式' ? change({ ultracode: true }) : undefined;
  await Promise.resolve();
  const server = { ...base, model: 'server', effort: 'high' } as const;
  api.push('s', server, 2);
  answer(second ? ok({ model: success }) : new Response(null, { status: 500 }));
  await Promise.all([first, second]);
  expect(spies.publish.mock.calls).toEqual([['s', server]]);
  expect(spies.notify).toHaveBeenCalledWith(expect.any(String), true);
  expect(spies.restore).not.toHaveBeenCalled();
});

it('前项失败后推送接管，末项成功不再回滚', async () => {
  let answer!: (response: Response) => void;
  http.mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
  const first = change({ model: 'old' });
  const second = change({ model: 'next' }, { ...base, model: 'old' });
  await first;
  expect(spies.notify).toHaveBeenCalledWith(expect.any(String), true);
  await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(2));
  api.push('s', { model: 'server', effort: 'high' }, 2);
  answer(ok({ model: { ...success, actual: 'next', effective: 'now' } }, 3));
  await second;
  expect(accepted).toHaveBeenCalledOnce();
  expect(spies.restore).not.toHaveBeenCalled();
});

it('推送后再改强度，旧请求成功也不能改变新请求失败时的回滚基线', async () => {
  http.mockResolvedValueOnce(ok({ model: { ...success, actual: 'y', effective: 'now' } }));
  http.mockResolvedValueOnce(new Response(null, { status: 500 }));
  const first = change({ model: 'y' });
  const server = { ...base, model: 'server' };
  api.push('s', server, 2);
  await Promise.all([first, change({ effort: 'high' }, server)]);
  expect(spies.restore.mock.calls).toEqual([['s', server]]);
});

it('连续修改模型和强度，成功提示保留前项实际值与生效时机', async () => {
  http.mockResolvedValueOnce(ok({ model: { ...success, actual: 'y' } }))
    .mockResolvedValueOnce(ok({ effort: { ...success, actual: 'low', effective: 'now' } }, 2));
  await Promise.all([change({ model: 'requested' }), change({ effort: 'high' }, { ...base, model: 'requested' })]);
  expect(bodies()).toEqual([{ model: 'requested' }, { effort: 'high' }]);
  expect(spies.notify.mock.calls).toEqual([['模型：实际采用 y · 下一轮生效；思考强度：实际采用 low · 已生效', false]]);
  expect(spies.restore).not.toHaveBeenCalled();
});

it('后面还有未改动的配置时，成功提示仍会显示', async () => {
  http.mockResolvedValueOnce(ok({ model: { ...success, actual: 'y' } }));
  await Promise.all([change({ model: 'requested' }), change({})]);
  expect(spies.notify.mock.calls).toEqual([['模型：实际采用 y · 下一轮生效', false]]);
  expect(spies.restore).not.toHaveBeenCalled();
});

it('404 不转发，失败后仍能提交', async () => {
  const socket = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(() => {});
  http.mockResolvedValueOnce(Response.json({ error: '不存在' }, { status: 404 }));
  await change({ model: 'y' });
  expect(socket).not.toHaveBeenCalled();
  socket.mockRestore();
  expect(http).toHaveBeenCalledOnce();
  expect(accepted).not.toHaveBeenCalled();
  expect(spies.restore).toHaveBeenCalledWith('s', { model: 'x' });
  http.mockResolvedValueOnce(ok({ permissionMode: success }));
  await change({ permissionMode: 'plan' });
  expect(accepted).toHaveBeenCalledOnce();
});

it('逐个提交，部分成功保留实际值，发送等待所有提交且任一失败就不发', async () => {
  let release!: (r: Response) => void;
  http.mockReturnValueOnce(new Promise(resolve => { release = resolve; })).mockResolvedValueOnce(ok({ ultracode: success }, 2));
  const first = change({ model: 'y', effort: 'high' });
  const second = change({ ultracode: true });
  const send = vi.fn();
  const waiting = waitForConfiguration('s')!.then(ok => ok && send());
  expect(waitForConfiguration('other')).toBeUndefined();
  await vi.waitFor(() => expect(http).toHaveBeenCalledOnce());
  expect(send).not.toHaveBeenCalled();
  release(ok({ model: { ...success, actual: 'z' }, effort: { ok: false, error: { message: '档位错误' } } }));
  await Promise.all([first, second, waiting]);
  expect(bodies()).toEqual([{ model: 'y', effort: 'high' }, { ultracode: true }]);
  expect(spies.restore).toHaveBeenLastCalledWith('s', { model: 'z', effort: 'medium', ultracode: true });
  expect(send).not.toHaveBeenCalled();
  expect(waitForConfiguration('s')).toBeUndefined();
});

it('切走会话后迟到的失败只更新该会话的记录', async () => {
  let answer!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
  const pending = change({ model: 'y' });
  await Promise.resolve();
  current = 'other';
  answer(new Response(null, { status: 500 }));
  await pending;
  expect(spies.restore.mock.calls).toEqual([['s', { model: 'x' }]]);
  expect(spies.publish.mock.calls).toEqual([['s', base]]);
  expect(spies.notify).not.toHaveBeenCalled();
});

it('后项 404 不走旧通道，前项成功的实际值仍保留', async () => {
  http.mockResolvedValueOnce(ok({ model: { ...success, actual: 'y' } }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  await Promise.all([change({ model: 'requested' }), change({ effort: 'high' })]);
  expect(bodies()).toEqual([{ model: 'requested' }, { effort: 'high' }]);
  expect(accepted.mock.calls).toEqual([[{ ...base, model: 'y' }]]);
  expect(spies.publish.mock.calls).toEqual([['s', { ...base, model: 'y' }]]);
  expect(spies.notify.mock.calls).toEqual([['设置未更改，HTTP 404', true]]);
});

it('连续请求断开时逐项提示并退回，之后的改动仍能提交', async () => {
  http.mockRejectedValueOnce(new Error('连接已断开')).mockRejectedValueOnce(new Error('连接已断开'));
  await Promise.all([change({ model: 'y' }), change({ effort: 'high', ultracode: true })]);
  expect(spies.notify.mock.calls).toEqual([['设置未更改，连接已断开', true], ['设置未更改，连接已断开', true]]);
  expect(spies.restore.mock.calls).toEqual([['s', { ...base, ultracode: undefined }]]);
  expect(spies.publish.mock.calls).toEqual([['s', base]]);
  expect(accepted).not.toHaveBeenCalled();
  http.mockResolvedValueOnce(ok({ model: { ...success, actual: 'z' } }));
  await change({ model: 'z' });
  expect(http).toHaveBeenCalledTimes(3);
  expect(accepted).toHaveBeenCalledTimes(1);
});

it.each(['保留', '替换', '同版本冲突'])('连续成功间收到推送，按字段核对提示：%s', async mode => {
  http.mockResolvedValueOnce(ok({ model: { ...success, actual: 'y' } }))
    .mockResolvedValueOnce(ok({ effort: { ...success, actual: 'high', effective: 'now' } }, mode === '同版本冲突' ? 2 : 3));
  const first = change({ model: 'requested' });
  const second = change({ effort: 'high' });
  await first;
  const model = mode === '替换' ? 'server' : 'y';
  api.push('s', { ...base, model, ultracode: true }, 2);
  await second;
  const expected = [mode !== '替换' && '模型：实际采用 y · 下一轮生效', mode !== '同版本冲突' && '思考强度：已生效'];
  expect(spies.notify.mock.calls).toEqual([[expected.filter(Boolean).join('；'), false]]);
  expect(spies.publish).toHaveBeenCalledWith('s', { model, ultracode: true, effort: mode === '同版本冲突' ? 'medium' : 'high' });
});

it('后续强度成功覆盖前一次失败，切走不打扰其他会话', async () => {
  http.mockResolvedValueOnce(ok({ effort: { ok: false } })).mockResolvedValueOnce(ok({ effort: success }, 2));
  const a = change({ effort: 'high' });
  const b = change({ effort: 'low' });
  current = 'other';
  await Promise.all([a, b]);
  expect(spies.restore).toHaveBeenLastCalledWith('s', { effort: 'low' });
  expect(spies.notify).not.toHaveBeenCalled();
});
