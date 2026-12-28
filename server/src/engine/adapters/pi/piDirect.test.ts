import { bindLocalDelegates } from '../../host/bindLocalDelegates.js';
import { it, expect } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPiAdapter } from './index.js';
import { createLocalDualRuntime, type LocalDualOptions } from '../../host/assemble.js';
import { createAppTools } from '../../host/appTools.js';

it('uses the Pi driver and the public V2 session on a direct local placement', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-pi-test-'));
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-pi-account-'));
  const cli = { command: process.execPath, args: [fileURLToPath(new URL('../../testing/fake-pi.mjs', import.meta.url))] };
  const piAdapter = createPiAdapter({ machine: 'local', locate: async () => cli,
    accounts: async () => [{ id: 'worker', home: dir, label: 'temporary', state: 'ready' }],
    install: async () => { throw Error('no VM'); } });
  const runtime = createLocalDualRuntime({ createAppTools, piAdapter, accounts: {}, codexAccounts: { list: () => ({ list: [] }) },
    database: join(dir, 'test.db'), piLaunch: (id: string) => id === 'worker' ? { ...cli, dir } : undefined
  } as unknown as LocalDualOptions);
  const context = { engine: 'pi', accountId: 'worker', onNativeId() {},
    init: { sessionId: 'pi-direct', account: { id: 'worker', dir }, cwd, isNew: true,
      config: { model: 'test/one', permissionMode: 'default' } } } as unknown as Parameters<typeof runtime.open>[0];
  try {
    const session = await runtime.open(context);
    await session.warm();
    const message = { messageId: 'pi-first', content: [{ type: 'text' as const, text: 'ping' }] };
    const frames = session.events(undefined, { signal: AbortSignal.timeout(10000) });
    const terminal = (async () => {
      for await (const frame of frames) if (frame.kind === 'turn.end') return frame.data;
      throw Error('missing end');
    })();
    void terminal.catch(() => {});
    await session.send(message);
    expect(await terminal).toMatchObject({ outcome: 'ok' });
    expect(await session.send(message)).toMatchObject({ state: 'duplicate' });
    const rows = readFileSync(join(cwd, 'rpc.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
    expect(rows.filter(r => r.type === 'prompt')).toHaveLength(1);
    const table = {} as Parameters<typeof bindLocalDelegates>[1];
    const stop = await bindLocalDelegates(runtime.registry, table, { owns: (owner, id) => owner === session.sessionId && id === 'dlg_pi' });
    try {
      const child = await table.pi!.run({ cwd, prompt: 'ping', routeAccountId: 'worker', defaults: { model: 'test/one', effort: null },
        parentSessionId: session.sessionId, taskId: 'dlg_pi', readOnly: true, signal: AbortSignal.timeout(10000) });
      expect(child.accountId).toBe('worker');
      expect(child.sessionId).toBeTruthy();
      expect(child.sessionId).not.toBe(session.sessionId);
      expect(child.response.length).toBeGreaterThan(0);
      const info = await (await runtime.registry.session(child.sessionId!)).info();
      expect(info).toMatchObject({ kind: 'delegate', account: { type: 'pi', accountId: 'worker' },
        parent: { sessionId: session.sessionId } });
      const calls = readFileSync(join(cwd, 'rpc.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
      expect(calls.filter(r => r.type === 'prompt')).toHaveLength(2);
    } finally { stop(); }
  } finally { await runtime.dispose(); }
}, 20000);

it.each(['hold', 'cancel-preflight'])('Pi 取消还没收尾就发消息，只送一次且后续照常：%s', async text => {
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-pi-test-'));
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-pi-account-'));
  const cli = { command: process.execPath, args: [fileURLToPath(new URL('../../testing/fake-pi.mjs', import.meta.url))] };
  const piAdapter = createPiAdapter({ machine: 'local', locate: async () => cli,
    accounts: async () => [{ id: 'worker', home: dir, label: 'temporary', state: 'ready' }],
    install: async () => { throw Error('no VM'); } });
  const runtime = createLocalDualRuntime({ createAppTools, piAdapter, accounts: {}, codexAccounts: { list: () => ({ list: [] }) },
    database: join(dir, 'test.db'), piLaunch: (id: string) => id === 'worker' ? { ...cli, dir } : undefined
  } as unknown as LocalDualOptions);
  const calls = () => readFileSync(join(cwd, 'rpc.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s))
    .filter(r => r.type === 'prompt' || r.type === 'steer').map(r => r.message);
  const message = (messageId: string, body: string, mode: 'queue' | 'steer' = 'queue') =>
    ({ messageId, mode, content: [{ type: 'text' as const, text: body }] });
  try {
    const session = await runtime.open({ engine: 'pi', accountId: 'worker', onNativeId() {},
      init: { sessionId: 'pi-cancel', account: { id: 'worker', dir }, cwd, isNew: true,
        config: { model: 'test/one', permissionMode: 'default' } } } as unknown as Parameters<typeof runtime.open>[0]);
    await session.warm();
    const first = session.send(message('first', text)).catch(() => {});
    await expect.poll(calls, { timeout: 5000 }).toEqual([text]);
    const stopping = session.interrupt();
    const early = session.send(message('early', '紧接着', 'steer'));
    await Promise.all([first, stopping, early]);
    await session.send(message('next', '再发一条'));
    await expect.poll(calls, { timeout: 5000 }).toEqual([text, '紧接着', '再发一条']);
    await expect.poll(() => session.state().turn ?? null, { timeout: 5000 }).toBeNull();
    expect(session.state().queue).toEqual([]);
    expect(runtime.registry.store.receipts.blocked('pi-cancel')).toEqual([]);
  } finally { await runtime.dispose(); }
}, 20000);
