// 会话往来面板预览：打开 /?dev=session-talk。演示本会话与两个会话（一个本机、一个其他机器）的 session_send 收发。
import { useMemo } from 'react';
import type { SessionSummary, Turn } from '@cosyee/shared';
import { buildSessionMsgFooter } from '@cosyee/shared';
import '../styles/tokens.css';
import '../ui/flow/flow.css';
import { FlowMetaContext, defaultSkillLoader, type FlowMeta } from '../ui/flow/flowContext';
import { SessionDock } from '../ui/flow/SessionDock';

const A = '0b75c240-32e1-4a9c-8bea-6150cc903105';
const B = '7c1f9e22-8a4d-4c3b-9f10-2d6e5b4a3c21';
const T0 = new Date(2026, 11, 4, 9, 12).getTime();
const MIN = 60_000;

let seq = 0;
function send(to: string, message: string, opts: { machine?: string; mode?: 'steer' | 'queue'; result?: 'ok' | 'error' | 'none'; error?: string } = {}) {
  const id = `toolu_demo_${++seq}`;
  const res = opts.result ?? 'ok';
  return {
    kind: 'tool' as const,
    id,
    name: 'mcp__cosyee__session_send',
    input: { session_id: to, message, ...(opts.machine ? { machine: opts.machine } : {}), ...(opts.mode ? { mode: opts.mode } : {}) },
    summary: 'session_send',
    ...(res === 'none'
      ? {}
      : { result: res === 'ok' ? { content: `消息 id：9f${seq}a1c2-0000-4000-8000-00000000000${seq}`, isError: false } : { content: opts.error ?? '目标会话不存在', isError: true } }),
  };
}

function turn(id: string, at: number, userText: string, steps: Turn['steps'], status: Turn['status'] = 'done'): Turn {
  return { id, userText, attachments: [], status, statusText: '', steps, answer: '', subagents: [], skills: [], startedAt: at, ...(status === 'done' ? { endedAt: at + MIN } : {}) } as Turn;
}

const fromA = (body: string) => `${body}\n\n${buildSessionMsgFooter({ title: 'Session send 控制代理并发', machine: 'home-server', sessionId: A })}`;
const fromB = (body: string) => `${body}\n\n${buildSessionMsgFooter({ title: '日志采集管线排查', machine: 'office-pc', sessionId: B })}`;

const LONG = Array.from({ length: 16 }, (_, i) => `${i + 1}. 第 ${i + 1} 步：检查 \`collector-${i}\` 的输出并记录结果。`).join('\n');

const TURNS: Turn[] = [
  turn('t0', T0, '帮我在会话流里加一块会话往来记录', [
    send(A, '我这边开始改会话流底部的活动区，预计 20 分钟。你那边先别动 `SessionDock.tsx`。'),
    send(B, '日志管线那边的 collector 配置改好了吗？我需要 **端口号** 和 tag 名。', { machine: 'office-pc', mode: 'queue' }),
  ]),
  turn('t1', T0 + 3 * MIN, fromA('收到。本机当前限制最多 3 个主会话同时执行，你现在没有名额，请先暂停。'), [], 'done'),
  turn('t2', T0 + 4 * MIN, fromB(`配置改好了，端口 \`24224\`，tag 是 \`app.*\`。排查步骤如下：\n\n${LONG}`), [
    send(B, '好的，谢谢！我按这个接上。', { machine: 'office-pc' }),
  ]),
  turn('t3', T0 + 40 * MIN, fromA('名额空出来了，你现在可以继续执行。做完之后通知我。'), [
    send('5d2a0c11-0000-4000-8000-000000000001', '请帮忙看看这个报错', { result: 'error', error: '目标会话不存在：5d2a0c11-0000-4000-8000-000000000001' }),
    send(A, '已完成：会话流底部新增「会话往来」面板。', { result: 'none' }),
  ], 'running'),
];

const SESSIONS: Record<string, SessionSummary> = {
  [A]: { phase: 'idle', id: A, title: 'Session send 控制代理并发' } as SessionSummary,
};

export default function SessionTalkDev() {
  const meta = useMemo<FlowMeta>(
    () => ({ mcpServers: [], loadSkill: defaultSkillLoader, findSession: (id) => SESSIONS[id], onJumpSession: (id) => console.log('jump', id) }),
    [],
  );
  return (
    <FlowMetaContext.Provider value={meta}>
      <div id="talk-demo" style={{ maxWidth: 760, margin: '0 auto', padding: 24, background: 'var(--bg)', color: 'var(--text)', minHeight: '100vh' }}>
        <SessionDock turns={TURNS} sessionKey="talk-demo" />
      </div>
    </FlowMetaContext.Provider>
  );
}
