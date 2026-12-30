import { expect, it } from 'vitest';
import type { SessionCommand, Trigger } from '../types.js';
import { createCoordinator } from './index.js';
import { occupancy } from './occupancy.js';
import { Drains, type DrainPorts } from './drain.js';

function withFlow(extra: Partial<ReturnType<DrainPorts['flow']>>, turn = true) {
  return new Drains({ runners: new Map(turn ? [['s', { status: 'running' }]] : []),
    flow: () => ({ switching: false, handoff: false, quota: false, compact: false, paused: false, ...extra }),
  } as unknown as DrainPorts, () => {});
}

it('换号+整轮：同目标并入优先于等待，run 拒绝优先于并入，普通换号允许配置', () => {
  const d = withFlow({ switching: true, replacing: Promise.resolve() });
  expect(d.occupants('s')).toEqual(['switch-account', 'turn']);
  expect(d.admit('s', 'switch-account', { sameTarget: true })).toEqual({ action: 'join' });
  expect(d.admit('s', 'switch-account', { sameTarget: true, run: true })).toEqual({ action: 'reject', error: '会话正在执行中，无法直接执行' });
  expect(d.admit('s', 'configure')).toEqual({ action: 'allow' });
  expect(d.admit('s', 'retry')).toEqual({ action: 'reject', error: '会话正在切换账号' });
});
it('交接+整轮：交接并入，内部换号不另算', () => {
  const d = withFlow({ handoff: true, switching: true, internalSwitch: true });
  expect(d.occupants('s')).toEqual(['handoff', 'turn']);
  expect(d.admit('s', 'handoff')).toEqual({ action: 'join' });
  expect(d.admit('s', 'compact')).toEqual({ action: 'reject', error: '会话正在交接，暂时无法压缩' });
});
it('冷交接尚未接管时仍占用会话，普通发送等待', () => {
  const d = withFlow({ coldHandoff: () => true }, false);
  expect(d.occupants('s')).toEqual(['handoff']);
  expect(d.admit('s', 'send')).toEqual({ action: 'wait' });
});
it('额度压缩+换号：借号和压缩只算额度占用', () => {
  const d = withFlow({ quota: true, compact: true, switching: true, internalSwitch: true }, false);
  expect(d.occupants('s')).toEqual(['quota-compact']);
  expect(d.admit('s', 'configure')).toEqual({ action: 'reject', error: '会话正在压缩并切回原账号' });
  expect(d.admit('s', 'send')).toEqual({ action: 'wait' });
});
it('独占+换号：独占文案优先，发送等待，永久删除优先拒绝', () => {
  const d = withFlow({ exclusive: '回退', switching: true }, false);
  expect(d.admit('s', 'switch-account')).toEqual({ action: 'reject', error: '会话正在回退' });
  expect(d.admit('s', 'send')).toEqual({ action: 'wait' });
  expect(withFlow({ exclusive: '回退', purge: true }).admit('s', 'send')).toEqual({ action: 'reject', error: '会话正在永久删除' });
});
it('投递不明+整轮：交接拒绝优先于等待，重试取整轮文案', () => {
  const d = withFlow({ unknown: () => true });
  expect(d.admit('s', 'handoff')).toEqual({ action: 'reject', error: '上次投递尚未确认，暂时无法交接' });
  expect(d.admit('s', 'retry')).toEqual({ action: 'reject', error: '会话正在执行中，无法重试' });
  expect(d.admit('s', 'send')).toEqual({ action: 'wait' });
});

const requests = ['send', 'stop', 'retry', 'compact', 'handoff', 'switch-account', 'configure', 'delete'] as const;
const busy = '会话正在执行中，无法重试';
const pending = '会话仍有待处理任务、排队消息或未确认投递，无法永久删除';
const quota = '会话正在压缩并切回原账号';
const purge = '会话正在永久删除';
const fork = '会话正在分支';
const unknown = '有投递或绑定尚未确认';
const cases = [
  ['turn', 'allow', 'allow', busy, 'allow', 'wait', 'wait', 'allow', pending],
  ['native-compact', 'allow', 'allow', 'allow', '已有压缩进行中', 'wait', 'wait', 'allow', pending],
  ['compact', 'wait', 'allow', busy, '已有压缩进行中', 'wait', '请先处理当前压缩请求，再切换账号', 'allow', pending],
  ['quota-compact', 'wait', 'allow', busy, '正在额度压缩，暂时无法手动压缩', 'wait', quota, quota, pending],
  ['handoff', 'wait', 'allow', busy, '会话正在交接，暂时无法压缩', 'join', '会话正在交接', 'allow', pending],
  ['switch-account', 'wait', 'allow', '会话正在切换账号', '会话正在换号，暂时无法压缩', 'wait', '该会话正在切换账号', 'allow', pending],
  ['drain', 'wait', 'allow', '服务正在关闭', '会话正在排空，暂时无法压缩', 'wait', '会话正在等待重启', 'allow', pending],
  ['replace', 'wait', 'allow', 'wait', 'wait', 'wait', '会话正在更换进程，暂时无法切换账号', 'allow', pending],
  ['purge', purge, 'allow', purge, purge, purge, purge, purge, purge],
  [{ exclusive: '分支' }, 'wait', 'allow', fork, fork, fork, fork, 'allow', pending],
  ['unknown', 'wait', 'allow', '上一条消息可能没有送达，请选择重新发送或放弃', unknown, '上次投递尚未确认，暂时无法交接',
    '上次投递尚未确认，暂时无法切换账号', 'allow', pending],
] as const;

for (const [held, ...row] of cases) {
  it.each(requests.map((request, index) => ({ request, expected: row[index] })))(
    `${typeof held === 'string' ? held : held.exclusive} 占用时 $request → $expected`, ({ request, expected }) => {
      expect(occupancy(held, request)).toEqual(['allow', 'join', 'wait'].includes(expected)
        ? { action: expected } : { action: 'reject', error: expected });
    });
}

it.each([
  ['turn', 'allow'], ['compact', '已有压缩进行中'], ['native-compact', '已有压缩进行中'], ['quota-compact', quota], ['handoff', '会话正在交接'],
  ['switch-account', '会话正在切换账号'], ['drain', '会话正在等待重启'], ['replace', 'wait'],
  ['purge', purge], [{ exclusive: '分支' }, fork], ['unknown', unknown],
] as const)('独占操作保留原准入：%j → %s', (held, expected) => {
  expect(occupancy(held, 'configure', { exclusiveOperation: true })).toEqual(expected === 'allow' || expected === 'wait'
    ? { action: expected } : { action: 'reject', error: expected });
});

// 命令层：用占用表的独立预期核对分派和错误翻译。等待只限制开轮，不等于拒收。
const commands = [
  { sessionId: 's', type: 'send', message: { messageId: 'm', text: '消息', mode: 'later' } },
  { sessionId: 's', type: 'stop', messageId: 'm' },
  { sessionId: 's', type: 'configure', config: { effort: 'low' } },
  { sessionId: 's', type: 'compact' },
  { sessionId: 's', type: 'switch-account', account: 'a' },
] satisfies SessionCommand[];
const sources: Trigger[] = [{ by: 'user' }, { by: 'tool', sessionId: 'from' }, { by: 'schedule', jobId: 'job' },
  { by: 'peer', machine: 'remote' }, { by: 'system', reason: 'notification' },
  { by: 'system', reason: 'delegate-result' }, { by: 'system', reason: 'restart' }];
const states = [
  ['草稿', null], ['空闲未启动', null], ['空闲', null], ['运行', 'turn'], ['等用户', 'turn'], ['等重试', null],
  ['等环境', null], ['压缩', 'compact'], ['额度借号压缩', 'quota-compact'], ['交接', 'handoff'], ['换号', 'switch-account'],
  ['排空', 'drain'], ['换进程', 'replace'], ['投递不明', 'unknown'], ['绑定暂扣', null], ['已关闭', null],
] as const;
for (const [name, held] of states) {
  it.each(commands)(`${name}：$type 不按触发方改变准入或错误`, async cmd => {
    const check = (request: typeof requests[number]) => {
      const decision = c.admit('s', request);
      if (decision.action === 'reject') throw new Error(decision.error);
    };
    const c = createCoordinator({
      runners: new Map(held === 'turn' ? [['s', { status: 'running', phase: name === '等用户' ? 'waiting-user' : 'running' }]] : []),
      flow: () => ({ compact: held === 'compact', quota: held === 'quota-compact', handoff: held === 'handoff',
        switching: held === 'switch-account', replacing: held === 'replace', unknown: () => held === 'unknown' }),
      mailbox: () => undefined, recovery: {}, retry: {},
      send: async () => check('send'), stop: async () => { check('stop'); return 'ended'; },
      manual: async () => check('compact'), switches: { start: async () => { check('switch-account'); return { ok: true }; } },
      config: { read: () => ({ model: 'sonnet' }), engine: () => 'claude', models: () => undefined,
        guard: () => () => true, live: () => undefined, save: () => {} },
    } as never);
    if (held === 'drain') c.setHoldForRestart(true);
    expect(c.occupants('s')).toEqual(held ? [held] : []);
    if (name === '已关闭') c.dispose();
    const row = cases.find(([key]) => key === held);
    const value = row?.[requests.indexOf(cmd.type) + 1] ?? 'allow';
    const error = name === '已关闭' ? '会话已关闭' : value === 'allow' || value === 'wait' ? undefined : value;
    for (const trigger of sources) {
      const result = await c.run(cmd, trigger);
      expect(result).toMatchObject(error ? { status: 'failed', code: 409, error } : { status: 'done' });
      if (name === '已关闭' && cmd.type === 'send') {
        await expect(c.run(cmd, trigger, { cwd: '/project' })).rejects.toThrow('会话已关闭');
      }
    }
    c.dispose();
  });
}

it('同目标换号共用结果', () => {
  expect(occupancy('switch-account', 'switch-account', { sameTarget: true })).toEqual({ action: 'join' });
});

it.each(['turn', 'compact', 'quota-compact', 'handoff', 'switch-account', 'drain', 'replace'] as const)(
  '%s 期间额度借号压缩另有空闲前提', held => {
    expect(occupancy(held, 'compact', { quota: true })).toEqual({ action: 'reject', error: '会话正在执行中，无法压缩' });
  });

it('换号并直接执行不能等当前轮结束', () => {
  expect(occupancy('turn', 'switch-account', { run: true })).toEqual({ action: 'reject', error: '会话正在执行中，无法直接执行' });
});

it('独占文案使用当前操作名', () => {
  expect(occupancy({ exclusive: '回退' }, 'retry')).toEqual({ action: 'reject', error: '会话正在回退' });
});
