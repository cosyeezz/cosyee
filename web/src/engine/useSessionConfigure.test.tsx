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

it('只提交有改动的宿主配置字段', () => {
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

it('后续强度成功覆盖前一次失败，切走不打扰其他会话', async () => {
  http.mockResolvedValueOnce(ok({ effort: { ok: false } })).mockResolvedValueOnce(ok({ effort: success }, 2));
  const a = change({ effort: 'high' });
  const b = change({ effort: 'low' });
  current = 'other';
  await Promise.all([a, b]);
  expect(spies.restore).toHaveBeenLastCalledWith('s', { effort: 'low' });
  expect(spies.notify).not.toHaveBeenCalled();
});
