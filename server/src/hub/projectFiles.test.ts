import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it, onTestFinished } from 'vitest';
import type { HubTask } from './contract.js';
import { createFileTools } from './fileTools.js';
import { createProjectFiles } from './projectFiles.js';

function setup() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'hub-project-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const task: HubTask = { id: 1, revision: 1, workspaceId: 'w', original: '修复排序', updatedAt: 1,
    owners: { analyst: 'a', architect: 'b' }, phase: 'build', requirement: 1, contract: 0, submission: 0, decisions: [],
    baseline: { goal: '排序', criteria: ['升序'], scope: ['列表'], simpleFix: true, singleModule: true, unchangedContract: true, rationale: '比较器' } };
  const tree = { taskId: 1, workspaceId: 'w', path: join(root, 'task-1.tree'), workspace: Symbol(), identity: Symbol() };
  mkdirSync(tree.path);
  const file = 'a.ts', target = join(tree.path, file);
  writeFileSync(target, 'before');
  const options = { root, task: () => task, tree: () => tree, current: (id: string) => !!id, paths: () => [file, file] };
  const host = createProjectFiles(options);
  const tools = createFileTools({ get: options.task }, { registeredTree: options.tree }, host.authority);
  const call = { taskId: 1, revision: 1, authorizedMain: true, sessionId: 'b', operationId: 'r' };
  return { ...host, task, tree, file, target, options, tools, call };
}

it('只授予当前双主、本版、受信精确路径；分析员与未获实施许可的架构师只读', () => {
  const { authority, task, file, options, tools, call } = setup();
  expect(authority.scope(task, 'a')).toEqual([{ path: file, writable: false }]);
  expect(authority.scope(task, 'b')).toEqual([{ path: file, writable: true }]);
  expect(authority.scope(task, 'c')).toEqual([]);
  expect(authority.scope({ ...task, revision: 2 }, 'b')).toEqual([]);
  expect(authority.scope({ ...task, owners: { analyst: 'b', architect: 'a' } }, 'a')).toEqual([]);
  expect(() => tools.execute(call, 'hub_read_file', { file: './a.ts' }, () => true)).toThrow();
  task.phase = 'review';
  expect(authority.scope(task, 'b')).toEqual([{ path: file, writable: false }]);
  options.current = id => id !== 'b';
  expect(authority.scope(task, 'b')).toEqual([]);
  expect(authority.scope(task, 'a')).toHaveLength(1);
});

it('同任务不可重入或跨宿主并发；旧释放句柄不能释放新租约，关闭即撤权', () => {
  const { authority, options, tree, close, task } = setup();
  const peer = createProjectFiles(options).authority;
  expect(authority.exclusive(tree)).toBe(false);
  const release = authority.acquire(tree);
  try {
    expect(authority.exclusive(tree)).toBe(true);
    expect(() => authority.acquire(tree)).toThrow();
    expect(() => peer.acquire(tree)).toThrow();
    tree.identity = Symbol();
    expect(authority.exclusive(tree)).toBe(false);
    close();
    expect(authority.scope(task, 'b')).toEqual([]);
    expect(() => peer.acquire(tree)).toThrow();
  } finally { release(); }
  const done = peer.acquire(tree);
  try { release(); expect(peer.exclusive(tree)).toBe(true); } finally { done(); }
  expect(() => authority.acquire(tree)).toThrow();
});

it('登记对象未变但物理目录被换，旧独占证明失效；根外目录不可加锁', () => {
  const { authority, tree, options } = setup();
  const release = authority.acquire(tree);
  try {
    renameSync(tree.path, tree.path + '.old');
    mkdirSync(tree.path);
    expect(authority.exclusive(tree)).toBe(false);
  } finally { release(); }
  tree.path = join(options.root, '..');
  expect(() => authority.acquire(tree)).toThrow();
});

it('另一进程不能同时取得事务；进程结束后无遗留占用', () => {
  const { authority, tree, options } = setup();
  const probe = () => spawnSync(process.execPath, ['-e', `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    try { db.exec('BEGIN IMMEDIATE'); } catch (e) { process.exit(e.errcode === 5 ? 5 : 1); }`,
    join(options.root, 'task-1.files.sqlite')], { timeout: 5000 }).status;
  const release = authority.acquire(tree);
  try { expect(probe()).toBe(5); } finally { release(); }
  expect(probe()).toBe(0);
  authority.acquire(tree)();
});

it('登记失败、发布前撤权均释放；撤权不覆盖文件，重新授权后可按版本替换', () => {
  const { authority, tree, options, tools, call, file, target } = setup();
  options.paths = () => ['../bad'];
  expect(() => tools.execute(call, 'hub_read_file', { file: '../bad' }, () => true)).toThrow();
  options.paths = () => [file];
  const before = tools.execute(call, 'hub_read_file', { file }, () => true);
  if (!('version' in before)) throw Error();
  const args = { file, text: 'after', expectedVersion: before.version };
  let revoked = false;
  expect(() => tools.execute(call, 'hub_replace_file', args, () => {
    if (readdirSync(tree.path).some(name => name.startsWith('.hub-'))) {
      revoked = authority.exclusive(tree);
      options.paths = () => [];
    }
    return true;
  })).toThrow();
  expect(revoked).toBe(true);
  expect(readFileSync(target, 'utf8')).toBe('before');
  expect(authority.exclusive(tree)).toBe(false);
  options.paths = () => [file];
  expect(tools.execute(call, 'hub_replace_file', args, () => true)).toEqual({ status: 'written' });
  expect(readFileSync(target, 'utf8')).toBe('after');
});
