import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NotesStore, type NotesCandidate, type NotesRequest } from './store.js';

// 仅本测试模块模拟已经证明成组可见的存储，注入内部中断；真实入口另测，生产不接受能力参数。
vi.mock('./files.js', async (original) => ({
  ...await original<typeof import('./files.js')>(), ATOMIC_DETAIL_PUBLICATION: true,
}));

const request = { sessionId: 'S1', turnId: 'T1', bindingId: 'B1', generation: 1, contextRef: 'point-1', requestId: 'R1', attemptId: 'A1' };
const allow = (r: NotesRequest) => r.sessionId === 'S1' && r.turnId === 'T1' && r.bindingId === 'B1'
  && r.generation === 1 && r.contextRef === 'point-1' && r.requestId === 'R1' && r.attemptId === 'A1';
const candidate: NotesCandidate = {
  lines: [{ text: 'AB', refs: [{ id: '1' }, { temp: 'proof' }] }], details: [{ temp: 'proof', text: '证据' }], gaps: [],
};
let root: string;
let dir: string;
let file: string;
let store: NotesStore;
const reopen = () => new NotesStore(root);
const raw = () => fs.readFileSync(file, 'utf8');
const take = () => store.snapshot(request, ['1'], allow);
const commit = (s: ReturnType<typeof take>) => store.commitCandidate(s, candidate, allow);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-notes-publish-'));
  store = reopen();
  ({ dir, file } = store.prepare('S1'));
  store.append('S1', 'A');
  const seed = { ...request, requestId: 'seed', attemptId: 'seed-attempt' };
  const initial = store.snapshot(seed, [], () => true);
  expect(store.commitCandidate(initial, { lines: [{ text: 'A', refs: [{ temp: 'old' }] }],
    details: [{ temp: 'old', text: '原件' }], gaps: [] }, () => true).status).toBe('committed');
  store.append('S1', 'B');
  // 真实中断并结算，留下已占用的 2 号水位，不靠孤立文件制造编号。
  const reserve = { ...request, requestId: 'reserve', attemptId: 'reserve-attempt' };
  const second = store.snapshot(reserve, ['1'], () => true);
  expect(store.commitCandidate(second, candidate, () => !fs.existsSync(path.join(dir, '2.md'))).status).toBe('denied');
  expect(store.reconcile(reserve, () => true).status).toBe('aborted');
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(root)).toMatch(/^cosyee-notes-publish-[a-zA-Z0-9]+$/);
  fs.rmSync(root, { recursive: true, force: true });
});

it('只替换已读全文，保留并发纠正，外部按原路径先读到完整详情再看到引用', () => {
  const s = take();
  expect(s.endBytes).toBe(Buffer.byteLength(raw()));
  expect(s.boundary).toBe(7);
  expect(s.details[0].endBytes).toBe(Buffer.byteLength('原件'));
  expect(store.append('S1', 'C').ok).toBe(true);
  const rename = fs.renameSync;
  let observed = false;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === file) {
      observed = raw() === s.text + '- C\n' && fs.readFileSync(path.join(dir, '3.md'), 'utf8') === '证据';
    }
    rename(from, to);
  });
  const result = commit(s);
  expect(observed).toBe(true);
  expect(result).toMatchObject({ status: 'committed', assigned: [{ id: '3', temp: 'proof' }] });
  expect(raw()).toBe('- AB #1 #3\n- 已整理至此\n- C\n');
  expect(store.detail('S1', '3')).toBe('证据');
  expect(commit(s)).toEqual(result);
  expect(reopen().reconcile(request, allow)).toEqual(result);
  expect(store.detail('S1', '4')).toBeNull();
  expect(store.commitCandidate(s, { ...candidate, lines: [] }, allow).status).toBe('conflict');
  expect(reopen().reconcile({ ...request, attemptId: 'late' }, () => true).status).toBe('conflict');
});

it('拒绝前缀改写、伪造快照、详情漂移、换绑和越界写', () => {
  const s = take();
  expect(commit({ ...s, text: '- A\n' }).status).toBe('invalid');
  expect(store.commitCandidate(s, candidate, () => false).status).toBe('denied');
  expect(() => store.snapshot({ ...request, bindingId: 'B2' }, [], allow)).toThrow();
  expect(() => store.snapshot(request, ['../2'], allow)).toThrow();
  for (const [id, status] of [['1', 'restricted'], ['2', 'invalid']]) {
    expect(store.commitCandidate(s, { ...candidate, details: [{ id, text: '改写' }] }, allow).status).toBe(status);
  }
  expect(store.detail('S1', '1')).toBe('原件');
  expect(store.detail('S1', '2')).toBeNull();
  fs.writeFileSync(file, s.text.replace('B', 'X'));
  expect(commit(s).status).toBe('conflict');
  fs.writeFileSync(file, s.text);
  fs.writeFileSync(path.join(dir, '1.md'), '不同版本');
  expect(commit(s).status).toBe('conflict');
  expect(raw()).toBe(s.text);
});

it('证据缺口、悬空关联和自行编号不能移线；同一个临时关联可以复用', () => {
  const s = take();
  for (const bad of [{ gaps: ['缺证据'] }, { details: [] }, { lines: [{ text: '伪造 #3' }] },
    { lines: [{ text: '已整理至此' }] }, { lines: [{ text: '无引用' }] }]) {
    expect(store.commitCandidate(s, { ...candidate, ...bad }, allow).status).toBe('invalid');
    expect(raw()).toBe(s.text);
  }
  const lines = [...candidate.lines, { text: '共用', refs: [{ id: '1' }, { temp: 'proof' }] }];
  expect(store.commitCandidate(s, { ...candidate, lines }, allow).status).toBe('committed');
  expect(raw()).toBe('- AB #1 #3\n- 共用 #1 #3\n- 已整理至此\n');
});

it('详情安装失败，重启只结清凭据，不重放候选或覆盖并发尾部', () => {
  const s = take();
  store.append('S1', 'C');
  vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => { throw new Error('disk'); });
  expect(commit(s).status).toBe('unknown');
  expect(raw()).toBe(s.text + '- C\n');
  expect(store.detail('S1', '3')).toBeNull();
  expect(reopen().reconcile(request, allow).status).toBe('aborted');
  expect(commit(s).status).toBe('aborted');
});

it('最后一道授权被撤回，不发布正文；已安装的编号不挪作他用', () => {
  const s = take();
  const guard = () => !fs.existsSync(path.join(dir, '3.md'));
  expect(store.commitCandidate(s, candidate, guard).status).toBe('denied');
  expect(raw()).toBe(s.text);
  expect(store.detail('S1', '3')).toBeNull();
  expect(() => reopen().snapshot(request, ['3'], allow)).toThrow();
  const second = { ...request, requestId: 'R2', attemptId: 'A2' };
  const next = store.snapshot(second, ['1'], () => true);
  const pending = path.join(dir, '.publication.tmp');
  const fence = fs.readFileSync(pending);
  expect(reopen().reconcile(second, () => true).status).toBe('conflict');
  expect(store.commitCandidate(next, candidate, () => true).status).toBe('conflict');
  expect(reopen().reconcile(request, () => false).status).toBe('denied');
  expect(fs.readFileSync(pending)).toEqual(fence);
  expect(fs.existsSync(path.join(dir, '3.md'))).toBe(true);
  expect(reopen().reconcile(request, allow).status).toBe('aborted');
  expect(store.commitCandidate(next, candidate, () => true)).toMatchObject({ status: 'committed', assigned: [{ id: '4' }] });
  expect(reopen().detail('S1', '3')).toBeNull();
  expect(reopen().exportBundle('S1').map((f) => f.path).sort()).toEqual(['1.md', '4.md', 'notes.md']);
});

it.each([true, false])('正文切换中断，重启按文件身份及前缀判定是否已发布：%s', (published) => {
  const s = take();
  const rename = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to !== file) return rename(from, to);
    if (published) rename(from, to);
    throw new Error('interrupted');
  });
  expect(commit(s).status).toBe('unknown');
  vi.restoreAllMocks();
  const restarted = reopen();
  for (const change of [{ generation: 2 }, { contextRef: 'point-2' }]) {
    expect(restarted.reconcile({ ...request, ...change }, () => true).status).toBe('conflict');
  }
  expect(restarted.append('S1', 'C').ok).toBe(true);
  // 未显式对账也必须核实已切换正文与独立 pending，不能把未发布编号打包。
  expect(restarted.detail('S1', '3')).toBe(published ? '证据' : null);
  expect(restarted.detail('S1', '2')).toBeNull();
  expect(restarted.copyTo('S1', 'S2')).toBe(true);
  expect(restarted.detail('S2', '3')).toBe(published ? '证据' : null);
  expect(restarted.detail('S2', '2')).toBeNull();
  expect(restarted.detail('S2', '1')).toBe('原件');
  expect(restarted.raw('S2')).toBe(raw());
  expect(restarted.reconcile(request, allow).status).toBe(published ? 'committed' : 'aborted');
  expect(restarted.copyTo('S1', 'S3')).toBe(true);
  expect(restarted.detail('S3', '3')).toBe(published ? '证据' : null);
  expect(restarted.detail('S3', '2')).toBeNull();
  expect(raw()).toBe((published ? '- AB #1 #3\n- 已整理至此\n' : s.text) + '- C\n');
  expect(store.detail('S1', '1')).toBe('原件');
  if (published) expect(restarted.detail('S1', '3')).toBe('证据');
});

it('第二份详情安装中断，查号、枚举和分支都不读取第一份未发布文件', () => {
  const s = take();
  const link = fs.linkSync;
  vi.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
    if (target === path.join(dir, '4.md')) throw new Error('interrupt');
    link(source, target);
  });
  const two = { lines: [{ text: 'AB', refs: [{ id: '1' }, { temp: 'proof' }, { temp: 'extra' }] }],
    details: [...candidate.details, { temp: 'extra', text: '另一份' }], gaps: [] };
  expect(store.commitCandidate(s, two, allow).status).toBe('unknown');
  expect(fs.existsSync(path.join(dir, '3.md'))).toBe(true);
  const reads = vi.spyOn(fs, 'readFileSync');
  const restarted = reopen();
  expect(restarted.detail('S1', '3')).toBeNull();
  expect(restarted.exportBundle('S1').map((f) => f.path).sort()).toEqual(['1.md', 'notes.md']);
  expect(restarted.copyTo('S1', 'S2')).toBe(true);
  expect(restarted.detail('S2', '3')).toBeNull();
  expect(() => restarted.snapshot(request, ['3'], allow)).toThrow();
  expect(restarted.reconcile(request, allow).status).toBe('aborted');
  expect(reads.mock.calls.some(([name]) => name === path.join(dir, '3.md'))).toBe(false);
  expect(fs.existsSync(path.join(dir, '3.md'))).toBe(false);
});

it('栅栏在但凭据缺失，保守拒绝读取、分支和后续提交，追加不依赖凭据', () => {
  const s = take();
  const rename = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === file) throw new Error('interrupt');
    rename(from, to);
  });
  expect(commit(s).status).toBe('unknown');
  vi.restoreAllMocks();
  const parent = path.join(root, 'notes-publications');
  const pending = path.join(parent, fs.readdirSync(parent)[0], 'pending.json');
  fs.renameSync(pending, `${pending}.lost`);
  const restarted = reopen();
  expect(restarted.detail('S1', '3')).toBeNull();
  expect(() => restarted.copyTo('S1', 'S2')).toThrow();
  expect(() => restarted.snapshot(request, [], allow)).toThrow();
  expect(restarted.reconcile(request, allow).status).toBe('unknown');
  expect(commit(s).status).toBe('unknown');
  expect(restarted.append('S1', 'C').ok).toBe(true);
  expect(raw()).toBe(s.text + '- C\n');
});

it('最后复核期间的追加不丢，同步重入不能提前结算，也不能借同号变更绑定', () => {
  const s = take();
  let inner = '';
  const result = store.commitCandidate(s, candidate, (r) => {
    if (!inner && fs.existsSync(path.join(dir, '3.md'))) {
      inner = reopen().reconcile(r, allow).status;
      store.append('S1', 'C');
    }
    return allow(r);
  });
  expect(inner).toBe('unknown');
  expect(result.status).toBe('conflict');
  expect(raw()).toBe(s.text + '- C\n');
  expect(reopen().reconcile({ ...request, bindingId: 'B2' }, () => true).status).toBe('conflict');
  expect(reopen().reconcile(request, allow).status).toBe('aborted');
  expect(store.detail('S1', '3')).toBeNull();
});
