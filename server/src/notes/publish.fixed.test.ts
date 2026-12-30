// 不模拟文件能力：验证真实 NotesStore 固定路径入口。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NotesStore, type NotesRequest } from './store.js';
import { publishedFixture } from './publishedFixture.js';
import { sealPublication } from './publish.js';

const request: NotesRequest = {
  sessionId: 'S1', turnId: 'T1', bindingId: 'B1', generation: 1, contextRef: 'point-1', requestId: 'R1', attemptId: 'A1',
};
const allow = (r: NotesRequest) => r.generation === 1 && r.contextRef === 'point-1';
const core = { lines: [{ text: 'AB', refs: [{ id: '1' }] }], details: [], gaps: [] };
let root: string;
let dir: string;
let store: NotesStore;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-notes-fixed-'));
  store = new NotesStore(root);
  dir = store.prepare('S1').dir;
  await publishedFixture(root, 'S1', 'A', '旧依据');
  expect(store.append('S1', 'B').ok).toBe(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(root)).toMatch(/^cosyee-notes-fixed-[a-zA-Z0-9]+$/);
  fs.rmSync(root, { recursive: true, force: true });
});

it('固定路径拒绝新增及改写详情，不安装编号、不动原件或并发追加', () => {
  const s = store.snapshot(request, ['1'], allow);
  expect(store.append('S1', 'C').ok).toBe(true);
  const before = store.exportBundle('S1');
  const add = { lines: [{ text: 'AB', refs: [{ id: '1' }, { temp: 'new' }] }], details: [{ temp: 'new', text: '新依据' }], gaps: [] };
  const update = { ...core, details: [{ id: '1', text: '覆盖' }] };
  for (const candidate of [add, update]) {
    expect(store.commitCandidate(s, candidate, allow).status).toBe('restricted');
    expect(fs.readdirSync(dir).sort()).toEqual(['1.md', 'notes.md']);
    expect(store.exportBundle('S1')).toEqual(before);
    expect(new NotesStore(root).reconcile(request, allow).status).toBe('absent');
  }
});

it.each([{ generation: 2 }, { contextRef: 'point-2' }])('换代或同点引用改变不能借旧回执：%o', (change) => {
  const changed = { ...request, ...change };
  const s = store.snapshot(request, ['1'], allow);
  expect(s.request).toEqual(request);
  expect(() => store.snapshot(changed, ['1'], allow)).toThrow();
  const other = store.snapshot(changed, ['1'], () => true);
  expect(store.commitCandidate(other, core, allow).status).toBe('denied');
  expect(store.append('S1', 'C').ok).toBe(true);
  const result = store.commitCandidate(s, core, allow);
  expect(result.status).toBe('committed');
  expect(store.raw('S1')).toBe('- AB #1\n- 已整理至此\n- C\n');
  expect(store.commitCandidate(other, core, () => true).status).toBe('conflict');
  const reopened = new NotesStore(root);
  expect(reopened.reconcile(changed, () => true).status).toBe('conflict');
  expect(reopened.reconcile(request, allow)).toEqual(result);
});

it('无 pending 时孤立编号不可读、不可进快照或分支；不删除旧数据', () => {
  const orphan = path.join(dir, '9.md');
  fs.writeFileSync(orphan, '孤立');
  const reopened = new NotesStore(root);
  expect(reopened.detail('S1', '9')).toBeNull();
  expect(() => reopened.snapshot(request, ['9'], allow)).toThrow();
  expect(() => reopened.exportBundle('S1')).toThrow(/受限/);
  expect(() => reopened.copyTo('S1', 'S2')).toThrow(/受限/);
  expect(fs.readFileSync(orphan, 'utf8')).toBe('孤立');
  fs.renameSync(orphan, path.join(root, 'saved-orphan.md'));
  expect(reopened.exportBundle('S1').map((f) => f.path).sort()).toEqual(['1.md', 'notes.md']);
  expect(reopened.copyTo('S1', 'S2')).toBe(true);
  expect(reopened.detail('S2', '1')).toBe('旧依据');
  expect(fs.existsSync(path.join(reopened.resolveDir('S2'), '9.md'))).toBe(false);
  expect(fs.readFileSync(path.join(root, 'saved-orphan.md'), 'utf8')).toBe('孤立');
});

it('未提供给模型的详情固定版本和原行，不能挪给 B，原行保留也不能覆盖期间的改动', () => {
  const s = store.snapshot(request, [], allow);
  expect(s.details).toEqual([]);
  const keep = { ...core, lines: [{ text: 'A', refs: [{ id: '1' }] }, { text: 'B' }] };
  const moved = { ...core, lines: [{ text: 'A' }, { text: 'B', refs: [{ id: '1' }] }] };
  expect(store.commitCandidate(s, moved, allow).status).toBe('restricted');
  const original = path.join(root, 'original.md');
  fs.renameSync(path.join(dir, '1.md'), original);
  fs.writeFileSync(path.join(dir, '1.md'), '新依据');
  expect(store.commitCandidate(s, keep, allow).status).toBe('conflict');
  expect(store.raw('S1')).toBe(s.text);
  expect(() => store.snapshot(request, [], allow)).toThrow(/受限/);
  fs.renameSync(path.join(dir, '1.md'), path.join(root, 'changed.md'));
  fs.renameSync(original, path.join(dir, '1.md'));
  expect(store.commitCandidate(store.snapshot(request, [], allow), keep, allow).status).toBe('committed');
  expect(store.detail('S1', '1')).toBe('旧依据');
});

it('无记录不是终证：仅原快照和独立封口授权可签发，重启和迟交均不能绕过', () => {
  const s = store.snapshot(request, ['1'], allow);
  expect(store.reconcile(request, allow).status).toBe('absent');
  expect(sealPublication({ ...s }, allow)).toBeUndefined();
  expect(sealPublication(s, () => false)).toBeUndefined();
  expect(store.reconcile(request, allow).status).toBe('absent');
  const proof = sealPublication(s, allow);
  expect(proof).toEqual({ source: { sessionId: 'S1', turnId: 'T1', segmentId: 'B1', generation: 1,
    contextRef: 'point-1', requestId: 'R1', attemptId: 'A1' }, status: 'aborted' });
  expect(store.commitCandidate(s, core, allow).status).toBe('aborted');
  const restarted = new NotesStore(root);
  expect(restarted.reconcile(request, allow).status).toBe('aborted');
  expect(restarted.reconcile({ ...request, attemptId: 'A2' }, allow).status).toBe('conflict');
  expect(restarted.commitCandidate(restarted.snapshot(request, ['1'], allow), core, allow).status).toBe('aborted');
  expect(restarted.raw('S1')).toBe(s.text);
});

it('封口写入中断不能签发终证，恢复后按持久占位判定', () => {
  const s = store.snapshot(request, ['1'], allow);
  const rename = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (path.basename(String(to)).startsWith('slot-')) throw new Error('fault');
    rename(from, to);
  });
  expect(sealPublication(s, allow)).toBeUndefined();
  vi.restoreAllMocks();
  expect(new NotesStore(root).reconcile(request, allow).status).toBe('absent');
  expect(sealPublication(s, allow)?.status).toBe('aborted');
});

it('原件漂移不签发未发布证明，已提交也不能翻成失败', () => {
  const s = store.snapshot(request, [], allow);
  fs.writeFileSync(path.join(dir, 'notes.md'), '- X #1\n');
  expect(sealPublication(s, allow)).toBeUndefined();
  const next = store.snapshot(request, ['1'], allow);
  expect(store.commitCandidate(next, core, allow).status).toBe('committed');
  expect(sealPublication(next, allow)?.status).toBe('committed');
});

it('代次和同点引用在调用 guard 前校验', () => {
  for (const change of [{ generation: -1 }, { generation: 1.5 }, { generation: NaN }, { contextRef: ' ' }]) {
    const invalid = { ...request, ...change };
    expect(() => store.snapshot(invalid, [], () => true)).toThrow();
    expect(store.reconcile(invalid, () => true).status).toBe('denied');
  }
});
