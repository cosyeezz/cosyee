import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NotesStore, type NotesRequest } from './store.js';

const request = { sessionId: 'S1', turnId: 'T1', bindingId: 'B1', generation: 1, contextRef: 'point-1', requestId: 'R1', attemptId: 'A1' };
const guard = (r: NotesRequest) => r.sessionId === 'S1' && r.turnId === 'T1' && r.bindingId === 'B1'
  && r.generation === 1 && r.contextRef === 'point-1' && r.requestId === 'R1' && r.attemptId === 'A1';
let root: string;
let dir: string;
let store: NotesStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-notes-evidence-'));
  store = new NotesStore(root);
  dir = store.prepare('S1').dir;
  expect(store.append('S1', '原决定').ok).toBe(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(root)).toMatch(/^cosyee-notes-evidence-[a-zA-Z0-9]+$/);
  fs.rmSync(root, { recursive: true, force: true });
});

it.each([false, true])('普通追加 #9 不是发布证据；快照后并发追加：%s', (concurrent) => {
  const orphan = path.join(dir, '9.md');
  fs.writeFileSync(orphan, '无独立发布凭据');
  const s = concurrent ? store.snapshot(request, [], guard) : undefined;
  expect(store.detail('S1', '9')).toBeNull();
  const scans = vi.spyOn(fs, 'readdirSync');
  expect(store.append('S1', '补充依据 #9').ok).toBe(true);
  expect(scans).not.toHaveBeenCalled();
  scans.mockRestore();
  // 新追加已转义；另模拟不经工具的旧格式裸引用，仍必须拒绝读取孤件。
  const escaped = '- 原决定\n- 补充依据 \\#9\n';
  expect(store.raw('S1')).toBe(escaped);
  fs.appendFileSync(path.join(dir, 'notes.md'), '- 旧引用 #9\n');
  const before = escaped + '- 旧引用 #9\n';
  expect(store.raw('S1')).toBe(before);
  const reads = vi.spyOn(fs, 'readFileSync');
  if (s) {
    const candidate = { lines: [{ text: '归并' }], details: [], gaps: [] };
    expect(store.commitCandidate(s, candidate, guard).status).toBe('restricted');
  }
  for (const reader of [store, new NotesStore(root)]) {
    expect(reader.detail('S1', '9')).toBeNull();
    expect(() => reader.snapshot(request, [], guard)).toThrow(/受限/);
    expect(() => reader.snapshot(request, ['9'], guard)).toThrow(/受限/);
    expect(() => reader.exportBundle('S1')).toThrow(/受限/);
    expect(() => reader.copyTo('S1', 'S2')).toThrow(/受限/);
    expect(reader.raw('S1')).toBe(before);
    expect(fs.existsSync(path.join(reader.resolveDir('S2'), '9.md'))).toBe(false);
  }
  expect(reads.mock.calls.some(([file]) => file === orphan)).toBe(false);
  reads.mockRestore();
  expect(fs.readFileSync(orphan, 'utf8')).toBe('无独立发布凭据');
});

it('有效历史对照：只模拟发布能力，实际提交留凭；普通入口重开只认原身份和版本', async () => {
  vi.resetModules();
  vi.doMock('./files.js', async () => ({
    ...await vi.importActual<typeof import('./files.js')>('./files.js'), ATOMIC_DETAIL_PUBLICATION: true,
  }));
  try {
    const { NotesStore: Writer } = await import('./store.js');
    const writer = new Writer(root);
    const s = writer.snapshot(request, [], guard);
    const result = writer.commitCandidate(s, {
      lines: [{ text: '已核实', refs: [{ temp: 'proof' }] }], details: [{ temp: 'proof', text: '原证据' }], gaps: [],
    }, guard);
    expect(result).toMatchObject({ status: 'committed', assigned: [{ id: '1' }] });
  } finally {
    vi.doUnmock('./files.js');
    vi.resetModules();
  }
  const reader = new NotesStore(root);
  expect(reader.reconcile(request, guard).status).toBe('committed');
  expect(reader.append('S1', '沿用依据 #1').ok).toBe(true);
  expect(reader.detail('S1', '1')).toBe('原证据');
  expect(reader.exportBundle('S1').map((f) => f.path).sort()).toEqual(['1.md', 'notes.md']);
  const target = path.join(dir, '1.md');
  expect(fs.lstatSync(target, { bigint: true }).nlink).toBe(1n);
  const alias = path.join(root, 'alias.md');
  fs.linkSync(target, alias);
  expect(new NotesStore(root).detail('S1', '1')).toBeNull();
  fs.unlinkSync(alias);
  expect(new NotesStore(root).detail('S1', '1')).toBe('原证据');
  fs.renameSync(target, path.join(dir, 'original.tmp'));
  fs.writeFileSync(target, '原证据');
  expect(new NotesStore(root).detail('S1', '1')).toBeNull();
  fs.renameSync(target, path.join(dir, 'replacement.tmp'));
  fs.renameSync(path.join(dir, 'original.tmp'), target);
  fs.writeFileSync(target, '版本漂移');
  expect(new NotesStore(root).detail('S1', '1')).toBeNull();
  expect(() => reader.exportBundle('S1')).toThrow(/受限/);
  expect(fs.readFileSync(target, 'utf8')).toBe('版本漂移');
});

it('旧原件及已有正文引用本身不是迁移授权，缺证明保留原件并明确受限', () => {
  const file = path.join(dir, 'notes.md');
  const old = '- 旧决定 #9\n- 已整理至此\n';
  fs.writeFileSync(file, old);
  fs.writeFileSync(path.join(dir, '9.md'), '旧资料');
  const reopened = new NotesStore(root);
  expect(reopened.detail('S1', '9')).toBeNull();
  expect(() => reopened.snapshot(request, ['9'], guard)).toThrow(/受限/);
  expect(() => reopened.copyTo('S1', 'S2')).toThrow(/受限/);
  expect(fs.readFileSync(file, 'utf8')).toBe(old);
  expect(fs.readFileSync(path.join(dir, '9.md'), 'utf8')).toBe('旧资料');
});
