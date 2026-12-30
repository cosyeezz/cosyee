import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Startup } from './startup.js';
import type { RecoveryPorts } from './recovery.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) if (resolve(dir).startsWith(resolve(tmpdir())) && basename(dir).startsWith('cosyee-')) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixture(kind: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-recovery-'));
  dirs.push(dir);
  const file = join(dir, 'native.jsonl');
  const call = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'ExitPlanMode', id: 'tool', input: {} }] } };
  const result = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool' }] } };
  writeFileSync(file, kind === 'broken' ? '{' : [call, ...(kind === 'resolved' ? [result] : [])].map(x => JSON.stringify(x)).join('\n'));
  let turn: string | undefined = kind === 'dot' ? undefined : 'old';
  const store = {
    get: () => turn && { kind: 'chat', account: { type: 'claude', machine: 'local' }, cwd: dir },
    inflightTurnId: () => turn, bindingEpoch: () => 'epoch', receipts: { hasPending: () => false },
    hasRetiredRequest: () => kind === 'request', legacyDecision: () => ['plan-hold', 'review'].includes(kind) ? { decision: kind } : undefined,
    recoveryTurn: () => ({ messageIds: [], startedAt: 1 }),
    finishInflight: vi.fn(() => { turn = undefined; }),
  };
  const mailbox = { blocksOrdinary: () => false, isIsolated: () => false, isolate: vi.fn() };
  const p = { dual: { local: { store, mailbox } }, dots: { markUnread: vi.fn(), getInflight: () => ({ cwd: dir }) },
    prompt: () => false, hasRetiredPrompt: () => kind === 'card', runners: new Map(), accountDir: () => null,
    sessions: { locateSync: () => ({ file }) }, sessionStore: { knownEngineId: () => 'claude' }, send: vi.fn(), acquire: vi.fn() };
  const recovery = new Startup(p as unknown as RecoveryPorts, { pendingFlows: new Map() } as never, {} as never);
  return { recovery, store, p, mailbox };
}

it.each(['request', 'card', 'review', 'plan-hold', 'native', 'dot'])('旧轮 %s 不自动重发，不隔离新消息', async kind => {
  const { recovery, store, p, mailbox } = fixture(kind);
  await recovery['inspectInterrupted']('s');
  expect(store.inflightTurnId()).toBeUndefined();
  expect(p.dots.markUnread).toHaveBeenCalledWith('s');
  expect(mailbox.isolate).not.toHaveBeenCalled();
  expect(await recovery['resumeBoundSession']('s', 'generating', 'restart', () => true)).toBe(false);
  expect(p.send).not.toHaveBeenCalled();
  expect(p.acquire).not.toHaveBeenCalled();
});

it('已有结果的调用不退役普通回合', async () => {
  const { recovery, store } = fixture('resolved');
  await recovery['inspectInterrupted']('s');
  expect(store.finishInflight).not.toHaveBeenCalled();
});

it('非计划原生历史损坏仍按会话隔离', async () => {
  const { recovery, mailbox, store } = fixture('broken');
  await recovery['inspectInterrupted']('s').catch(error => recovery.isolate('s', error));
  expect(mailbox.isolate).toHaveBeenCalledWith('s');
  expect(store.finishInflight).not.toHaveBeenCalled();
});
