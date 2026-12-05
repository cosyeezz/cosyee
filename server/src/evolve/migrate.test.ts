import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EvolveIssue } from '@cosyee/shared';
import { HelloEventStore } from './helloEvents.js';
import { IssueStore, normalizeTitle } from './issues.js';
import { computeMetrics } from './metrics.js';
import { ISSUES_VERSION, migrateIssues, pointOfOldIssue } from './migrate.js';

const old = (o: Partial<EvolveIssue> & { id: string; target: string; kind: string; title: string }): EvolveIssue =>
  ({
    key: `${o.target}|${o.kind}|${normalizeTitle(o.title)}`,
    layer: 'text',
    severe: false,
    count: 1,
    firstAt: 100,
    lastAt: 200,
    status: 'open',
    evidence: [],
    ...o,
  }) as unknown as EvolveIssue;

describe('pointOfOldIssue / migrateIssues', () => {
  it('按旧 kind 映射到新点', () => {
    expect(pointOfOldIssue({ kind: 'slow_call', target: 'tool:bash' })).toBe('sys.slow_call');
    expect(pointOfOldIssue({ kind: 'kb_miss', target: 'hello:abc' })).toBe('hello.miss');
    expect(pointOfOldIssue({ kind: 'other', target: 'agent:x', source: 'scan' })).toBe('sys.memory_backlog');
    expect(pointOfOldIssue({ kind: 'other', target: 'agent:x', source: 'scan' })).toBe('sys.memory_backlog');
    expect(pointOfOldIssue({ kind: 'other', target: 'agent:x', source: 'report' })).toBe('legacy');
    expect(pointOfOldIssue({ kind: 'doc_mismatch', target: 'agent:x' })).toBe('legacy');
  });

  it('旧自由上报进 legacy 并保留原状态；总数不变', () => {
    const r = migrateIssues(
      [
        old({ id: '1', target: 'agent:a', kind: 'doc_mismatch', title: '提示不清', status: 'resolved' }),
        old({ id: '2', target: 'tool:bash', kind: 'slow_call', title: '慢', status: 'open' }),
        old({ id: '3', target: 'agent:a', kind: 'other', title: '记忆积压', source: 'scan' as never }),
      ],
      normalizeTitle,
    );
    expect(r.merged).toBe(0);
    expect(r.issues).toHaveLength(3);
    const legacy = r.issues.find((i) => i.id === '1')!;
    expect(legacy.point).toBe('legacy');
    expect(legacy.status).toBe('archived');
    expect(legacy.legacyStatus).toBe('resolved');
    expect(r.issues.find((i) => i.id === '2')!.key).toBe(`tool:bash|sys.slow_call|${normalizeTitle('慢')}`);
    expect(r.issues.find((i) => i.id === '3')!.point).toBe('sys.memory_backlog');
    expect(r.counts).toEqual({ legacy: 1, 'sys.slow_call': 1, 'sys.memory_backlog': 1 });
  });

  it('新 key 冲突时合并：次数相加、保留更活跃的状态，新条数 + 合并数 = 旧条数', () => {
    const r = migrateIssues(
      [
        old({ id: '1', target: 'hello:w', kind: 'kb_miss', title: '知识库未命中：登录', count: 2, status: 'resolved', evidence: [{ at: 1, note: 'a' } as never] }),
        old({ id: '2', target: 'hello:w', kind: 'doc_mismatch', title: '知识库未命中：登录', count: 3, status: 'open', evidence: [{ at: 2, note: 'b' } as never] }),
        old({ id: '3', target: 'hello:w', kind: 'kb_miss', title: '知识库未命中：支付', count: 1 }),
      ],
      normalizeTitle,
    );
    expect(r.merged).toBe(1);
    expect(r.issues.length + r.merged).toBe(3);
    const login = r.issues.find((i) => i.point === 'hello.miss' && i.count === 5)!;
    expect(login.status).toBe('open');
    expect(login.evidence).toHaveLength(2);
    expect(r.log.length).toBeGreaterThan(0);
  });
});

describe('IssueStore 加载旧文件', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-migrate-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('版本低于 2：先写 .bak-<ts> 备份再迁移并写回 version 2；legacy 记录仍可列出且不计入指标', async () => {
    const file = path.join(dir, 'issues.json');
    const legacy = old({ id: 'L', target: 'agent:a', kind: 'doc_mismatch', title: '旧问题' });
    const miss = old({ id: 'M', target: 'hello:w', kind: 'kb_miss', title: '知识库未命中：x' });
    const original = JSON.stringify({ issues: [legacy, miss] });
    fs.writeFileSync(file, original);
    const store = new IssueStore({ file, config: () => ({ threshold: 3, archiveDays: 30 }), isBuiltinTarget: () => true });
    await store.flush();
    const baks = fs.readdirSync(dir).filter((f) => f.startsWith('issues.json.bak-'));
    expect(baks).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, baks[0]), 'utf8')).toBe(original);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved.version).toBe(ISSUES_VERSION);
    expect(saved.issues).toHaveLength(2);
    const all = store.list();
    expect(all.find((i) => i.id === 'L')).toMatchObject({ point: 'legacy', status: 'archived', legacyStatus: 'open' });
    // legacy 不计入 hello 未命中等指标
    const m = computeMetrics({ now: Date.now(), calls: [], jobs: [], helloEvents: [], issues: all, workspaces: [], wsOfSession: null });
    expect(JSON.stringify(m)).not.toContain('旧问题');
  });
});

describe('helloEvents：点命中 + 使用次数', () => {
  it('appendHit 与 countsSince；旧格式（无 point 的使用行）算 hello.use', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-hits-'));
    try {
      fs.writeFileSync(path.join(d, 'hello-events.jsonl'), `${JSON.stringify({ at: 1000, wsKey: 'w', cmd: 'read', leaves: [], paths: [], hit: true })}\n`);
      const s = new HelloEventStore(d, () => 2000);
      s.appendHit({ point: 'hello.miss', target: 'hello:w' });
      s.appendHit({ point: 'hello.miss', target: 'hello:w' });
      s.append({ wsKey: 'w', cmd: 'read', leaves: [], paths: [], hit: true } as never);
      expect(s.countsSince(0)).toEqual({ 'hello.miss': { hits: 2, uses: 0 }, 'hello.use': { hits: 0, uses: 2 } });
      expect(s.countsSince(1500)['hello.use']).toEqual({ hits: 0, uses: 1 });
      expect(s.since(0)).toHaveLength(2);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
