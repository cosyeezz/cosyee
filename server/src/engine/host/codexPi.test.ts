import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { delegateEnv, delegateMeta } from '../../proxy/env.js';
import { setProxyRuntime, resetProxyRuntimeForTest } from '../../proxy/runtime.js';
import { DEFAULT_DIRECT_CIDRS, DEFAULT_DIRECT_DOMAINS, DEFAULT_SUBAGENTS } from '@cosyee/shared';
import { DelegateJobs } from '../../delegate/jobs.js';
import type { BackendRunOptions, DelegateBackend } from '../../delegate/backend.js';
import { once } from 'node:events';
import WebSocket from 'ws';
import type { Json } from '../../transcript.js';
import { createAppTools, type AppToolContext } from './appTools.js';
import { PiBridge } from '../pi/bridge.js';
import type { PiEngine } from '../pi/index.js';

const engines = ['codex', 'pi'] as const;
type Driver = typeof engines[number];

async function setup(parent: Driver, child: Driver) {
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-parent-'));
  const sessionId = cwd.split('cosyee-parent-').at(-1)!;
  const jobs = new DelegateJobs({ sessionId, git: async () => { throw Error('no git'); } });
  const run = vi.fn(async (options: BackendRunOptions) => ({
    response: 'receipt-' + sessionId, stopReason: 'end_turn', sessionId: 'child-' + sessionId,
    accountId: options.routeAccountId, toolCalls: 0,
  }));
  const backend: DelegateBackend = {
    id: child, label: child, available: () => true, run,
    models: async () => ({ models: [], current: null, at: 0 }),
  };
  const init: AppToolContext['init'] = {
    sessionId, cwd, isNew: true, account: { id: 'parent', dir: cwd },
    config: { model: 'test', effort: 'medium', permissionMode: 'auto' },
    hooks: { onEvent: vi.fn(), onSettings: vi.fn(), onStatus: vi.fn(), onTurnEnd: vi.fn(), onExit: vi.fn(), onDecisions: vi.fn() },
    delegateJobs: jobs, delegateBackends: { [child]: backend },
    delegateAccounts: () => [{ backend: child, group: child, id: 'selected', label: 'fixture' }],
    subagents: () => ({ ...DEFAULT_SUBAGENTS, delegate: {
      ...DEFAULT_SUBAGENTS.delegate, default: { backend: child, group: child, model: null, effort: null },
    } }),
  };
  const args = { agent: 'general-purpose', prompt: 'local receipt', description: 'check', run_in_background: false };
  const controller = new AbortController();
  const toolUseId = 'dispatch-' + sessionId;
  if (parent === 'codex') {
    const host = createAppTools();
    const off = host.register({ engine: parent, init, accountId: 'parent', onNativeId: vi.fn() });
    await host.resources.resolve({ type: parent, accountId: 'parent', sessionId, cwd, kind: 'chat', ephemeral: false, unattended: false });
    return { run, init, off, cancel: () => controller.abort(),
      send: () => host.callTool({ name: 'delegate', args, sessionId, toolUseId }, { signal: controller.signal }) };
  }
  const engine = { config: init.config, accountId: 'parent', effectiveDisabled: () => [], setGateAlert: vi.fn() } as unknown as PiEngine;
  const bridge = new PiBridge(engine, init, cwd);
  const env = await bridge.listen();
  const ws = new WebSocket(env.COSYEE_PI_WS, env.COSYEE_PI_TOKEN);
  const off = () => { ws.terminate(); bridge.close(); };
  let seq = 0;
  async function request(method: string, params: Json) {
    const id = ++seq;
    const pending = once(ws, 'message', { signal: AbortSignal.timeout(3000) });
    ws.send(JSON.stringify({ id, method, params }));
    const frame = JSON.parse(String((await pending)[0]));
    expect(frame.id).toBe(id);
    if (frame.error) throw Error(frame.error);
    expect(frame).toHaveProperty('result');
    return frame.result;
  }
  try {
    await once(ws, 'open');
    const list = await request('tools/list', {});
    const tools = list.tools.map((t: Json) => t.name);
    const name = 'mcp__cosyee__delegate';
    expect(tools).toContain(name);
    await request('ready', { tools });
    return { run, init, off, cancel: () => ws.send(JSON.stringify({ id: seq, method: 'cancel' })),
      send: () => request('tools/call', { name, arguments: args, _meta: { 'claudecode/toolUseId': toolUseId } }) };
  } catch (error) { off(); throw error; }
}

// Process environment only. No network request or change to the user's proxy.
for (const direct of engines) {
  it('strips inherited proxy settings only for the direct ' + direct + ' child', () => {
    try {
      setProxyRuntime({ mode: 'custom', gatewayPort: 18080, directBackends: [direct],
        directCidrs: [...DEFAULT_DIRECT_CIDRS], directDomains: [...DEFAULT_DIRECT_DOMAINS],
        browserLang: 'auto', exit: null });
      for (const child of engines) {
        const source = { HTTPS_PROXY: 'http://127.0.0.1:18080', Node_Use_Env_Proxy: '1', KEEP: 'yes' };
        const env = delegateEnv({ ...source }, child);
        expect(delegateMeta(child)).toEqual({ backend: child, direct: child === direct });
        expect(env).toEqual(child === direct ? { KEEP: 'yes' } : source);
      }
    } finally { resetProxyRuntimeForTest(); }
  });
}

for (const parent of engines) {
  for (const child of engines) {
    it(parent + ' dispatches to ' + child + ' once and returns the child response', async () => {
      const f = await setup(parent, child);
      try {
        const reply = await f.send();
        expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
        expect(JSON.stringify(reply)).toContain('receipt-' + f.init.sessionId);
        expect(f.run).toHaveBeenCalledTimes(1);
        expect(f.run.mock.calls[0][0].routeAccountId).toBe('selected');
      } finally { f.off(); }
    });
  }
  it(parent + ' cancels the active child while another parent finishes independently', async () => {
    const f = await setup(parent, parent === 'pi' ? 'codex' : 'pi');
    const peer = await setup(parent, parent);
    try {
      let started!: () => void;
      const active = new Promise<void>(resolve => { started = resolve; });
      const stopped = vi.fn();
      f.run.mockImplementationOnce(async ({ signal }) => {
        started();
        await once(signal, 'abort', { signal: AbortSignal.timeout(2000) });
        stopped();
        throw Error('child stopped');
      });
      const done = f.send().then(value => JSON.stringify(value), error => String(error));
      await active;
      f.cancel();
      const other = JSON.stringify(await peer.send());
      expect(other).toContain('receipt-' + peer.init.sessionId);
      expect(other).not.toContain(f.init.sessionId);
      const outcome = await done;
      expect(outcome).not.toContain('receipt-');
      expect(outcome).toMatch(/cancel|abort|interrupt|stopped|取消|中止|中断|停止/i);
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
      expect(f.run).toHaveBeenCalledTimes(1);
    } finally { f.off(); peer.off(); }
  });

  it(parent + ' enforces the live role policy after registration', async () => {
    const f = await setup(parent, 'codex');
    try {
      f.init.disabledAgents = () => ['general-purpose'];
      if (parent === 'pi') await expect(f.send()).rejects.toThrow('Agent disabled');
      else expect((await f.send()).isError).toBe(true);
      expect(f.run).not.toHaveBeenCalled();
    } finally { f.off(); }
  });
  it(parent + ' refuses to invent a default account when the account source is missing', async () => {
    const f = await setup(parent, 'pi');
    try {
      delete f.init.delegateAccounts;
      expect((await f.send()).isError).toBe(true);
      expect(f.run).not.toHaveBeenCalled();
    } finally { f.off(); }
  });
}

for (const parent of engines) {
  it.each(['interrupted', 'completed', 'withdrawn', 'failed', 'unknown'] as const)(
    parent + ' keeps stop evidence separate from the local stop state: %s', async outcome => {
      const f = await setup(parent, parent === 'pi' ? 'codex' : 'pi');
      const jobs = f.init.delegateJobs!;
      let started!: () => void;
      const active = new Promise<void>(resolve => { started = resolve; });
      let report: BackendRunOptions['onStopEvidence'];
      f.run.mockImplementationOnce(async ({ signal, onStopEvidence }) => {
        report = onStopEvidence;
        started();
        await once(signal, 'abort', { signal: AbortSignal.timeout(3000) });
        report?.('pending');
        report?.(outcome);
        throw Error('child stopped');
      });
      try {
        const done = f.send().catch(() => undefined);
        await active;
        const [job] = jobs.list();
        report?.('completed');
        expect(jobs.list()[0].stopEvidence).toBeUndefined();
        expect(jobs.stopByToolUse(job.toolUseId)).toBe(true);
        await done;
        await vi.waitFor(() => expect(jobs.list()[0]).toMatchObject({ state: 'stopped', stopEvidence: outcome }));
        report?.('pending');
        expect(jobs.list()[0].stopEvidence).toBe(outcome);
        expect(f.run).toHaveBeenCalledTimes(1);
      } finally { f.off(); }
    });
}
