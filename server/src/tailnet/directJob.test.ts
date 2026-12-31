import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DirectJobs, type DirectActions, type DirectSnapshot } from './directJob.js';
import { DirectMemory } from './directMemory.js';

const peer = 'B';
const builtin = [45001, 45003, 45005];
const relay = { kind: 'derp', via: 'test', latencyMs: 80, tail: '' } as const;
const direct = { kind: 'direct', via: '192.0.2.1:41641', latencyMs: 8, tail: '' } as const;
const miss = { network: 'remote', steps: ['UDP probe failed'] };
let home: string;

beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-job-')); });
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function setup() {
  const state: DirectSnapshot = {
    owner: 'account', pair: 'A-B', network: 'local', active: ['C'], direct: false, reverse: false,
  };
  const memory = new DirectMemory(home, state.owner);
  const tx = {
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => { state.direct = false; state.active = ['C']; }),
  };
  const ops = {
    inspect: vi.fn<DirectActions['inspect']>(async () => ({ ...state, active: [...state.active] })),
    ping: vi.fn<DirectActions['ping']>(async () => state.direct ? direct : relay),
    refresh: vi.fn<DirectActions['refresh']>().mockResolvedValue(undefined),
    network: vi.fn<DirectActions['network']>().mockResolvedValue('remote'),
    probe: vi.fn<DirectActions['probe']>(async (_, ports, reverse) => ({
      endpoint: `192.0.2.2:${ports[0]}`, network: 'remote', steps: ['UDP verified'],
      ...(reverse ? { ticket: 'ticket' } : {}),
    })),
    apply: vi.fn<DirectActions['apply']>(async () => { state.direct = true; return tx; }),
    verify: vi.fn<DirectActions['verify']>().mockResolvedValue(true),
    ai: vi.fn<DirectActions['ai']>().mockResolvedValue({
      ports: [51000], reverse: true, title: 'remote port', reason: 'try reverse',
    }),
  };
  const jobs = new DirectJobs(state.owner, memory, ops);
  const run = async () => {
    const job = jobs.start(peer);
    await vi.waitFor(() => expect(jobs.busy).toBe(false), { interval: 1 });
    return job;
  };
  return { state, memory, ops, tx, jobs, run };
}

it('finishes an already direct link without refresh, probe or AI', async () => {
  const { state, ops, run } = setup();
  state.direct = true;
  expect(await run()).toMatchObject({ phase: 'done', beforeMs: 8, afterMs: 8 });
  expect(ops.ping).toHaveBeenCalledTimes(1);
  expect(ops.refresh).not.toHaveBeenCalled();
  expect(ops.probe).not.toHaveBeenCalled();
  expect(ops.ai).not.toHaveBeenCalled();
});

it('commits a built-in port after bilateral verification without AI or recording', async () => {
  const { ops, tx, memory, run } = setup();
  expect(await run()).toMatchObject({ phase: 'done', beforeMs: 80, afterMs: 8 });
  expect(ops.probe).toHaveBeenCalledWith(peer, builtin, false, expect.any(AbortSignal));
  expect(ops.ping.mock.calls.map(([, count]) => count)).toEqual([1, 5, 3, 1, 1, 1, 1, 1]);
  expect(ops.verify).toHaveBeenCalledTimes(1);
  expect(tx.commit).toHaveBeenCalledTimes(1);
  expect(tx.rollback).not.toHaveBeenCalled();
  expect(ops.ai).not.toHaveBeenCalled();
  expect(memory.list()).toEqual([]);
});

it('sends failed probe evidence to AI, then replays the saved port before built-ins without AI', async () => {
  const first = setup();
  first.ops.probe.mockResolvedValueOnce(miss);
  // The job appends AI ports to the same array after calling ai; capture the input at dispatch.
  let candidates: number[] = [];
  first.ops.ai.mockImplementationOnce(async input => {
    candidates = [...input.candidates];
    return { ports: [51000], reverse: true, title: 'remote port', reason: 'try reverse' };
  });
  expect(await first.run()).toMatchObject({ phase: 'done', saved: true });
  expect(first.ops.ai).toHaveBeenCalledTimes(1);
  expect(candidates).toEqual(builtin);
  expect(first.ops.ai.mock.calls[0][0]).toMatchObject({ peer, steps: expect.arrayContaining([
    expect.stringContaining('derp test 80 ms'), 'UDP probe failed', '没有验证到可保留的端口',
  ]) });
  expect(first.ops.apply).toHaveBeenCalledWith(peer, '192.0.2.2:51000', true, 'ticket');
  expect(first.tx.commit).toHaveBeenCalledTimes(1);
  expect(first.memory.list()).toMatchObject([{ peer, title: 'remote port', successes: 1 }]);

  const replay = setup();
  expect((await replay.run()).phase).toBe('done');
  expect(replay.ops.probe).toHaveBeenCalledTimes(1);
  expect(replay.ops.probe).toHaveBeenCalledWith(peer, [51000], true, expect.any(AbortSignal));
  expect(replay.ops.ai).not.toHaveBeenCalled();
  expect(replay.tx.commit).toHaveBeenCalledTimes(1);
  expect(replay.memory.list()).toMatchObject([{ successes: 2, failures: 0 }]);
});

it('rolls back a failed AI verification and saves nothing', async () => {
  const { ops, tx, run, memory } = setup();
  ops.probe.mockResolvedValueOnce(miss);
  ops.verify.mockResolvedValue(false);
  const job = await run();
  expect(job.phase).toBe('failed');
  expect(job.steps).toContain('对端连续直连验证失败，正在回滚');
  expect(job.steps).toContain('配置已回滚');
  expect(tx.rollback).toHaveBeenCalledTimes(1);
  expect(tx.commit).not.toHaveBeenCalled();
  expect(memory.list()).toEqual([]);
});

it.each([false, true])('cancels during verification; rollback failure takes priority (failure=%s)', async failure => {
  const { jobs, ops, tx, run } = setup();
  ops.verify.mockImplementation(async () => {
    jobs.cancel(peer, jobs.get(peer)!.id);
    return true;
  });
  if (failure) tx.rollback.mockRejectedValue(new Error('restore failed'));
  const job = await run();
  expect(job.phase).toBe(failure ? 'failed' : 'cancelled');
  if (failure) expect(job.message).toBe('回滚待核实：restore failed');
  else expect(job.steps).toContain('配置已回滚');
  expect(tx.rollback).toHaveBeenCalledTimes(1);
  expect(tx.commit).not.toHaveBeenCalled();
  expect(ops.ai).not.toHaveBeenCalled();
});

it.each(['owner', 'pair', 'network'] as const)('blocks apply when %s changes during probing', async key => {
  const { state, ops, run } = setup();
  ops.probe.mockImplementationOnce(async () => {
    state[key] = 'changed';
    return { endpoint: '192.0.2.2:45001', network: 'remote', steps: [] };
  });
  expect(await run()).toMatchObject({ phase: 'failed', message: '账号、节点或网络已变化，请重试' });
  expect(ops.apply).not.toHaveBeenCalled();
  expect(ops.ai).not.toHaveBeenCalled();
});

it('rechecks remote network identity before apply', async () => {
  const { ops, run } = setup();
  ops.network.mockResolvedValueOnce('remote').mockResolvedValue('changed');
  expect(await run()).toMatchObject({ phase: 'failed', message: '对端网络已变化' });
  expect(ops.apply).not.toHaveBeenCalled();
  expect(ops.ai).not.toHaveBeenCalled();
});

it('deduplicates double clicks and rejects a concurrent job for another peer', async () => {
  const { jobs, ops, tx, run } = setup();
  const pending = run();
  const current = jobs.get(peer);
  expect(jobs.start(peer)).toBe(current);
  expect(() => jobs.start('C')).toThrow('本机正在优化其他连接');
  expect(await pending).toBe(current);
  expect(ops.apply).toHaveBeenCalledTimes(1);
  expect(tx.commit).toHaveBeenCalledTimes(1);
});

it.each([true, false])('blocks commit if another active direct link drops (restored=%s)', async restored => {
  const { state, ops, tx, run, memory } = setup();
  ops.verify.mockImplementation(async () => { state.active = []; return true; });
  if (!restored) tx.rollback.mockImplementation(async () => { state.direct = false; });
  ops.ai.mockResolvedValue({ ports: [], reverse: false, title: '', reason: 'no alternative' });
  const job = await run();
  expect(job.phase).toBe('failed');
  expect(job.steps).toContain('直连状态未保持或影响其他连接，正在回滚');
  expect(tx.commit).not.toHaveBeenCalled();
  expect(tx.rollback).toHaveBeenCalledTimes(1);
  expect(memory.list()).toEqual([]);
  if (restored) expect(job.steps).toContain('配置已回滚');
  else {
    expect(job.message).toBe('回滚待核实：其他直连尚未恢复');
    expect(ops.ai).not.toHaveBeenCalled();
  }
});
