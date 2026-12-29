// 命令行执行中回来问宿主：能否再执行工具（换号、重启、交接要停下时拒绝并给理由）、命令要不要改写、压缩后带回什么、要不要提醒。
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandoffPref } from '@cosyee/shared';
import { DRAIN_STOP_REASONS } from '../../claude/runnerTypes.js';
import { crashFixture, SID, until } from './crashFixture.js';

let f: ReturnType<typeof crashFixture>;
beforeEach(() => { f = crashFixture(); });
afterEach(() => f.dispose());

const M = (n: number) => `${n}0000000-0000-4000-8000-000000000000`;
const REQ: HandoffPref = { organize: { account: 'a', model: 'sonnet', effort: 'low' }, target: { account: 'acctb', model: 'sonnet', effort: 'low' } };

async function working(options?: Parameters<typeof f.boot>[1]) {
  const h = f.boot(undefined, options);
  h.send('TOOL 进行中', M(1), true);
  await until(() => h.manager['runners'].get(SID)?.phaseToolUseId, '没有开始执行工具');
  return h;
}

it('没有要停下时放行新工具', async () => {
  await working();
  f.moreTool();
  await until(() => f.policies().length);
  expect(f.policies()).toEqual([null]);
});

it.each(['account', 'restart'] as const)('%s 排空：拒绝新工具，等执行中的工具做完再停', async reason => {
  const h = await working();
  const drained = h.manager.coordinator.drainSession(SID, { reason, timeoutMs: 15_000 });
  f.moreTool();
  await until(() => f.policies().length);
  expect(f.policies()).toEqual([DRAIN_STOP_REASONS[reason]]);
  await new Promise(r => setTimeout(r, 200));
  expect(f.interrupts()).toBe(0);
  f.release();
  expect(await drained).toBe('tool-boundary');
  h.manager.coordinator.cancelSessionDrain(SID);
});

it('交接：并行工具仍在执行时拒绝新工具，不停掉正在执行的工具', async () => {
  const h = await working({ rebuild: true });
  vi.spyOn(h.manager, 'engineList').mockResolvedValue([{ id: 'claude', models: [{ id: 'sonnet', name: 'Sonnet', efforts: ['low'] }] }] as never);
  const trial = vi.spyOn(h.dual.local, 'trial');
  let finished = false;
  const request = h.manager.startHandoff(SID, REQ).finally(() => { finished = true; });
  try {
    await until(() => finished || h.manager.coordinator.isDraining(SID));
    if (finished) expect(await request).toMatchObject({ ok: true });
    f.moreTool();
    await until(() => f.policies().length);
    expect(f.policies()).toEqual([DRAIN_STOP_REASONS.account]);
    await new Promise(r => setTimeout(r, 200));
    expect(f.interrupts()).toBe(0);
    expect(trial).not.toHaveBeenCalled();
  } finally {
    f.release();
    await request;
  }
  expect(trial).toHaveBeenCalledOnce();
  expect(f.interrupts()).toBe(1);
  expect(h.store.receipts.hasPending(SID)).toBe(false);
  expect([...h.store.inflight()]).toEqual([]);
  expect(await request).toEqual({ ok: true });
  expect(h.dual.activeSegment(SID)).toMatchObject({ sessionId: SID, accountId: 'acctb', seq: 1 });
});

it('交接：工具边界暂停后试开失败，撤销排空仍保留原轮恢复依据', async () => {
  const h = await working({ rebuild: true });
  const turn = h.manager['runners'].get(SID)?.turnId;
  expect(turn).toBeTruthy();
  const epoch = h.store.bindingEpoch(SID);
  vi.spyOn(h.manager, 'engineList').mockResolvedValue([{ id: 'claude', models: [{ id: 'sonnet', name: 'Sonnet', efforts: ['low'] }] }] as never);
  const trial = vi.spyOn(h.dual.local, 'trial').mockRejectedValueOnce(new Error('试开不可用'));
  const request = h.manager.startHandoff(SID, REQ);
  try { await until(() => h.manager.coordinator.isDraining(SID)); }
  finally { f.release(); }
  expect(await request).toMatchObject({ ok: false, code: 409, error: '试开不可用' });
  expect(trial).toHaveBeenCalledOnce();
  expect(h.manager.coordinator.isDraining(SID)).toBe(false);
  expect(h.store.bindingEpoch(SID)).toBe(epoch);
  expect(h.store.inflightTurnId(SID)).toBe(turn);
});

describe('命令改写', () => {
  // 用 node 冒充 rtk：`node hook claude` 会执行工作目录里的 hook.js
  const rewriter = () => fs.writeFileSync(path.join(f.cwd, 'hook.js'), `let s = ''; process.stdin.on('data', d => s += d).on('end', () => {
    const { tool_input } = JSON.parse(s);
    console.log(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { command: 'rtk ' + tool_input.command } } })); });`);
  const bash = { command: 'git status', timeout: 5000 };

  it('打开时改写 Bash 命令，其他参数和工具不变，改写出的命令在会话里能找到', async () => {
    rewriter();
    await working({ rtkBin: () => process.execPath });
    f.moreTool('Bash', bash);
    await until(() => f.policies().length === 1);
    f.moreTool();
    await until(() => f.policies().length === 2);
    expect(f.policies()).toEqual([null, null]);
    expect(f.rewrites()).toEqual([{ command: 'rtk git status', timeout: 5000 }, undefined]);
    const [start] = f.starts();
    expect(start.path!.split(path.delimiter)[0]).toBe(path.dirname(process.execPath));
    expect(start.rtkQuiet).toBe('1');
  });

  it('运行中关掉后不再改写', async () => {
    rewriter();
    let bin: string | null = process.execPath;
    await working({ rtkBin: () => bin });
    bin = null;
    f.moreTool('Bash', bash);
    await until(() => f.policies().length);
    expect([f.policies(), f.rewrites()]).toEqual([[null], [undefined]]);
  });

  it('要停下时只拒绝，不改写', async () => {
    rewriter();
    const h = await working({ rtkBin: () => process.execPath });
    const drained = h.manager.coordinator.drainSession(SID, { reason: 'restart', timeoutMs: 15_000 });
    f.moreTool('Bash', bash);
    await until(() => f.policies().length);
    expect([f.policies(), f.rewrites()]).toEqual([[DRAIN_STOP_REASONS.restart], [undefined]]);
    f.release();
    await drained;
    h.manager.coordinator.cancelSessionDrain(SID);
  });
});

it('主代理连续查找三轮提醒一次委派，子代理的不算，委派或收到新消息后重新计数', async () => {
  const h = await working();
  const look = (extra?: Record<string, unknown>) => f.toolBatch(['Read'], extra);
  expect([await look(), await look({ agent_id: 'sub' }), await look()]).toEqual([null, null, null]);
  expect(await look()).toContain('已连续查找 3 轮、3 次');
  expect([await look(), await look(), await f.toolBatch(['mcp__cosyee__delegate']), await look(), await look()])
    .toEqual([null, null, null, null, null]);
  h.send('换个话题');
  await until(() => h.manager['runners'].get(SID)!.queueItems().length === 1);
  expect(await look()).toBeNull();
  f.release();
}, 30_000);

it('命令行自己压缩后，带回同一会话的可读纪要路径，不内联正文', async () => {
  const h = await working();
  const decisions = h.manager['decisionStore']!;
  expect(decisions.append(SID, '用户选甲方案').ok).toBe(true);
  f.selfCompacted();
  await until(() => f.carried().length);
  const file = decisions.notes.filePath(SID);
  expect(f.carried()[0]).toContain(JSON.stringify(file.replaceAll('\\', '/')));
  expect(f.carried()[0]).not.toContain('用户选甲方案');
  expect(fs.readFileSync(file, 'utf8')).toContain('用户选甲方案');
  f.release();
});
