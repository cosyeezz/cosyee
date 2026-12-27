import { expect, it } from 'vitest';
import { occupancy } from './occupancy.js';

const requests = ['send', 'stop', 'retry', 'compact', 'handoff', 'switch-account', 'configure', 'delete'] as const;
const busy = '会话正在执行中，无法重试';
const pending = '会话仍有待处理任务、排队消息或未确认投递，无法永久删除';
const quota = '会话正在压缩并切回原账号';
const purge = '会话正在永久删除';
const fork = '会话正在分支';
const unknown = '有投递或绑定尚未确认';
const cases = [
  ['turn', 'allow', 'allow', busy, 'allow', 'wait', 'wait', 'allow', pending],
  ['compact', 'wait', 'allow', busy, '已有压缩进行中', 'wait', '请先处理当前压缩请求，再切换账号', '已有压缩进行中', pending],
  ['quota-compact', 'wait', 'allow', busy, '正在额度压缩，暂时无法手动压缩', 'wait', quota, quota, pending],
  ['handoff', 'wait', 'allow', busy, '会话正在交接，暂时无法压缩', 'join', '会话正在交接', '会话正在交接', pending],
  ['switch-account', 'wait', 'allow', '会话正在切换账号', '会话正在换号，暂时无法压缩', 'wait', '该会话正在切换账号', '会话正在切换账号', pending],
  ['drain', 'wait', 'allow', '服务正在关闭', '会话正在排空，暂时无法压缩', 'wait', '会话正在等待重启', '会话正在等待重启', pending],
  ['replace', 'wait', 'allow', 'wait', 'wait', 'wait', '会话正在更换进程，暂时无法切换账号', 'wait', pending],
  ['purge', purge, 'allow', purge, purge, purge, purge, purge, purge],
  [{ exclusive: '分支' }, 'wait', 'allow', fork, fork, fork, fork, fork, pending],
  ['unknown', 'wait', 'allow', '上一条消息可能没有送达，请选择重新发送或放弃', unknown, '上次投递尚未确认，暂时无法交接',
    '上次投递尚未确认，暂时无法切换账号', unknown, pending],
] as const;

for (const [held, ...row] of cases) {
  it.each(requests.map((request, index) => ({ request, expected: row[index] })))(
    `${typeof held === 'string' ? held : held.exclusive} 占用时 $request → $expected`, ({ request, expected }) => {
      expect(occupancy(held, request)).toEqual(['allow', 'join', 'wait'].includes(expected)
        ? { action: expected } : { action: 'reject', error: expected });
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
