import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DelegateRecorder } from '../../delegate/record.js';
import { DRAIN_STOP_REASONS } from '../../claude/runnerTypes.js';
import { advanceDrain, beginDrain } from '../../session/coordinator/drainPolicy.js';
import { Session } from '../runtime/session.js';
import { crashFixture, SID, until } from './crashFixture.js';

let f: ReturnType<typeof crashFixture>;
beforeEach(() => { f = crashFixture(); });
let recorder: DelegateRecorder | undefined;
afterEach(async () => {
  await recorder?.close();
  recorder = undefined;
  await f.dispose();
});

async function working(enabled = true, realJobs = false) {
  const h = f.boot(undefined, { rebuild: true, thresholdRebuild: enabled ? {
    tokens: () => 100_000, authorizationVersion: () => 'fixture-v1',
  } : undefined });
  if (realJobs) {
    recorder = new DelegateRecorder(f.cwd);
    Object.assign(h.manager, { delegateRecord: recorder });
  }
  h.send('TOOL 进行中', undefined, true);
  await until(() => h.manager['runners'].get(SID)?.phaseToolUseId);
  const s = await h.dual.local.registry.session(SID);
  if (!(s instanceof Session)) throw new Error('缺少本机会话');
  const usage = (usedTokens = 100_000) => s.stream.publish('context', {
    usedTokens, windowTokens: 200_000, percent: 50, estimated: false, windowSource: 'measured', asOf: Date.now(),
  });
  const catalog = vi.spyOn(h.manager, 'engineList').mockResolvedValue([{ id: 'claude',
    models: [{ id: 'sonnet', name: 'Sonnet', efforts: ['low'] }] }] as never);
  const threshold = vi.spyOn(h.manager.coordinator, 'threshold');
  return { h, s, usage, threshold, catalog };
}

it('阈值策略默认关闭，连续工具照常执行', async () => {
  const { usage, threshold } = await working(false);
  usage();
  f.moreTool();
  await until(() => f.policies().length);
  expect(f.policies()).toEqual([null]);
  expect(threshold).not.toHaveBeenCalled();
});

it('连续工具越线同步关闸，最后一个结果才暂停；独立委派不阻塞，换段首件带回最新未读', async () => {
  const { h, usage, threshold, catalog } = await working();
  const jobs = h.manager['jobsFor'](SID);
  const resultId = 'res_' + 'a'.repeat(32);
  let finished = false;
  vi.spyOn(jobs, 'list').mockReturnValue([{ conversationId: 'D1', toolUseId: 'D1', description: '后台任务',
    background: true, state: 'running', startedAt: Date.now(), pending: 0, tail: '' }]);
  expect(h.manager['runners'].get(SID)?.waitingDetail(true)?.delegates).toBe(1);
  vi.spyOn(jobs, 'sameSessionBrief').mockImplementation(() => ({
    groups: (finished ? ['D1'] : ['D1', 'D2']).map(conversationId => ({ conversationId, role: '开发',
      tasks: [{ toolUseId: conversationId, description: '后台任务', status: 'running' as const }] })),
    unreadResults: finished ? [{ resultId, conversationId: 'D2', toolUseId: 'D2', description: '刚完成', totalChars: 42 }] : [],
  }));
  const runtime = h.dual.local;
  const run = vi.spyOn(runtime.updates, 'run');
  // 仅固定独立试开回读，不替换段事务或身份校验。
  const release = runtime.release.bind(runtime);
  vi.spyOn(runtime, 'release').mockImplementation(async (...params) => {
    await release(...params);
    finished = true;
  });
  const trial = vi.spyOn(runtime, 'trial').mockImplementationOnce(async () => {
    return { engine: 'claude', place: 'host', native: 'trial-only',
      identity: { source: 'engine', accountId: 'a', authorizationVersion: 'fixture-v1' },
      actual: { source: 'rpc', model: 'sonnet', effort: 'low' } };
  });
  const ids = [h.send('排队甲'), h.send('排队乙')];
  await until(() => h.store.pending(SID).length === 2);
  usage(99_999);
  await until(() => h.manager['engineContext'].get(SID)?.used === 99_999);
  expect(threshold).not.toHaveBeenCalled();
  usage();
  usage();
  await until(() => h.manager.coordinator.isDraining(SID));
  f.moreTool();
  await until(() => f.policies().length);
  expect(f.policies()).toEqual([DRAIN_STOP_REASONS.threshold]);
  expect(f.interrupts()).toBe(0);
  expect(catalog).not.toHaveBeenCalled();
  expect(h.store.pending(SID).map(m => m.messageId)).toEqual(ids);
  expect(f.received()).toEqual(['TOOL 进行中']);
  f.release();
  await expect(threshold.mock.results[0]!.value).resolves.toEqual({ ok: true });
  expect(threshold).toHaveBeenCalledOnce();
  expect(trial).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]![0]).toMatchObject({ strategy: 'rebuild', reason: 'threshold', sessionId: SID });
  expect(await run.mock.results[0]!.value).toMatchObject({ delegatesRechecked: { runningIds: ['D1'], unreadResultIds: [resultId] } });
  expect(h.dual.activeSegment(SID)).toMatchObject({ seq: 1, accountId: 'a' });
  await until(() => f.received().join('').includes('排队乙'));
  const text = f.received().slice(1).join('');
  expect(text.match(/排队甲|排队乙/g)).toEqual(['排队甲', '排队乙']);
  expect(text).toContain('D1');
  expect(text.split(resultId)).toHaveLength(2);
  expect(text).not.toContain('<delegate-notification>');
  expect(f.interrupts()).toBe(1);
});

it('阈值重建试开失败时仍有旧轮恢复依据', async () => {
  const { h, usage, threshold } = await working();
  const epoch = h.store.bindingEpoch(SID), turn = h.store.inflightTurnId(SID);
  expect(turn).toBeTruthy();
  vi.spyOn(h.dual.local, 'trial').mockRejectedValueOnce(new Error('试开失败'));
  usage();
  await until(() => h.manager.coordinator.isDraining(SID));
  f.release();
  await expect(threshold.mock.results[0]!.value).resolves.toMatchObject({ ok: false, error: '试开失败' });
  expect(h.store.bindingEpoch(SID)).toBe(epoch);
  expect(h.store.inflightTurnId(SID)).toBe(turn);
  expect(h.manager.coordinator.isDraining(SID)).toBe(false);
});

it('并行同步委派的结果未配对前，普通工具结果和子代理帧都不能暂停主轮', async () => {
  const { h, s, usage, threshold } = await working();
  const runner = h.manager['runners'].get(SID)!;
  const bash = runner.phaseToolUseId;
  const frame = (part: { type: string; [key: string]: unknown }, parent?: string) => s.stream.publish('message', {
    type: part.type === 'tool_use' ? 'assistant' : 'user', parent_tool_use_id: parent, message: { content: [part] },
  });
  const trial = vi.spyOn(h.dual.local, 'trial').mockRejectedValueOnce(new Error('试开失败'));
  frame({ type: 'tool_use', id: 'sync', name: 'delegate', input: { run_in_background: false } });
  usage();
  await until(() => h.manager.coordinator.isDraining(SID));
  f.release();
  await until(() => JSON.stringify(runner.snapshot().events).includes(`"tool_use_id":"${bash}"`));
  const result = { type: 'tool_result', tool_use_id: 'sync', content: 'ok' };
  frame(result, 'child');
  await until(() => JSON.stringify(runner.snapshot().events).includes('"parent_tool_use_id":"child"'));
  expect(f.interrupts()).toBe(0);
  expect(trial).not.toHaveBeenCalled();
  frame(result);
  await expect(threshold.mock.results[0]!.value).resolves.toMatchObject({ ok: false, error: '试开失败' });
  expect(f.interrupts()).toBe(1);
});

it.each(['换轮', '停止', '换实例', '退出', '达到上限', '截断'])('%s立即撤销工具等待并解开信箱，不依赖旧轮结束', async mode => {
  const { h, s, usage, threshold, catalog } = await working();
  const manager = h.manager, runners = manager['runners'], original = runners.get(SID)!;
  const lane = h.dual.local.mailbox;
  usage();
  await until(() => manager.coordinator.isDraining(SID));
  expect(lane.holdReasons(SID)).toContain('restart');
  if (mode === '换轮') {
    s.stream.publish('turn.start', { turnId: 'T2', startedBy: 'engine', messageIds: [], startedAt: Date.now() });
  } else if (mode === '停止') {
    await manager.coordinator.run({ type: 'stop', sessionId: SID }, { by: 'user' });
  } else if (mode === '换实例') {
    runners.set(SID, new Proxy(original, {}));
    runners.set(SID, original);
  } else {
    if (mode === '退出') s.stream.publish('closed', {} as never);
    else {
      // 用快照重放前 99,999 帧，验证恰好到达上限的那一帧就解除等待。
      const turnMessages = mode === '截断' ? [] : Array(99_999).fill({ type: 'assistant' });
      s.stream.publish('snapshot' as never, { state: s.current, turnMessages, truncated: mode === '截断' } as never);
      if (mode === '达到上限') s.stream.publish('message', { type: 'assistant' });
    }
  }
  await expect(threshold.mock.results[0]!.value).resolves.toMatchObject({ ok: false });
  expect(manager.coordinator.isDraining(SID)).toBe(false);
  expect(manager['rebuildDrains'].has(SID)).toBe(false);
  expect(lane.holdReasons(SID)).not.toContain('restart');
  expect(catalog).not.toHaveBeenCalled();
  if (mode !== '停止') expect(f.interrupts()).toBe(0);
});

it('同一轮已闭合工具的重复 tool_use 不重开配对', async () => {
  const { h, s, usage, threshold } = await working();
  const use = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', id: 'closed', input: {} }] } };
  s.stream.publish('message', use);
  s.stream.publish('message', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'closed', content: 'ok' }] } });
  s.stream.publish('message', use);
  vi.spyOn(h.dual.local, 'trial').mockRejectedValueOnce(new Error('试开失败'));
  usage();
  await until(() => h.manager.coordinator.isDraining(SID));
  f.release();
  await expect(threshold.mock.results[0]!.value).resolves.toMatchObject({ ok: false, error: '试开失败' });
  expect(f.interrupts()).toBe(1);
});

it('真实待发结果由首件签收且仍未读，之后完成的任务独立通知一次', async () => {
  const { h, usage, threshold } = await working(true, true);
  const jobs = h.manager['jobsFor'](SID), runtime = h.dual.local;
  const delegate = vi.spyOn(h.manager.entries, 'delegate');
  const finish = (digit: string) => {
    const conversationId = 'dlg_' + digit.repeat(24);
    recorder!.ports(SID).ids.createId(conversationId, { backend: 'claude', agent: 'general-purpose', cwd: h.cwd, createdAt: Date.now() });
    jobs['notifications'].notify({ conversationId, toolUseId: 'tool-' + digit, description: '独立任务', agent: { name: '开发' },
      state: 'done', background: true, lastResponse: '', tail: '', filesChanged: new Set(), wasForeground: false, fromRestart: false,
    }, 'done', '真实完整结果');
    return jobs.pendingNotifications().find(p => p.n.conversationId === conversationId)!.n;
  };
  vi.spyOn(runtime, 'trial').mockResolvedValueOnce({ engine: 'claude', place: 'host', native: 'trial-only',
    identity: { source: 'engine', accountId: 'a', authorizationVersion: 'fixture-v1' },
    actual: { source: 'rpc', model: 'sonnet', effort: 'low' } });
  h.send('排队首件');
  await until(() => h.store.pending(SID).length === 1);
  usage();
  await until(() => h.manager.coordinator.isDraining(SID));
  const first = finish('7');
  await jobs.flushPersist();
  expect(jobs.hasPendingNotification(first)).toBe(true);
  expect(jobs.unreadResultIds(SID)).toEqual([]);
  expect(recorder!.readResult(first.resultId!, SID)).toBe('真实完整结果');
  f.release();
  await expect(threshold.mock.results[0]!.value).resolves.toEqual({ ok: true });
  await until(() => f.received().some(text => text.includes('排队首件')) && !jobs.hasPendingNotification(first));
  await h.manager['flushPending'](SID, { allowSpawn: true });
  expect(delegate).not.toHaveBeenCalled();
  expect(jobs.unreadResultIds(SID)).toEqual([first.resultId]);
  expect(f.received().join('').split(first.resultId!)).toHaveLength(2);
  expect(f.received().join('')).not.toContain('<delegate-notification>');
  await until(() => h.manager['runners'].get(SID)?.status === 'idle');
  const later = finish('8');
  await until(() => !jobs.hasPendingNotification(later) && f.received().some(text => text.includes(later.resultId!)));
  expect(delegate).toHaveBeenCalledOnce();
  expect(f.received().join('').match(/<delegate-notification>/g)).toHaveLength(1);
  expect(f.received().join('').split(first.resultId!)).toHaveLength(2);
  await jobs.flushPersist();
  expect(recorder!.readJobs(SID)?.pendingNotifications).toEqual([]);
  await h.close();
});

it('同步工具未返回时阈值排空不按时钟强停', () => {
  const runner = { phase: 'tool-running' as const, toolUseId: 'sync' };
  const state = beginDrain({ ...runner, idle: false }, 0, 'threshold', 60_000);
  expect(advanceDrain(state, { type: 'tick', runner, now: 60_000 })).toEqual(state);
});
