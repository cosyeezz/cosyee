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
  point: 'sys.slow_call',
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

describe('IssueStore 窗口计数', () => {
  it('count / due 只看 windowDays 内的出现次数，严重问题过了窗口不再 due', () => {
    const store = make({ config: () => ({ threshold: 3, archiveDays: 60, windowDays: 14 }) });
    store.report(input());
    store.report(input());
    now += 15 * DAY;
    store.report(input());
    let t = store.summary().targets.find((x) => x.target === 'agent:research')!;
    expect(t).toMatchObject({ count: 1, due: false });
    expect(store.get(store.list()[0]!.id)!.hits).toHaveLength(3);
    store.report(input());
    store.report(input());
    t = store.summary().targets.find((x) => x.target === 'agent:research')!;
    expect(t).toMatchObject({ count: 3, due: true });

    store.report(input({ title: '严重问题', severe: true, target: 'tool:delegate' }));
    expect(store.summary().due).toContain('tool:delegate');
    now += 15 * DAY;
    expect(store.summary().due).not.toContain('tool:delegate');
  });

  it('hits 只保留最近 200 次；老数据没有 hits 时用 lastAt 补', async () => {
    const store = make();
    let last;
    for (let i = 0; i < 205; i++) last = store.report(input());
    expect(last!.hits).toHaveLength(200);
    expect(last!.count).toBe(205);
    await store.flush();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { issues: Record<string, unknown>[] };
    delete raw.issues[0]!.hits;
    fs.writeFileSync(file, JSON.stringify(raw));
    const reloaded = make();
    expect(reloaded.list()[0]!.hits).toEqual([now]);
  });

  it('老数据里 hello 下「知识库未命中：」的 doc_mismatch 迁成 kb_miss 并重算 key；其它对象不动', async () => {
    const store = make();
    store.report(input({ title: 'a' }));
    store.report(input({ title: 'b' }));
    await store.flush();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: number; issues: Record<string, unknown>[] };
    delete raw.version; // 老文件没有版本号
    const title = '知识库未命中：支付回调';
    Object.assign(raw.issues[0]!, { target: 'hello:ws1', kind: 'doc_mismatch', title, key: `hello:ws1|doc_mismatch|${title}` });
    Object.assign(raw.issues[1]!, { kind: 'doc_mismatch', title, key: `agent:research|doc_mismatch|${title}` });
    fs.writeFileSync(file, JSON.stringify(raw));
    const reloaded = make();
    const hello = reloaded.list().find((i) => i.target === 'hello:ws1')!;
    expect(hello.kind).toBe('kb_miss');
    expect(hello.point).toBe('hello.miss');
    expect(hello.key).toBe('hello:ws1|hello.miss|支付回调');
    const other = reloaded.list().find((i) => i.target === 'agent:research')!;
    expect(other.kind).toBe('doc_mismatch');
    expect(other.point).toBe('legacy');
    expect(other.status).toBe('archived');
  });

  it('resolveMany / resolveWithCommit 只处理 open 和 watching；verifyCommit 失败时拒绝', () => {
    const store = make({ verifyCommit: (h) => h.startsWith('abc') });
    const a = store.report(input({ title: 'a' }));
    const b = store.report(input({ title: 'b' }));
    store.setStatus(b.id, 'ignored');
    expect(store.resolveMany([a.id, b.id], 'chg1').map((i) => i.id)).toEqual([a.id]);
    expect(store.get(b.id)!.status).toBe('ignored');
    const c = store.report(input({ title: 'c' }));
    expect(() => store.resolveWithCommit([c.id], 'def1234')).toThrow('找不到提交');
    expect(store.resolveWithCommit([a.id, c.id], 'abc1234').map((i) => i.id)).toEqual([c.id]);
  });

  it('resolveCondition 把该对象下 open 的问题直接标为已解决', () => {
    const store = make({ isBuiltinTarget: (t) => t === 'agent:research' || t === 'memory:ws1' });
    const m = store.report(input({ target: 'memory:ws1', point: 'exec_issue', title: '收件箱待整理' }));
    const other = store.report(input());
    expect(store.resolveCondition('memory:ws1').map((i) => i.id)).toEqual([m.id]);
    expect(store.get(m.id)!.status).toBe('resolved');
    expect(store.get(other.id)!.status).toBe('open');
  });
});

describe('IssueStore 记录与去重', () => {
  it('同 key 累加次数，标题忽略大小写、数字、目录和空白差异（保留文件名）', () => {
    const store = make();
    const a = store.report(input({ title: 'Slow  grep in C:\\repo\\src\\app.ts took 400s', suggestion: '缩小范围' }));
    now += 1000;
    const b = store.report(input({ title: 'slow grep in /home/x/lib/app.ts took 12s', severe: true }));
    expect(b.id).toBe(a.id);
    expect(b).toMatchObject({ count: 2, severe: true, suggestion: '缩小范围', firstAt: a.firstAt, lastAt: now, status: 'open' });
    // 严重标记取或
    expect(store.report(input({ title: 'slow grep in app.ts took s' })).severe).toBe(true);

    store.report(input({ title: 'slow grep in app.ts took s', point: 'sys.stuck' }));
    store.report(input({ title: 'slow grep in app.ts took s', target: 'tool:delegate' }));
    expect(store.list()).toHaveLength(3);
    // 文件名不同的不合并
    store.report(input({ title: 'slow grep in /home/x/lib/other.ts took 12s' }));
    expect(store.list()).toHaveLength(4);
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
    expect(() => store.report(input({ point: 'nope' }))).toThrow('上报点');
    expect(() => store.report(input({ layer: 'bogus' as never }))).toThrow('层级');
    expect(() => store.report(input({ title: '   ' }))).toThrow('标题');
    expect(store.list()).toEqual([]);
  });

  it('按对象和类型推断层级，支持显式指定及后续上报更新层级', () => {
    const store = make();
    expect(store.report(input({ target: 'tool:delegate', point: 'sys.invalid_override' })).layer).toBe('schema');
    expect(store.report(input({ point: 'sys.invalid_override' })).layer).toBe('text');
    expect(store.report(input({ target: 'config:delegate' })).layer).toBe('config');
    expect(store.report(input({ point: 'sys.orphan' })).layer).toBe('code');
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

  it('验证中 / 已解决 / 已归档的再次出现时重开并记 history，已忽略的只留证据', () => {
    const regressions: [string, string | undefined, number][] = [];
    const store = make({ onRegression: (i, c, at) => regressions.push([i, c, at]) });
    const { id } = store.report(input());
    store.resolveMany([id, 'missing'], 'chg1');
    expect(store.get(id)).toMatchObject({ status: 'verifying', changeId: 'chg1', verifyUntil: now + 7 * DAY });
    const reopened = store.report(input());
    expect(reopened).toMatchObject({ id, status: 'open', count: 2 });
    expect(reopened.changeId).toBeUndefined();
    expect(reopened.verifyUntil).toBeUndefined();
    expect(reopened.history).toEqual([{ at: now, changeId: 'chg1', outcome: 'regressed' }]);
    expect(regressions).toEqual([[id, 'chg1', now]]);

    // 已解决（验证期满后）再出现：记 history，但不算进变更的复发
    store.setStatus(id, 'resolved', 'chg2');
    expect(store.report(input())).toMatchObject({ status: 'open', count: 3 });
    expect(store.get(id)!.history).toHaveLength(2);
    expect(regressions).toHaveLength(1);

    store.setStatus(id, 'archived');
    expect(store.report(input())).toMatchObject({ status: 'open', count: 4 });

    store.setStatus(id, 'ignored');
    pushed.length = 0;
    const ignored = store.report(input({ severe: true, evidence: { at: now, sessionId: 's9', note: 'late' } }));
    expect(ignored).toMatchObject({ status: 'ignored', count: 4, severe: false });
    expect(ignored.evidence.at(-1)?.note).toBe('late');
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

  it('resolveWithCommit 转入验证期并记录 fixCommit、校验哈希、持久化并推送 summary，重开时清除 fixCommit', async () => {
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
      { id: a.id, status: 'verifying', fixCommit: hash },
      { id: b.id, status: 'verifying', fixCommit: hash },
    ]);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.targets).toEqual([]);

    // 落盘后可重新读回
    await store.flush();
    expect(make().get(a.id)).toMatchObject({ status: 'verifying', fixCommit: hash });

    // 重开后清除 fixCommit
    expect(store.setStatus(a.id, 'open')?.fixCommit).toBeUndefined();
    const reopened = store.report(input({ title: 'bug B' }));
    expect(reopened).toMatchObject({ id: b.id, status: 'open' });
    expect(reopened.fixCommit).toBeUndefined();
  });
});

describe('IssueStore 验证期', () => {
  it('验证期满无复发转已解决；期满后定时器未跑到时再出现也不算复发', () => {
    const regressions: string[] = [];
    const store = make({
      config: () => ({ threshold: 3, archiveDays: 30, verifyDays: 3 }),
      onRegression: (i) => regressions.push(i),
    });
    const a = store.report(input({ title: 'A' }));
    const b = store.report(input({ title: 'B' }));
    store.resolveMany([a.id, b.id], 'chg1');
    expect(store.get(a.id)!.verifyUntil).toBe(now + 3 * DAY);
    expect(store.list('verifying')).toHaveLength(2);
    // 验证中不计入待处理
    expect(store.summary().targets).toEqual([]);

    // 到期前一刻跑过一次定时清理，下一次要一小时后才跑
    now += 3 * DAY - 1;
    expect(store.archiveStale()).toBe(0);
    now += 1;
    // a 到期后再出现（定时器还没跑）：按已解决重开，不记变更复发
    expect(store.report(input({ title: 'A' }))).toMatchObject({ status: 'open' });
    expect(regressions).toEqual([]);
    expect(store.get(a.id)!.history).toEqual([{ at: now, changeId: 'chg1', outcome: 'regressed' }]);
    // b 由定时清理转为已解决
    expect(store.archiveStale()).toBe(1);
    expect(store.get(b.id)).toMatchObject({ status: 'resolved', changeId: 'chg1' });
    expect(store.get(b.id)!.verifyUntil).toBeUndefined();
  });

  it('只有 open / watching 的问题能转入验证期', () => {
    const store = make();
    const a = store.report(input({ title: 'A' }));
    store.setStatus(a.id, 'ignored');
    expect(store.resolveMany([a.id], 'chg1')).toEqual([]);
    expect(store.get(a.id)!.status).toBe('ignored');
  });
});

describe('IssueStore 归档', () => {
  it('最近一次出现超过期限的 open 问题归档（不论次数），期内又出现的保留', () => {
    const store = make();
    const stale = store.report(input({ title: 'stale' }));
    store.report(input({ title: 'stale' }));
    const recent = store.report(input({ title: 'recent' }));
    now += 20 * DAY;
    store.report(input({ title: 'recent' }));
    now += 10 * DAY;
    expect(store.archiveStale()).toBe(0);
    now += 1;
    expect(store.archiveStale()).toBe(1);
    expect(store.get(stale.id)!.status).toBe('archived');
    expect(store.get(recent.id)!.status).toBe('open');
  });

  it('对象已下线的问题直接归档', () => {
    let builtin = true;
    const store = make({ isBuiltinTarget: (t) => t === 'agent:research' || (builtin && t === 'agent:ui-build') });
    const gone = store.report(input({ target: 'agent:ui-build' }));
    const kept = store.report(input());
    builtin = false;
    expect(store.archiveStale()).toBe(1);
    expect(store.get(gone.id)!.status).toBe('archived');
    expect(store.get(kept.id)!.status).toBe('open');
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
    store.report(input({ target: 'tool:delegate', point: 'sys.orphan', severe: true }));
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

describe('IssueStore watching 与 triage', () => {
  it('triage 校验失败（不存在 / 非 open / 两组重叠 / 空入参）时抛错且不做部分修改', () => {
    const store = make();
    const openA = store.report(input({ title: 'open A' }));
    const openB = store.report(input({ title: 'open B' }));
    const resolvedC = store.report(input({ title: 'resolved C' }));
    store.setStatus(resolvedC.id, 'resolved');
    vi.advanceTimersByTime(2000);
    pushed.length = 0;

    // 空入参
    expect(() => store.triage({})).toThrow();
    expect(() => store.triage({ codeIds: [], watchIds: [] })).toThrow();

    // 不存在的 id：拒绝且 openA 不被改
    expect(() => store.triage({ codeIds: [openA.id], watchIds: ['iss_missing'] })).toThrow('iss_missing');
    expect(store.get(openA.id)).toMatchObject({ layer: 'text', status: 'open' });

    // 非 open 状态：拒绝且 openB 不被改
    expect(() => store.triage({ codeIds: [openA.id, resolvedC.id], watchIds: [openB.id] })).toThrow(resolvedC.id);
    expect(store.get(openA.id)).toMatchObject({ layer: 'text', status: 'open' });
    expect(store.get(openB.id)).toMatchObject({ status: 'open' });

    // 两组重叠：拒绝且不做修改
    expect(() => store.triage({ codeIds: [openA.id], watchIds: [openA.id] })).toThrow(openA.id);
    expect(store.get(openA.id)).toMatchObject({ layer: 'text', status: 'open' });
    expect(pushed).toEqual([]);
  });

  it('triage 成功：codeIds 转代码层保持 open，watchIds 转 watching 并记 watchBase/watchedAt，一次落盘与推送', async () => {
    const store = make();
    const a = store.report(input({ title: 'bug A' }));
    const b = store.report(input({ title: 'noise B' }));
    store.report(input({ title: 'noise B' })); // count = 2
    vi.advanceTimersByTime(2000);
    pushed.length = 0;
    now += 5000;

    const updated = store.triage({ codeIds: [a.id], watchIds: [b.id] });
    expect(updated).toHaveLength(2);
    expect(updated[0]).toMatchObject({ id: a.id, layer: 'code', status: 'open' });
    expect(updated[1]).toMatchObject({ id: b.id, status: 'watching', watchBase: 2, watchedAt: now });

    // 返回的是副本
    updated[0]!.layer = 'text';
    expect(store.get(a.id)!.layer).toBe('code');

    // 只推送一次，且 watching 不计入 summary
    expect(pushed).toHaveLength(1);
    expect(store.summary().targets).toMatchObject([{ target: 'agent:research', count: 1 }]);
    expect(store.list('watching')).toHaveLength(1);

    // 落盘后可重新读回
    await store.flush();
    expect(make().get(b.id)).toMatchObject({ status: 'watching', watchBase: 2, watchedAt: now });

    // setStatus 离开 watching 时清除 watchBase / watchedAt
    const moved = store.setStatus(b.id, 'ignored')!;
    expect(moved.status).toBe('ignored');
    expect(moved.watchBase).toBeUndefined();
    expect(moved.watchedAt).toBeUndefined();
  });

  it('watching 再出现 1 次仍保持 watching，达到 2 次（WATCH_REOPEN_COUNT）自动重开并带 trigger 推送', () => {
    const store = make({ config: () => ({ threshold: 10, archiveDays: 30 }) });
    const w = store.report(input({ title: 'watch me' }));
    store.triage({ watchIds: [w.id] });
    vi.advanceTimersByTime(2000);
    pushed.length = 0;

    // 第 1 次复现：count=2，差值 1 < 2 → 保持 watching，不计入 summary，不带 trigger
    now += 1000;
    const after1 = store.report(input({ title: 'watch me' }));
    expect(after1).toMatchObject({ id: w.id, status: 'watching', count: 2, watchBase: 1 });
    expect(store.summary().targets).toEqual([]);
    expect(triggers()).toEqual([]);

    // 第 2 次复现：count=3，差值 2 >= 2 → 重开为 open，设置 reopenedAt，清除 watchBase/watchedAt，带 trigger 推送
    now += 1000;
    const after2 = store.report(input({ title: 'watch me' }));
    expect(after2).toMatchObject({ id: w.id, status: 'open', count: 3, reopenedAt: now });
    expect(after2.watchBase).toBeUndefined();
    expect(after2.watchedAt).toBeUndefined();
    expect(triggers()).toEqual(['agent:research']);
  });

  it('watching 收到 severe 上报立即重开并带 trigger 推送', () => {
    const store = make();
    const w = store.report(input({ title: 'watch severe' }));
    store.triage({ watchIds: [w.id] });
    vi.advanceTimersByTime(2000);
    pushed.length = 0;

    now += 1000;
    const reopened = store.report(input({ title: 'watch severe', severe: true }));
    expect(reopened).toMatchObject({ id: w.id, status: 'open', severe: true, count: 2, reopenedAt: now });
    expect(reopened.watchBase).toBeUndefined();
    expect(reopened.watchedAt).toBeUndefined();
    expect(triggers()).toEqual(['agent:research']);
  });

  it('长期未复现的 watching 问题超过 archiveDays 后自动归档并清除 watchBase/watchedAt', () => {
    const store = make();
    const w = store.report(input({ title: 'stale watch' }));
    store.report(input({ title: 'stale watch' })); // count = 2，验证不仅限 count===1
    store.triage({ watchIds: [w.id] });

    now += 30 * DAY;
    expect(store.archiveStale()).toBe(0);
    expect(store.get(w.id)!.status).toBe('watching');

    now += 1;
    expect(store.archiveStale()).toBe(1);
    const archived = store.get(w.id)!;
    expect(archived.status).toBe('archived');
    expect(archived.watchBase).toBeUndefined();
    expect(archived.watchedAt).toBeUndefined();
  });

  it('上次出现已久的问题刚转入观察时，归档期限从转入观察算起', () => {
    const store = make();
    const w = store.report(input({ title: 'old watch' }));
    store.report(input({ title: 'old watch' }));
    now += 40 * DAY;
    store.triage({ watchIds: [w.id] });
    expect(store.archiveStale()).toBe(0);
    expect(store.get(w.id)!.status).toBe('watching');
    now += 30 * DAY + 1;
    expect(store.archiveStale()).toBe(1);
  });
});
