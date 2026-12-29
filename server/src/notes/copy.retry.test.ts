import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NotesStore } from './store.js';
import { publishedFixture } from './publishedFixture.js';
import { Manager } from '../claude/manager.js';

let root: string;
let cwd: string;
let store: NotesStore;
const reopen = () => new NotesStore(root, { cwdOf: () => cwd });
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-copy-retry-'));
  cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  await publishedFixture(root, 'S1', '决定', '原件', { cwdOf: () => cwd });
  store = reopen();
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
  expect(path.basename(root)).toMatch(/^cosyee-copy-retry-[a-zA-Z0-9]+$/);
  fs.rmSync(root, { recursive: true, force: true });
});

function interrupt(after = false) {
  const target = store.prepare('S2', cwd).dir;
  const rename = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to !== target) return rename(from, to);
    if (after && fs.existsSync(from)) rename(from, to);
    throw new Error('directory switch');
  });
}

it.each([false, true])('目标改名前后中断，重启只恢复同一份复制：%s', (after) => {
  interrupt(after);
  expect(() => store.copyTo('S1', 'S2', cwd)).toThrow('directory switch');
  vi.restoreAllMocks();
  const retry = reopen();
  expect(retry.copyForFork('S1', 'S2', cwd)).toBe(after ? 'restored' : 'copied');
  expect(reopen().copyForFork('S1', 'S2', cwd)).toBe('restored');
  expect(retry.detail('S2', '1')).toBe('原件');
  expect(retry.raw('S2')).toBe(retry.raw('S1'));
  expect(retry.append('S2', '子会话新决定').ok).toBe(true);
  expect(() => retry.copyForFork('S1', 'S2', cwd)).toThrow();
  expect(retry.raw('S2')).toContain('子会话新决定');
  expect(retry.detail('S1', '1')).toBe('原件');
});

it('拒绝另一来源、另一工作目录和已变更的来源，不清理暂存或目标', () => {
  store.append('other', '另一份');
  interrupt();
  expect(() => store.copyTo('S1', 'S2', cwd)).toThrow();
  vi.restoreAllMocks();
  const retry = reopen();
  expect(() => retry.copyForFork('other', 'S2', cwd)).toThrow();
  expect(() => retry.copyForFork('S1', 'S2', root)).toThrow();
  retry.append('S1', '新决定');
  expect(() => retry.copyForFork('S1', 'S2', cwd)).toThrow();
  expect(retry.raw('S1')).toContain('新决定');
  expect(retry.raw('S2')).toBe('');
});

it('分支区分无纪要和缺证，失败不登记成功；恢复后可继续', () => {
  const setFork = vi.fn();
  const manager = Object.assign(Object.create(Manager.prototype), {
    decisionStore: { notes: store }, sessionStore: { setFork }, inheritStageSession: vi.fn(),
    profiles: { bind: vi.fn() }, cwdOf: new Map(), refreshDecisions: vi.fn(), changes: { structure: vi.fn() },
  });
  manager.finishFork('empty', 'noNotes', cwd, 'profile');
  expect(setFork).toHaveBeenCalledTimes(1);
  const orphan = path.join(store.resolveDir('S1'), '9.md');
  fs.writeFileSync(orphan, '未核实');
  expect(() => manager.finishFork('S1', 'S2', cwd, 'profile')).toThrow(/纪要复制未完成/);
  expect(setFork).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(orphan, 'utf8')).toBe('未核实');
  fs.renameSync(orphan, path.join(root, 'unverified.md'));
  manager.finishFork('S1', 'S2', cwd, 'profile');
  expect(setFork).toHaveBeenCalledTimes(2);
  expect(store.detail('S2', '1')).toBe('原件');
});
