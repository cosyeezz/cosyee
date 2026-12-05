import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EvolveIssue, HelloEvent, JobRecord, ToolCallRecord } from '@cosyee/shared';
import { callFile, computeMetrics, frontmatterPaths, pathCovers } from './metrics.js';

const DAY = 86_400_000;
const MIN = 60_000;
const NOW = 1000 * DAY;
const ROOT = path.resolve('/repo');
const win = process.platform === 'win32';
const lc = (s: string) => (win ? s.toLowerCase() : s);

let seq = 0;
function call(sessionId: string, at: number, tool: string, summary = '', extra: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return { id: `c${seq++}`, sessionId, scope: 'main', tool, summary, startedAt: at, status: 'ok', ...extra } as ToolCallRecord;
}
function ev(sessionId: string | undefined, at: number, cmd: HelloEvent['cmd'], extra: Partial<HelloEvent> = {}): HelloEvent {
  return { wsKey: 'ws', cmd, leaves: [], paths: [], hit: true, at, ...(sessionId ? { sessionId } : {}), ...extra };
}
function job(jobId: string, agent: string, end: number, state: JobRecord['state'], extra: Partial<JobRecord> = {}): JobRecord {
  return { kind: 'job', jobId, sessionId: 's', agent, backend: 'claude', state, startedAt: end - 1000, durationMs: 1000, retries: 0, ...extra };
}
const file = (rel: string) => path.join(ROOT, rel);

describe('路径工具', () => {
  it('callFile 去掉范围后缀并转成相对工作区根的正斜杠路径', () => {
    expect(callFile(`${file('src/a.ts')} [10+20]`, ROOT)).toBe(lc('src/a.ts'));
    expect(callFile('src/b.ts', ROOT)).toBe(lc('src/b.ts'));
    // 不在根下保留绝对路径
    expect(callFile(path.resolve('/other/src/a.ts'), ROOT)).toBe(lc(path.resolve('/other/src/a.ts').replace(/\\/g, '/')));
  });

  it('pathCovers：文件相等、目录前缀、通配符前缀、绝对路径按段后缀', () => {
    expect(pathCovers('src/a.ts', 'src/a.ts')).toBe(true);
    expect(pathCovers('src/ui/', 'src/ui/x.tsx')).toBe(true);
    expect(pathCovers('src/ui', 'src/ui/x.tsx')).toBe(true);
    expect(pathCovers('src/ui', 'src/uix/x.tsx')).toBe(false);
    expect(pathCovers('src/**/*.ts', 'src/deep/a.ts')).toBe(true);
    expect(pathCovers('src/a.ts', '/wt/repo/src/a.ts')).toBe(true);
    expect(pathCovers('src/a.ts', '/wt/repo/src/b.ts')).toBe(false);
    expect(pathCovers('', 'src/a.ts')).toBe(false);
  });

  it('frontmatterPaths 只读 paths 列表', () => {
    expect(frontmatterPaths('---\npaths:\n  - a.ts\n  - "b/"\ntitle: x\n---\n正文')).toEqual(['a.ts', 'b/']);
    expect(frontmatterPaths('---\r\ntitle: x\r\n---\r\n')).toEqual([]);
    expect(frontmatterPaths('没有 frontmatter')).toEqual([]);
  });
});

describe('computeMetrics：hello', () => {
  const t0 = NOW - DAY;
  const calls: ToolCallRecord[] = [
    // s1：先 hello，读叶子后 5 分钟读了 paths 内的文件，之后检索 1 次再改文件
    call('s1', t0 + 5 * MIN, 'Read', `${file('src/a.ts')} [1-50]`),
    call('s1', t0 + 6 * MIN, 'Grep', 'foo'),
    call('s1', t0 + 7 * MIN, 'Edit', file('src/a.ts')),
    // s2：没用 hello，检索 3 次后改文件
    call('s2', t0, 'Grep', 'x'),
    call('s2', t0 + MIN, 'Glob', '*.ts'),
    call('s2', t0 + 2 * MIN, 'Read', file('src/c.ts')),
    call('s2', t0 + 3 * MIN, 'Write', file('src/c.ts')),
    // s3：读叶子后打开的文件不在 paths 里；且在下一个 hello 事件之后才打开 paths 内文件（不算）
    call('s3', t0 + 2 * MIN, 'Read', file('other/z.ts')),
    call('s3', t0 + 20 * MIN, 'Read', file('src/a.ts')),
  ];
  const events: HelloEvent[] = [
    ev('s1', t0, 'root'),
    ev('s1', t0 + MIN, 'read', { leaves: ['d/a.md'], paths: ['src/'] }),
    ev('s3', t0 + MIN, 'read', { leaves: ['d/a.md'], paths: ['src/'] }),
    ev('s3', t0 + 10 * MIN, 'open'),
    // 早于 7 天、晚于 30 天窗口起点
    ev('s4', NOW - 10 * DAY, 'root'),
  ];
  const sessionWs: Record<string, string> = { s1: 'ws', s2: 'ws', s3: 'ws' };
  const base = {
    now: NOW,
    calls,
    jobs: [],
    helloEvents: events,
    issues: [
      { target: 'hello:ws', point: 'hello.miss', hits: [NOW - DAY], lastAt: NOW - DAY } as unknown as EvolveIssue,
      { target: 'hello:ws', point: 'hello.miss', hits: [NOW - 9 * DAY, NOW - 8 * DAY], lastAt: NOW - 8 * DAY } as unknown as EvolveIssue,
      // legacy 与别的上报点不进 hello.miss 指标
      { target: 'hello:ws', point: 'legacy', kind: 'kb_miss', hits: [NOW - DAY], lastAt: NOW - DAY } as unknown as EvolveIssue,
      { target: 'hello:ws', point: 'exec_issue', hits: [NOW - DAY], lastAt: NOW - DAY } as unknown as EvolveIssue,
    ],
    workspaces: [{ wsKey: 'ws', name: 'Repo', root: ROOT, staleLeaves: 2 }],
  };

  it('使用率、叶子准确率、改前检索、窗口与未命中', () => {
    const m = computeMetrics({ ...base, wsOfSession: (id) => sessionWs[id] ?? null });
    expect(m.hello).toHaveLength(1);
    const w = m.hello[0]!;
    expect(w).toMatchObject({ wsKey: 'ws', name: 'Repo', staleLeaves: 2, kbMiss: 3, helloOnlySample: false });
    // hello.miss 命中数 / hello 事件数
    expect(w.d7.missRate).toBeCloseTo(1 / 4);
    expect(w.d30.missRate).toBeCloseTo(3 / 5);
    // 30 天：s1 s2 s3 s4 四个会话，先 hello 的是 s1 s3 s4
    expect(w.d30.sessions).toBe(4);
    expect(w.d30.helloFirstSessions).toBe(3);
    expect(w.d30.usageRate).toBeCloseTo(0.75);
    expect(w.d7.sessions).toBe(3);
    expect(w.d7.events).toBe(4);
    expect(w.d30.events).toBe(5);
    // s1 命中；s3 截止在 open 事件之前，只读到 other/z.ts → 不命中
    expect(w.d30.reads).toBe(2);
    expect(w.d30.readHits).toBe(1);
    expect(w.d30.leafAccuracy).toBeCloseTo(0.5);
    // s1 从首个 hello 到 Edit 之间：Read + Grep = 2；s2：3
    expect(w.d30.searchesBeforeEditHello).toBe(2);
    expect(w.d30.searchesBeforeEditNoHello).toBe(3);
  });

  it('拿不到会话目录时只按 hello 事件归属，并标样本偏', () => {
    const m = computeMetrics({ ...base, wsOfSession: null });
    const w = m.hello[0]!;
    expect(w.helloOnlySample).toBe(true);
    // s2 没有 hello 事件，不进样本
    expect(w.d30.sessions).toBe(3);
    expect(w.d30.searchesBeforeEditNoHello).toBeNull();
  });

  it('没有活动的工作区不列出', () => {
    const m = computeMetrics({ ...base, calls: [], helloEvents: [], wsOfSession: null });
    expect(m.hello).toEqual([]);
  });
});

describe('computeMetrics：子代理', () => {
  it('成功率、平均调用、上下文中位数、问题派生比例与窗口', () => {
    const jobs = [
      job('j1', 'impl', NOW - DAY, 'done', { peakContextTokens: 10_000, retries: 1 }),
      job('j2', 'impl', NOW - 2 * DAY, 'error', { peakContextTokens: 30_000 }),
      job('j3', 'impl', NOW - 20 * DAY, 'done', { peakContextTokens: 20_000 }),
      job('j4', 'impl', NOW - 40 * DAY, 'done'),
      job('k1', 'research', NOW - DAY, 'done'),
    ];
    const calls = [
      call('s', NOW - DAY, 'Read', 'a', { scope: 'delegate', jobId: 'j1' }),
      call('s', NOW - DAY, 'Read', 'b', { scope: 'delegate', jobId: 'j1' }),
      call('s', NOW - 2 * DAY, 'Read', 'c', { scope: 'delegate', jobId: 'j2' }),
    ];
    const issues = [
      { target: 'agent:impl', point: 'sys.job_error', hits: [NOW - 2 * DAY], lastAt: NOW - 2 * DAY } as unknown as EvolveIssue,
      { target: 'agent:impl', point: 'sys.redelegated', hits: [NOW - 20 * DAY, NOW - 50 * DAY], lastAt: NOW - 20 * DAY } as unknown as EvolveIssue,
      // 同一 (对象, 上报点) 的另一条记录一并计数；legacy 记录不计
      { target: 'agent:impl', point: 'sys.job_error', hits: [NOW - 3 * DAY], lastAt: NOW - 3 * DAY } as unknown as EvolveIssue,
      { target: 'agent:impl', point: 'legacy', kind: 'job_error', hits: [NOW - DAY], lastAt: NOW - DAY } as unknown as EvolveIssue,
    ];
    const m = computeMetrics({ now: NOW, calls, jobs, helloEvents: [], issues, workspaces: [], wsOfSession: null });
    expect(m.agents.map((a) => a.agent)).toEqual(['impl', 'research']);
    const a = m.agents[0]!;
    expect(a.d30.jobs).toBe(3);
    expect(a.d7.jobs).toBe(2);
    expect(a.d30.successRate).toBeCloseTo(2 / 3);
    expect(a.d7.successRate).toBeCloseTo(0.5);
    expect(a.d30.avgToolCalls).toBeCloseTo(1);
    expect(a.d30.avgRetries).toBeCloseTo(1 / 3);
    expect(a.d30.medianPeakContextTokens).toBe(20_000);
    expect(a.d7.medianPeakContextTokens).toBe(20_000);
    expect(a.d30.jobErrorRate).toBeCloseTo(2 / 3);
    expect(a.d30.redelegatedRate).toBeCloseTo(1 / 3);
    expect(a.d7.redelegatedRate).toBe(0);
    expect(a.d30.outOfScopeRate).toBe(0);
  });
});
