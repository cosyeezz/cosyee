// 命令行执行中回来问宿主：能否再执行工具（换号、重启、交接要停下时拒绝并给理由）、命令要不要改写、压缩后带回什么、要不要提醒。
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandoffPref } from '@cosyee/shared';
import { DRAIN_STOP_REASONS } from '../../claude/runnerTypes.js';
import { crashFixture, SID, until, type Host } from './crashFixture.js';
import { Session } from '../runtime/session.js';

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

describe('同号重建与全局重启共用工具边界', () => {
  async function queued() {
    const h = await working({ rebuild: true });
    vi.spyOn(h.manager, 'engineList').mockResolvedValue([{ id: 'claude', models: [{ id: 'sonnet', name: 'Sonnet', efforts: ['low'] }] }] as never);
    const turn = h.store.inflightTurnId(SID);
    expect(turn).toBeTruthy();
    h.send('排队甲', M(2));
    h.send('排队乙', M(3));
    await until(() => h.store.pending(SID).length === 2);
    return { h, turn, epoch: h.store.bindingEpoch(SID), c: h.manager.coordinator };
  }

  async function switching(h: Host) {
    const request = h.manager.switchSessionAccount(SID, 'acctb', { force: false });
    await until(() => h.manager.coordinator.switching(SID), '换号没有登记排空');
    return { request };
  }

  async function delivered(h: Host, resume = false) {
    await vi.waitFor(() => {
      const runner = h.manager['runners'].get(SID);
      expect({
        status: runner?.status, holds: h.dual.local.mailbox.holdReasons(SID),
        pending: h.store.pending(SID).map(item => item.messageId), receipt: h.store.receipts.hasPending(SID),
        inflight: h.store.inflightTurnId(SID), interrupts: f.interrupts(),
        received: f.received().join('').match(/排队甲|排队乙/g),
      }).toEqual({ status: 'idle', holds: [], pending: [], receipt: false, inflight: undefined,
        interrupts: 1, received: ['排队甲', '排队乙'] });
    }, { timeout: 5000, interval: 30 });
    const text = f.received().join('').replace(/\s/g, '');
    expect(text.match(/TOOL进行中|从中断处继续。|排队甲|排队乙/g)).toEqual([
      'TOOL进行中', ...(resume ? ['从中断处继续。'] : []), '排队甲', '排队乙',
    ]);
    expect(f.interrupts()).toBe(1);
  }

  it.each(['重启先到', '重建先到'] as const)('%s：重启未撤销，暂停轮交给重启续跑一次', async order => {
    const { h, c, turn, epoch } = await queued();
    const first = order === '重建先到' ? await switching(h) : undefined;
    const restart = c.drainSessions({ timeoutMs: 15_000 });
    const request = first?.request ?? h.manager.switchSessionAccount(SID, 'acctb', { force: false });
    f.release();
    expect((await restart).sessions[SID]).toBe('tool-boundary');
    expect.soft(await request).toMatchObject({ ok: false });
    expect.soft(h.store.inflightTurnId(SID)).toBe(turn);
    expect.soft(h.store.bindingEpoch(SID)).toBe(epoch);
    expect(f.received()).toEqual(['TOOL 进行中']);
    const snapshot = f.crash();
    await h.close();
    const next = f.boot(snapshot, { rebuild: true });
    next.recover();
    await delivered(next, true);
    expect(next.store.get(SID)?.account.accountId).toBe('a');
  });

  it('试开期间重启接管：提交前复核暂停轮归属，不得以先前的轮号核销', async () => {
    const { h, c, turn, epoch } = await queued();
    const runtime = h.dual.local;
    const trial = runtime.trial.bind(runtime);
    let restart: ReturnType<typeof c.drainSessions> | undefined;
    vi.spyOn(runtime, 'trial').mockImplementationOnce(async (id, target) => {
      restart = c.drainSessions();
      return trial(id, target);
    });
    const { request } = await switching(h);
    f.release();
    const result = await request;
    expect((await restart)?.sessions[SID]).toBe('idle');
    expect.soft(result).toMatchObject({ ok: false });
    expect.soft(h.store.bindingEpoch(SID)).toBe(epoch);
    expect.soft(h.store.inflightTurnId(SID)).toBe(turn);
    expect(f.received()).toEqual(['TOOL 进行中']);
    c.cancelDrainSessions();
    await delivered(h);
  });

  it('重建退出后最后撤重启：空队列不核销暂停轮，断电仍续接一次', async () => {
    const h = await working({ rebuild: true });
    vi.spyOn(h.manager, 'engineList').mockResolvedValue([{ id: 'claude', models: [{ id: 'sonnet', name: 'Sonnet', efforts: ['low'] }] }] as never);
    const turn = h.store.inflightTurnId(SID);
    expect(turn).toBeTruthy();
    const { request } = await switching(h);
    const restart = h.manager.coordinator.drainSessions();
    f.release();
    expect((await restart).sessions[SID]).toBe('tool-boundary');
    expect(await request).toMatchObject({ ok: false });
    h.manager.coordinator.cancelDrainSessions();
    expect(h.store.inflightTurnId(SID)).toBe(turn);
    const snapshot = f.crash();
    await h.close();
    const next = f.boot(snapshot, { rebuild: true });
    next.recover();
    await until(() => f.received().length >= 2 && !next.store.inflightTurnId(SID));
    expect(f.received()).toEqual(['TOOL 进行中', expect.stringContaining('从中断处继续。')]);
    expect(f.received()[1].match(/从中断处继续。/g)).toHaveLength(1);
    expect(f.interrupts()).toBe(1);
  });

  it('只撤重启：重建继续等待，换段后新账号实收队尾一次', async () => {
    const { h, c } = await queued();
    const { request } = await switching(h);
    const restart = c.drainSessions();
    c.cancelDrainSessions();
    expect(await restart).toMatchObject({ cancelled: true, sessions: { [SID]: 'cancelled' } });
    expect(c.switching(SID)).toBe(true);
    expect(f.interrupts()).toBe(0);
    f.release();
    expect(await request).toEqual({ ok: true });
    await delivered(h);
    expect(f.starts().at(-1)).toMatchObject({ account: 'claude-b', resume: false });
  });

  it('先撤重建：重启独占暂停轮，随后放弃重启才放行原队尾', async () => {
    const { h, c, turn } = await queued();
    const { request } = await switching(h);
    const restart = c.drainSessions();
    expect(h.manager.cancelSessionSwitch(SID)).toBe(true);
    expect(await request).toMatchObject({ ok: false, error: '已取消切换' });
    f.release();
    expect((await restart).sessions[SID]).toBe('tool-boundary');
    expect(h.store.inflightTurnId(SID)).toBe(turn);
    expect(f.received()).toEqual(['TOOL 进行中']);
    c.cancelDrainSessions();
    await delivered(h);
    expect(f.starts()).toHaveLength(1);
  });

  it.each(['先撤重启', '先撤重建'] as const)('共同中断轮末%s：最后一方退出才恢复一次', async order => {
    const { h, c, epoch } = await queued();
    const { request } = await switching(h);
    const restart = c.drainSessions();
    const end = c.turnEnd.bind(c);
    let cancelled = false, held = false;
    vi.spyOn(c, 'turnEnd').mockImplementationOnce((...args) => {
      end(...args);
      if (order === '先撤重启') c.cancelDrainSessions();
      else cancelled = h.manager.cancelSessionSwitch(SID);
      held = c.isDraining(SID) && f.received().length === 1;
      if (order === '先撤重启') cancelled = h.manager.cancelSessionSwitch(SID);
      else c.cancelDrainSessions();
    });
    f.release();
    expect(await request).toMatchObject({ ok: false, error: '已取消切换' });
    expect(await restart).toMatchObject({ cancelled: true });
    expect([held, cancelled]).toEqual([true, true]);
    expect(h.store.bindingEpoch(SID)).toBe(epoch);
    await delivered(h);
    expect(f.starts()).toHaveLength(1);
  });

  it.each(['中断已发', '轮末已报'] as const)('%s时撤销等待：原实例不再挂起，按序实收队尾', async point => {
    const { h, c, epoch } = await queued();
    const { request } = await switching(h);
    let cancelled = false;
    // 同步卡在发出中断之后，或等待者已结算、重建尚未从 await 返回之间。
    if (point === '中断已发') {
      const session = await h.dual.local.registry.session(SID);
      if (!(session instanceof Session)) throw new Error('缺少本机会话');
      const suspend = session.suspend.bind(session);
      vi.spyOn(session, 'suspend').mockImplementationOnce(() => {
        const result = suspend();
        cancelled = h.manager.cancelSessionSwitch(SID);
        return result;
      });
    } else {
      const end = c.turnEnd.bind(c);
      vi.spyOn(c, 'turnEnd').mockImplementationOnce((...args) => {
        end(...args);
        cancelled = h.manager.cancelSessionSwitch(SID);
      });
    }
    f.release();
    expect(await request).toMatchObject({ ok: false, error: '已取消切换' });
    expect(cancelled).toBe(true);
    expect(h.store.bindingEpoch(SID)).toBe(epoch);
    await delivered(h);
    expect(f.starts()).toHaveLength(1);
  });

  it.each(['ok', 'error'] as const)('暂停后驱动以 %s 收尾再撤重建：持久轮已清，原实例仍实收队尾', async outcome => {
    const { h, c, turn } = await queued();
    const session = await h.dual.local.registry.session(SID);
    if (!(session instanceof Session)) throw new Error('缺少本机会话');
    const { request } = await switching(h);
    // 只替换驱动返回的轮末结果，保留真实中断、持久化、轮末通知和撤销路径。
    const source = session as unknown as { end: Session['end'] };
    const end = source.end.bind(session);
    vi.spyOn(source, 'end').mockImplementationOnce((data, ...rest) => end({ ...data, outcome }, ...rest));
    const notify = c.turnEnd.bind(c);
    let cleared = false;
    vi.spyOn(c, 'turnEnd').mockImplementationOnce((...args) => {
      notify(...args);
      cleared = session['suspended'] === turn && h.store.inflightTurnId(SID) === undefined;
      h.manager.cancelSessionSwitch(SID);
    });
    f.release();
    expect(await request).toMatchObject({ ok: false, error: '已取消切换' });
    expect(cleared).toBe(true);
    await delivered(h);
    expect(f.starts()).toHaveLength(1);
  });

  it('中断已发即撤重建，轮末落库前换轮：延迟解锁不放行队尾、不误销新轮', async () => {
    const { h, c, turn } = await queued();
    const session = await h.dual.local.registry.session(SID);
    if (!(session instanceof Session)) throw new Error('缺少本机会话');
    const { request } = await switching(h);
    const suspend = session.suspend.bind(session);
    vi.spyOn(session, 'suspend').mockImplementationOnce(() => {
      const result = suspend();
      h.manager.cancelSessionSwitch(SID);
      return result;
    });
    const source = session as unknown as { end: Session['end'] };
    const end = source.end.bind(session);
    let deferred: string | undefined;
    vi.spyOn(source, 'end').mockImplementationOnce((...args) => {
      deferred = session['releaseAfterEnd'];
      h.store.start(SID, { startedBy: 'message', turnId: 'replacement', messageIds: [], startedAt: Date.now() });
      end(...args);
    });
    const notified = vi.spyOn(c, 'turnEnd');
    f.release();
    expect(await request).toMatchObject({ ok: false, error: '已取消切换' });
    await until(() => notified.mock.calls.length > 0);
    expect(deferred).toBe(turn);
    expect(session['releaseAfterEnd']).toBeUndefined();
    expect(session['suspended']).toBe(turn);
    expect(h.store.inflightTurnId(SID)).toBe('replacement');
    expect(h.store.pending(SID).map(item => item.messageId)).toEqual([M(2), M(3)]);
    expect(f.received()).toEqual(['TOOL 进行中']);
  });

  it('撤重建时持久轮已换：不解除旧锁、不误销新轮', async () => {
    const { h, turn } = await queued();
    const session = await h.dual.local.registry.session(SID);
    if (!(session instanceof Session)) throw new Error('缺少本机会话');
    vi.spyOn(h.dual.local, 'trial').mockImplementationOnce(async () => {
      h.store.start(SID, { startedBy: 'message', turnId: 'replacement', messageIds: [], startedAt: Date.now() });
      throw new Error('试开不可用');
    });
    const { request } = await switching(h);
    f.release();
    expect(await request).toMatchObject({ ok: false, error: '试开不可用' });
    expect(session['suspended']).toBe(turn);
    expect(h.store.inflightTurnId(SID)).toBe('replacement');
    expect(f.received()).toEqual(['TOOL 进行中']);
  });

  it('试开失败：不重启宿主，原实例实际投递队尾和后续消息', async () => {
    const { h, epoch } = await queued();
    vi.spyOn(h.dual.local, 'trial').mockRejectedValueOnce(new Error('试开不可用'));
    const { request } = await switching(h);
    f.release();
    expect(await request).toMatchObject({ ok: false, error: '试开不可用' });
    expect(h.store.bindingEpoch(SID)).toBe(epoch);
    await delivered(h);
    h.send('之后再聊', M(4));
    await until(() => f.received().at(-1) === '之后再聊');
    await delivered(h);
    expect(f.starts()).toHaveLength(1);
    expect(f.received().filter(text => text.includes('之后再聊'))).toHaveLength(1);
  });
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
