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
import { createAppTools, type AppToolContext } from './appTools.js';
import { testResourceRequest } from '../testing/specFixture.js';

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
  const args = { type: 'general-purpose', prompt: 'local receipt', description: 'check' };
  const toolUseId = 'dispatch-' + sessionId;
  const host = createAppTools();
  const off = host.register({ engine: parent, init, accountId: 'parent', onNativeId: vi.fn() });
  await host.resources.resolve(testResourceRequest({ type: parent, accountId: 'parent', sessionId, cwd, kind: 'chat', ephemeral: false, unattended: false }));
  const send = () => host.callTool({ name: 'AgentStart', args, sessionId, toolUseId }, { signal: new AbortController().signal });
  async function start() {
    const reply = await send();
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    const block = reply.content[0];
    if (block?.type !== 'text') throw Error('missing AgentStart receipt');
    const receipt = JSON.parse(block.text);
    expect(receipt).toMatchObject({ status: 'accepted', session_id: expect.any(String), task_id: expect.any(String) });
    expect(block.text).not.toContain('receipt-');
    const { session_id, task_id } = receipt;
    const identity = { conversationId: session_id, taskId: task_id, toolUseId };
    expect(jobs.list()).toMatchObject([identity]);
    return {
      taskId: task_id,
      cancel: () => host.callTool({ name: 'AgentCancel', args: { session_id, task_id }, sessionId, toolUseId: 'cancel-' + sessionId },
        { signal: new AbortController().signal }),
      async result() {
        await vi.waitFor(() => expect(jobs.pendingNotifications()).toMatchObject([{ n: { ...identity, status: 'done' } }]));
        return jobs.pendingNotifications()[0]!.n.result;
      },
    };
  }
  return { run, init, off, send, start };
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
        const task = await f.start();
        expect(await task.result()).toContain('receipt-' + f.init.sessionId);
        expect(f.run.mock.calls[0][0].taskId).toBe(task.taskId);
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
      const task = await f.start();
      await active;
      const cancellation = await task.cancel();
      expect(cancellation.isError).not.toBe(true);
      expect(JSON.stringify(cancellation)).toContain('cancel_requested');
      const other = await (await peer.start()).result();
      expect(other).toContain('receipt-' + peer.init.sessionId);
      expect(other).not.toContain(f.init.sessionId);
      await vi.waitFor(() => expect(f.init.delegateJobs!.list()[0]).toMatchObject({ taskId: task.taskId, state: 'stopped' }));
      expect(JSON.stringify(f.init.delegateJobs!.pendingNotifications())).not.toContain('receipt-');
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
      expect(f.run).toHaveBeenCalledTimes(1);
    } finally { f.off(); peer.off(); }
  });

  it(parent + ' enforces the live role policy after registration', async () => {
    const f = await setup(parent, 'codex');
    try {
      f.init.disabledAgents = () => ['general-purpose'];
      expect((await f.send()).isError).toBe(true);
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

it.each(engines)('%s 取消后委派立即返回，迟到的停止确认仍更新这一轮，已有结论后不再改', async parent => {
  const f = await setup(parent, parent === 'pi' ? 'codex' : 'pi');
  const jobs = f.init.delegateJobs!;
  const reports: NonNullable<BackendRunOptions['onStopEvidence']>[] = [];
  f.run.mockImplementation(async ({ signal, onStopEvidence }) => {
    reports.push(onStopEvidence!);
    await once(signal, 'abort', { signal: AbortSignal.timeout(3000) });
    onStopEvidence!('pending');
    throw Error('已取消');
  });
  try {
    const task = await f.start();
    await vi.waitFor(() => expect(reports).toHaveLength(1));
    expect(jobs.stopByToolUse(jobs.list()[0].toolUseId, task.taskId)).toBe(true);
    await vi.waitFor(() => expect(jobs.list()[0]).toMatchObject({ state: 'stopped', stopEvidence: 'pending' }));
    reports[0]!('interrupted');
    expect(jobs.list()[0].stopEvidence).toBe('interrupted');
    reports[0]!('failed');
    expect(jobs.list()[0].stopEvidence).toBe('interrupted');
  } finally { f.off(); }
});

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
        const task = await f.start();
        await active;
        const [job] = jobs.list();
        report?.('completed');
        expect(jobs.list()[0].stopEvidence).toBeUndefined();
        expect(jobs.stopByToolUse(job.toolUseId, task.taskId)).toBe(true);
        await vi.waitFor(() => expect(jobs.list()[0]).toMatchObject({ state: 'stopped', stopEvidence: outcome }));
        report?.('pending');
        expect(jobs.list()[0].stopEvidence).toBe(outcome);
        expect(f.run).toHaveBeenCalledTimes(1);
      } finally { f.off(); }
    });
}
