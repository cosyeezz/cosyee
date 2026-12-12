import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolCallRecord } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { anchorFromMonitorCall, commandMatchesPoint, fieldProbes, resolveAnchor, type AnchorDeps } from './anchor.js';

let tmp: string;
let delegatesDir: string;
let now: number;
let logs: string[];
let running: ToolCallRecord[];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-anchor-'));
  delegatesDir = path.join(tmp, 'delegates');
  now = Date.parse('2026-12-05T10:00:00Z');
  logs = [];
  running = [];
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const deps = (extra: Partial<AnchorDeps> = {}): AnchorDeps => ({ running: () => running, delegatesDir, now: () => now, log: (m) => logs.push(m), fullCommand: () => null, ...extra });

const call = (id: string, summary: string, extra: Partial<ToolCallRecord> = {}): ToolCallRecord => ({
  id,
  sessionId: 's1',
  scope: 'main',
  tool: 'Bash',
  summary,
  startedAt: now - 5_000,
  status: 'running',
  ...extra,
});

const REPORT = (what: string) => `cosyee-evolve report --point exec_issue --target tool:delegate --what "${what}" --evidence "x"`;

/** 写委派记录：jobs.json + <toolUseId>.jsonl（tool_use 行带 timestamp） */
function writeDelegate(sid: string, toolUseId: string, conv: string, state: string, uses: Array<{ id: string; command: string; ageMs: number }>, key = 'command'): void {
  const dir = path.join(delegatesDir, sid);
  fs.mkdirSync(dir, { recursive: true });
  const jobsFile = path.join(dir, 'jobs.json');
  const cur = fs.existsSync(jobsFile) ? (JSON.parse(fs.readFileSync(jobsFile, 'utf8')) as { jobs: unknown[] }) : { jobs: [] };
  cur.jobs.push({ conversationId: conv, toolUseId, description: 'd', agent: 'a', background: true, state, startedAt: now - 60_000 });
  fs.writeFileSync(jobsFile, JSON.stringify(cur));
  const lines = uses.map((u) =>
    JSON.stringify({
      timestamp: new Date(now - u.ageMs).toISOString(),
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: u.id, name: 'Bash', input: { [key]: u.command } }] },
    }),
  );
  fs.writeFileSync(path.join(dir, `${toolUseId}.jsonl`), lines.join('\n') + '\n');
}

describe('commandMatchesPoint', () => {
  it('认 report --point <id>，不把前缀相同的点当成命中；hello.miss 另认 cosyee-hello miss', () => {
    expect(commandMatchesPoint('cosyee-evolve report --point exec_issue --what x', 'exec_issue')).toBe(true);
    expect(commandMatchesPoint('/a/bin/cosyee-evolve report --point=exec_issue2 --what x', 'exec_issue')).toBe(false);
    expect(commandMatchesPoint('cosyee-evolve list --point exec_issue', 'exec_issue')).toBe(false);
    expect(commandMatchesPoint('node "C:/a b/bin/cosyee-hello.mjs" miss --query q', 'hello.miss')).toBe(true);
    expect(commandMatchesPoint('C:/x/bin/cosyee-hello miss --query "q"', 'hello.miss')).toBe(true);
    expect(commandMatchesPoint('cosyee-evolve report --point hello.miss --query q', 'hello.miss')).toBe(true);
    expect(commandMatchesPoint('cosyee-hello read a/b', 'hello.miss')).toBe(false);
  });
  it('字段指纹遇引号截断，太短的忽略', () => {
    expect(fieldProbes({ a: 'abc', b: 'hello "world" more' })).toEqual(['hello']);
  });
});

describe('主会话（monitor）', () => {
  it('进行中调用唯一命中 → 绑定 tool_use_id', () => {
    running = [call('toolu_1', REPORT('文档与实际不符')), call('toolu_0', 'ls -la')];
    const a = resolveAnchor({ point: 'exec_issue', fields: { what: '文档与实际不符' }, sessionId: 's1' }, deps());
    expect(a).toEqual({ sessionId: 's1', toolUseId: 'toolu_1', source: 'monitor' });
  });
  it('超出时间窗口、其它会话、委派调用都不算', () => {
    running = [call('t_old', REPORT('A'), { startedAt: now - 300_000 }), call('t_other', REPORT('A'), { sessionId: 's2' }), call('t_del', REPORT('A'), { scope: 'delegate' })];
    expect(resolveAnchor({ point: 'exec_issue', fields: { what: 'A说明文字' }, sessionId: 's1' }, deps())).toBeUndefined();
  });
  it('同会话多条命中时用字段值区分；仍无法区分则不绑定', () => {
    running = [call('t1', REPORT('第一个问题的描述')), call('t2', REPORT('第二个问题的描述'))];
    expect(resolveAnchor({ point: 'exec_issue', fields: { what: '第二个问题的描述' }, sessionId: 's1' }, deps())?.toolUseId).toBe('t2');
    running = [call('t1', REPORT('同样的描述文字')), call('t2', REPORT('同样的描述文字'))];
    expect(resolveAnchor({ point: 'exec_issue', fields: { what: '同样的描述文字' }, sessionId: 's1' }, deps())).toBeUndefined();
    expect(logs.some((l) => l.includes('不绑定'))).toBe(true);
  });
  it('summary 截断后用 Claude 原始记录里的完整命令核对', () => {
    const long = 'x'.repeat(300);
    running = [call('t1', `cosyee-evolve report --point exec_issue ${long}`), call('t2', `cosyee-evolve report --point exec_issue ${long}`)];
    const a = resolveAnchor({ point: 'exec_issue', fields: { what: '尾部才有的描述内容' }, sessionId: 's1' }, deps({ fullCommand: (_s, id) => (id === 't2' ? `${long} --what "尾部才有的描述内容"` : `${long} --what "别的"`) }));
    expect(a?.toolUseId).toBe('t2');
  });
  it('hello miss 转发命令也能认', () => {
    running = [call('t1', 'C:/x/bin/cosyee-hello miss --query "怎么找 X 模块" --walked a')];
    expect(resolveAnchor({ point: 'hello.miss', fields: { query: '怎么找 X 模块' }, sessionId: 's1' }, deps())?.toolUseId).toBe('t1');
  });
});

describe('委派（有 taskId）', () => {
  it('taskId → 委派记录，取最近一条匹配的 tool_use；不同后端的命令键都能认', () => {
    writeDelegate('s1', 'tu_a', 'conv_a', 'running', [
      { id: 'agy_tu_a_1', command: REPORT('老的一条描述文字'), ageMs: 90_000 },
      { id: 'agy_tu_a_2', command: REPORT('老的一条描述文字'), ageMs: 10_000 },
      { id: 'agy_tu_a_3', command: 'ls', ageMs: 5_000 },
    ], 'CommandLine');
    const a = resolveAnchor({ point: 'exec_issue', fields: { what: '老的一条描述文字' }, sessionId: 's1', taskId: 'conv_a' }, deps());
    expect(a).toEqual({ sessionId: 's1', taskId: 'conv_a', toolUseId: 'agy_tu_a_2', source: 'delegate' });
  });
  it('超出时间窗口或字段值对不上 → 无定位点', () => {
    writeDelegate('s1', 'tu_a', 'conv_a', 'running', [{ id: 'u1', command: REPORT('描述甲乙丙丁'), ageMs: 200_000 }]);
    expect(resolveAnchor({ point: 'exec_issue', fields: { what: '描述甲乙丙丁' }, sessionId: 's1', taskId: 'conv_a' }, deps())).toBeUndefined();
    writeDelegate('s1', 'tu_b', 'conv_b', 'running', [{ id: 'u2', command: REPORT('描述甲乙丙丁'), ageMs: 5_000 }]);
    expect(resolveAnchor({ point: 'exec_issue', fields: { what: '完全不同的内容' }, sessionId: 's1', taskId: 'conv_b' }, deps())).toBeUndefined();
  });
  it('没有 sessionId 时遍历父会话目录找任务', () => {
    writeDelegate('s9', 'tu_z', 'conv_z', 'running', [{ id: 'u1', command: REPORT('某个描述文字'), ageMs: 3_000 }]);
    expect(resolveAnchor({ point: 'exec_issue', fields: { what: '某个描述文字' }, taskId: 'conv_z' }, deps())?.sessionId).toBe('s9');
  });
});

describe('acp 兜底（无 taskId）', () => {
  it('两个并行任务各自上报：字段值不同 → 各自绑到自己的调用', () => {
    writeDelegate('s1', 'tu_a', 'conv_a', 'running', [{ id: 'ua', command: REPORT('任务甲遇到的问题'), ageMs: 4_000 }]);
    writeDelegate('s1', 'tu_b', 'conv_b', 'running', [{ id: 'ub', command: REPORT('任务乙遇到的问题'), ageMs: 3_000 }]);
    expect(resolveAnchor({ point: 'exec_issue', fields: { what: '任务甲遇到的问题' }, sessionId: 's1' }, deps())).toEqual({ sessionId: 's1', taskId: 'conv_a', toolUseId: 'ua', source: 'delegate' });
    expect(resolveAnchor({ point: 'exec_issue', fields: { what: '任务乙遇到的问题' }, sessionId: 's1' }, deps())?.toolUseId).toBe('ub');
  });
  it('两个并行任务上报了相同内容 → 命中多条，不绑定并记日志', () => {
    writeDelegate('s1', 'tu_a', 'conv_a', 'running', [{ id: 'ua', command: REPORT('完全相同的描述'), ageMs: 4_000 }]);
    writeDelegate('s1', 'tu_b', 'conv_b', 'running', [{ id: 'ub', command: REPORT('完全相同的描述'), ageMs: 3_000 }]);
    expect(resolveAnchor({ point: 'exec_issue', fields: { what: '完全相同的描述' }, sessionId: 's1' }, deps())).toBeUndefined();
    expect(logs.join('\n')).toContain('命中 2 条');
  });
  it('已结束的任务不参与；零命中不绑定', () => {
    writeDelegate('s1', 'tu_a', 'conv_a', 'done', [{ id: 'ua', command: REPORT('已结束任务里的上报'), ageMs: 4_000 }]);
    expect(resolveAnchor({ point: 'exec_issue', fields: { what: '已结束任务里的上报' }, sessionId: 's1' }, deps())).toBeUndefined();
    expect(logs.join('\n')).toContain('命中 0 条');
  });
});

describe('anchorFromMonitorCall', () => {
  it('系统信号直接用 monitor 调用', () => {
    expect(anchorFromMonitorCall({ id: 'j1:c1', sessionId: 's1', jobId: 'j1', conversationId: 'conv1' })).toEqual({ sessionId: 's1', taskId: 'conv1', toolUseId: 'j1:c1', source: 'monitor' });
  });
});
