import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EvolveSummary } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IssueStore, type IssueReport, type IssueStoreOptions } from './issues.js';

const DAY = 24 * 60 * 60_000;

let dir: string;
let file: string;
let now: number;
let pushed: EvolveSummary[];
const stores: IssueStore[] = [];

function make(extra: Partial<IssueStoreOptions> = {}): IssueStore {
  const store = new IssueStore({
    file,
    config: () => ({ threshold: 3, archiveDays: 30 }),
    now: () => now,
    onSummary: (s) => pushed.push(s),
    // 故意放过 evolve，验证 IssueStore 自己也会拒绝
    isBuiltinTarget: (t) => t === 'agent:research' || t === 'tool:delegate' || t === 'config:delegate' || t.includes('evolve') || t === 'skill:cosyee:browser',
    ...extra,
  });
  stores.push(store);
  return store;
}

const input = (extra: Partial<IssueReport> = {}): IssueReport => ({
  target: 'agent:research',
  kind: 'slow_call',
  title: '命令运行过慢',
  ...extra,
});

beforeEach(() => {
  vi.useFakeTimers();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-issues-'));
  file = path.join(dir, 'evolve', 'issues.json');
  now = 100 * DAY;
  pushed = [];
});
afterEach(async () => {
  vi.useRealTimers();
  for (const s of stores.splice(0)) await s.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});

const triggers = () => pushed.filter((s) => s.trigger).map((s) => s.trigger);

describe('IssueStore 记录与去重', () => {
  it('同 key 累加次数，标题忽略大小写、数字、路径和空白差异', () => {
    const store = make();
    const a = store.report(input({ title: 'Slow  grep in C:\\repo\\src took 400s', suggestion: '缩小范围' }));
    now += 1000;
    const b = store.report(input({ title: 'slow grep in /home/x/lib took 12s', severe: true }));
    expect(b.id).toBe(a.id);
    expect(b).toMatchObject({ count: 2, severe: true, suggestion: '缩小范围', firstAt: a.firstAt, lastAt: now, status: 'open' });
    // 严重标记取或
    expect(store.report(input({ title: 'slow grep in took s' })).severe).toBe(true);

    store.report(input({ title: 'slow grep in took s', kind: 'stuck' }));
    store.report(input({ title: 'slow grep in took s', target: 'tool:delegate' }));
    expect(store.list()).toHaveLength(3);
  });

  it('只有路径的标题不会并到一起', () => {
    const store = make();
    store.report(input({ title: 'src/a.ts' }));
    store.report(input({ title: 'src/b.ts' }));
    expect(store.list()).toHaveLength(2);
  });

  it('证据只保留最近 5 条', () => {
    const store = make();
    let last;
    for (let i = 0; i < 7; i++) last = store.report(input({ evidence: { at: i, sessionId: 's1', note: `n${i}` } }));
    expect(last!.count).toBe(7);
    expect(last!.evidence.map((e) => e.note)).toEqual(['n2', 'n3', 'n4', 'n5', 'n6']);
  });

  it('拒绝非内置对象、evolve skill 和无效参数', () => {
    const store = make();
    expect(() => store.report(input({ target: 'skill:someone:else' }))).toThrow('内置对象');
    for (const target of ['skill:cosyee:evolve', 'skill:evolve', 'skill:cosyee:skill-evolve']) {
      expect(() => store.report(input({ target }))).toThrow('内置对象');
    }
    expect(() => store.report(input({ kind: 'nope' as never }))).toThrow('类型');
    expect(() => store.report(input({ layer: 'bogus' as never }))).toThrow('层级');
    expect(() => store.report(input({ title: '   ' }))).toThrow('标题');
    expect(store.list()).toEqual([]);
  });

  it('按对象和类型推断层级，支持显式指定及后续上报更新层级', () => {
    const store = make();
    expect(store.report(input({ target: 'tool:delegate', kind: 'invalid_override' })).layer).toBe('schema');
    expect(store.report(input({ kind: 'invalid_override' })).layer).toBe('text');
    expect(store.report(input({ target: 'config:delegate' })).layer).toBe('config');
    expect(store.report(input({ kind: 'orphan' })).layer).toBe('text');
    expect(store.report(input({ target: 'skill:cosyee:browser', layer: 'script' })).layer).toBe('script');
    expect(store.report(input({ target: 'tool:delegate', title: '源码缺陷', layer: 'code' })).layer).toBe('code');

    // 默认落为 text 的问题在显式指定 layer: 'code' 再次上报时更新为 code；再省略 layer 时保持不变
    const first = store.report(input({ target: 'agent:research', title: '解析协议错误' }));
    expect(first.layer).toBe('text');
    const upgraded = store.report(input({ target: 'agent:research', title: '解析协议错误', layer: 'code' }));
    expect(upgraded.id).toBe(first.id);
    expect(upgraded.layer).toBe('code');
    const kept = store.report(input({ target: 'agent:research', title: '解析协议错误' }));
    expect(kept.layer).toBe('code');
  });

  it('已解决和已归档的再次出现时重开，已忽略的只累加', () => {
    const store = make();
    const { id } = store.report(input());
    store.resolveMany([id, 'missing'], 'chg1');
    expect(store.get(id)).toMatchObject({ status: 'resolved', changeId: 'chg1' });
    const reopened = store.report(input());
    expect(reopened).toMatchObject({ id, status: 'open', count: 2 });
    expect(reopened.changeId).toBeUndefined();

    store.setStatus(id, 'archived');
    expect(store.report(input())).toMatchObject({ status: 'open', count: 3 });

    store.setStatus(id, 'ignored');
    pushed.length = 0;
    expect(store.report(input({ severe: true }))).toMatchObject({ status: 'ignored', count: 4 });
    expect(triggers()).toEqual([]);
    expect(store.summary().targets).toEqual([]);
  });

  it('setLayer、list 过滤，返回值是副本', () => {
    const store = make();
    const { id } = store.report(input());
    expect(store.setLayer(id, 'code')?.layer).toBe('code');
    expect(store.setLayer('missing', 'code')).toBeUndefined();
    expect(store.setStatus('missing', 'open')).toBeUndefined();
    store.list()[0]!.count = 99;
    expect(store.get(id)!.count).toBe(1);
    expect(store.list('resolved')).toEqual([]);
    expect(store.list('open')).toHaveLength(1);
  });

  it('resolveWithCommit 标为已解决并记录 fixCommit、校验哈希、持久化并推送 summary，重开时清除 fixCommit', async () => {
    const store = make();
    const a = store.report(input({ title: 'bug A' }));
    const b = store.report(input({ title: 'bug B' }));
    vi.advanceTimersByTime(2000);
    pushed.length = 0;

    // 校验 7-40 位十六进制
    for (const bad of ['', 'abc123', 'g123456', 'a'.repeat(41), 'not-a-hash']) {
      expect(() => store.resolveWithCommit([a.id], bad)).toThrow('提交哈希');
    }

    const hash = 'a1b2c3d4e5f60';
    const resolved = store.resolveWithCommit([a.id, a.id, 'missing', b.id], `  ${hash}  `);
    expect(resolved).toHaveLength(2);
    expect(resolved).toMatchObject([
      { id: a.id, status: 'resolved', fixCommit: hash },
      { id: b.id, status: 'resolved', fixCommit: hash },
    ]);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.targets).toEqual([]);

    // 落盘后可重新读回
    await store.flush();
    expect(make().get(a.id)).toMatchObject({ status: 'resolved', fixCommit: hash });

    // 重开后清除 fixCommit
    expect(store.setStatus(a.id, 'open')?.fixCommit).toBeUndefined();
    const reopened = store.report(input({ title: 'bug B' }));
    expect(reopened).toMatchObject({ id: b.id, status: 'open' });
    expect(reopened.fixCommit).toBeUndefined();
  });
});

describe('IssueStore 归档', () => {
  it('超过期限只出现过 1 次的问题归档，出现多次的保留', () => {
    const store = make();
    const once = store.report(input({ title: 'once' }));
    const twice = store.report(input({ title: 'twice' }));
    store.report(input({ title: 'twice' }));
    now += 30 * DAY;
    expect(store.archiveStale()).toBe(0);
    now += 1;
    expect(store.archiveStale()).toBe(1);
    expect(store.get(once.id)!.status).toBe('archived');
    expect(store.get(twice.id)!.status).toBe('open');
  });

  it('report 时顺带归档，最多每小时一次', () => {
    const store = make();
    const old = store.report(input({ title: 'old' }));
    now += 30 * DAY - 1000;
    store.report(input({ title: 'a' }));
    now += 2000;
    store.report(input({ title: 'b' }));
    expect(store.get(old.id)!.status).toBe('open');
    now += 60 * 60_000;
    store.report(input({ title: 'c' }));
    expect(store.get(old.id)!.status).toBe('archived');
  });

  it('构造时归档且不推送', async () => {
    const first = make();
    const { id } = first.report(input());
    await first.flush();
    now += 31 * DAY;
    pushed.length = 0;
    const store = make();
    expect(store.get(id)!.status).toBe('archived');
    expect(pushed).toEqual([]);
  });

  it('手动重开后重新计归档期限', () => {
    const store = make();
    const { id } = store.report(input());
    now += 31 * DAY;
    store.archiveStale();
    store.setStatus(id, 'open');
    expect(store.archiveStale()).toBe(0);
    now += 31 * DAY;
    expect(store.archiveStale()).toBe(1);
  });
});

describe('IssueStore 汇总与推送', () => {
  it('按对象聚合，新变为 due 时才带 trigger', () => {
    const store = make({
      targetLabel: (t) => `L:${t}`,
      sourceMode: () => true,
      targetInfo: () => ({ upstreamPending: ['delegate/prompts/agents/research.md'], count: 999 }),
    });
    store.report(input({ title: 'a' }));
    store.report(input({ title: 'b' }));
    expect(triggers()).toEqual([]);
    store.report(input({ title: 'a' }));
    expect(triggers()).toEqual(['agent:research']);
    expect(pushed.at(-1)).toMatchObject({
      threshold: 3,
      sourceMode: true,
      due: ['agent:research'],
      targets: [
        { target: 'agent:research', label: 'L:agent:research', count: 3, severe: false, due: true, upstreamPending: ['delegate/prompts/agents/research.md'] },
      ],
    });
    // 已经 due 的对象继续累加不再提醒
    store.report(input({ title: 'a' }));
    expect(triggers()).toHaveLength(1);
  });

  it('出现新的严重问题时带 trigger，同一严重问题重复出现不再带', () => {
    const store = make();
    store.report(input({ target: 'tool:delegate', severe: true }));
    store.report(input({ target: 'tool:delegate', severe: true }));
    expect(triggers()).toEqual(['tool:delegate']);
    // 对象已经 due，另一个严重问题仍然提醒
    store.report(input({ target: 'tool:delegate', kind: 'orphan', severe: true }));
    expect(triggers()).toEqual(['tool:delegate', 'tool:delegate']);
  });

  it('静默刷新节流 1 秒，合并成一次且带最新状态', () => {
    const store = make();
    const { id } = store.report(input({ title: 'a' }));
    expect(pushed).toHaveLength(1);
    store.report(input({ title: 'b' }));
    store.setStatus(id, 'ignored');
    expect(pushed).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(pushed).toHaveLength(2);
    expect(pushed[1]!.targets).toMatchObject([{ count: 1 }]);
    expect(pushed[1]!.trigger).toBeUndefined();
    vi.advanceTimersByTime(5000);
    expect(pushed).toHaveLength(2);
  });

  it('summary 在 sourceRepo 有值时写入 sourceRepo，为 null 或缺省时省略', () => {
    const withRepo = make({ sourceMode: () => true, sourceRepo: () => '/repo/src' });
    expect(withRepo.summary().sourceRepo).toBe('/repo/src');

    const withNull = make({ sourceMode: () => false, sourceRepo: () => null });
    expect(withNull.summary().sourceRepo).toBeUndefined();
    expect('sourceRepo' in withNull.summary()).toBe(false);

    const withoutOpt = make();
    expect(withoutOpt.summary().sourceRepo).toBeUndefined();
  });
});

describe('IssueStore 落盘', () => {
  it('防抖写盘，重启后读回，不留临时文件', async () => {
    const store = make();
    store.report(input());
    expect(fs.existsSync(file)).toBe(false);
    vi.advanceTimersByTime(200);
    await store.flush();
    expect(fs.readdirSync(path.dirname(file))).toEqual(['issues.json']);
    expect(make().list()).toEqual(store.list());
  });

  it('flush 立即写入最新内容', async () => {
    const store = make();
    const { id } = store.report(input());
    await store.flush();
    store.setStatus(id, 'ignored');
    await store.flush();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).issues).toMatchObject([{ id, status: 'ignored' }]);
  });

  it('损坏的清单另存一份后从空清单开始', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{broken');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(make().list()).toEqual([]);
    expect(fs.readFileSync(`${file}.corrupt-${now}`, 'utf8')).toBe('{broken');
    warn.mockRestore();
  });
});
