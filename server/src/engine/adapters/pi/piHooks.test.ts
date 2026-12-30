import { expect, it, vi } from 'vitest';
import { ToolBridge } from '../acp/resources.js';
import { PiSession } from './driver.js';
import { Store } from '../../runtime/store.js';
import { bindPiReminder, connectPiReminder, installPiReminder } from '../../shared/piReminder.js';
import { extension } from './extension.js';

// 只替换传输，不监听管道，不启动子进程。
function harness() {
  const bridge = Object.assign(Object.create(ToolBridge.prototype), {
    turn: new AbortController(), turnId: 't', gate: () => true,
  });
  const hooks: Record<string, (...args: any[]) => Promise<any>> = {};
  const compact = vi.fn(async () => ({ summary: 'ok', firstKeptEntryId: 'k', tokensBefore: 5 }));
  const load = new Function('send', extension.slice(extension.indexOf('const COSYEE_KIT_BARE'))
    .replace('export function reorderProviderPayload', 'function reorderProviderPayload')
    .replace('export default function extension', 'return function extension')
    .replace('function request(method, params = {}, signal) {', 'function request(method, params = {}, signal) { return send(method, params);'));
  load(async (method: string, params: object) => (await bridge.handle({ method, params }, new AbortController().signal)).result)(
    { on: (name: string, fn: typeof hooks[string]) => { hooks[name] = fn; }, getAllTools: () => [] }, { compact });
  return { hooks, bridge, compact };
}

it('Pi 只有宿主手动压缩可领取一次授权，成功和异常后都复位', async () => {
  const { hooks, bridge, compact } = harness();
  const before = (reason: string, customInstructions?: string) => hooks.session_before_compact!({ reason, customInstructions, signal: new AbortController().signal,
    preparation: { firstKeptEntryId: 'k', tokensBefore: 5, messagesToSummarize: [{}] } }, {
    model: {}, modelRegistry: { streamSimple() {}, getApiKeyAndHeaders: () => ({ ok: true }) },
    sessionManager: { getSessionId: () => 's' },
  });
  const cancel = { cancel: true };
  expect(await before('manual')).toEqual(cancel);
  const session = Object.assign(Object.create(PiSession.prototype), { bridge, emit: vi.fn(), rpc: {
    async request(_: string, { customInstructions }: { customInstructions: string }) {
      expect(await before('threshold', customInstructions)).toEqual(cancel);
      expect(await before('manual', 'other')).toEqual(cancel);
      expect(await before('manual', customInstructions)).toMatchObject({ compaction: { summary: 'ok' } });
      expect(await before('manual', customInstructions)).toEqual(cancel);
      session.compactResult.resolve({ phase: 'done' });
    },
  } });
  await session.runCompact({ focus: 'focus' });
  expect(bridge.claimPiCompact).toBeUndefined();
  session.rpc.request = async (_: string, { customInstructions }: { customInstructions: string }) => {
    bridge.cancel();
    expect(await before('manual', customInstructions)).toEqual(cancel);
    session.compactResult.resolve({ phase: 'done' });
  };
  await session.runCompact({ focus: 'focus' });
  session.rpc.request = async () => { throw Error('rpc'); };
  await expect(session.runCompact({})).rejects.toThrow('rpc');
  expect(await before('manual')).toEqual(cancel);
  expect(compact).toHaveBeenCalledTimes(1);
});

it('Pi 仅实际结果计数、跨轮去重隔离，错误阈值顺延至下一成功结果', async () => {
  const store = new Store(':memory:');
  try {
    const render = vi.fn(() => 'note');
    installPiReminder(store, render);
    function setup(session: string) {
      const { bridge, hooks } = harness();
      const spec = {};
      bindPiReminder(spec, store, session, () => true);
      connectPiReminder(spec, bridge);
      store.attach(db => db.prepare('INSERT INTO inflight(s,t) VALUES(?,?)').run(session, 't'));
      const call = (id: string) => hooks.tool_call!({ toolName: 'read', toolCallId: id });
      const result = (id: string, isError = false) => hooks.tool_result!({ toolName: 'read', toolCallId: id,
        content: [{ type: 'text', text: 'body' }], isError });
      return { bridge, call, result, async run(n: number, error = false) { await call(String(n)); return result(String(n), error); } };
    }
    const a = setup('a'), b = setup('b');
    a.bridge.gate = () => false;
    expect(await a.call('blocked')).toMatchObject({ block: true });
    await a.result('blocked');
    a.bridge.gate = () => true;
    await a.call('not-executed');
    for (let i = 1; i < 20; i++) expect(await a.run(i)).toBeUndefined();
    await a.run(1);
    await b.run(20);
    expect(render).not.toHaveBeenCalled();
    expect((await a.run(20)).content.map((c: any) => c.text)).toEqual(['body', 'note']);
    await a.call('late');
    a.bridge.turnId = 'next';
    store.attach(db => db.exec("UPDATE inflight SET t='next' WHERE s='a'"));
    await a.result('late');
    for (let i = 1; i < 20; i++) expect(await a.run(i)).toBeUndefined();
    expect(await a.run(20, true)).toBeUndefined();
    expect((await a.run(21)).content[1].text).toBe('note');
    expect(render).toHaveBeenCalledTimes(2);
    for (let i = 22; i < 40; i++) await a.run(i);
    const handle = a.bridge.handle.bind(a.bridge);
    a.bridge.handle = async (m: any, signal: AbortSignal) => {
      const reply = await handle(m, signal);
      if (m.method === 'notesReminder' && m.params.toolCallId === '40') throw Error('timeout');
      return reply;
    };
    expect(await a.run(40)).toBeUndefined();
    expect((await a.run(41)).content[1].text).toBe('note');
    expect(await a.run(42)).toBeUndefined();
  } finally { store.close(); }
});
