import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HubTask } from './contract.js';
import { createTaskTrees } from './taskTrees.js';
import { HubWorkspaces } from './workspace.js';

const git = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0];
const task: HubTask = { id: 1, workspaceId: 'local', revision: 1, phase: 'analysis', original: '需求',
  owners: { analyst: 'a', architect: 'b' }, updatedAt: 1, requirement: 1, contract: 0, submission: 0, decisions: [] };
let tmp: string, workspace: string, root: string;
const options = () => ({ workspace, root, git, workspaceId: 'local', generation: 'first' });
function run(cwd: string, ...args: string[]) {
  return execFileSync(git, args, { cwd, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } }).trim();
}
beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'hub trees-')));
  workspace = join(tmp, 'source'); root = join(tmp, 'private');
  fs.mkdirSync(workspace); fs.mkdirSync(root);
  run(workspace, 'init', '-q', '--template=');
  fs.writeFileSync(join(workspace, 'file'), 'base');
  run(workspace, 'add', 'file');
  run(workspace, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

it('同号并发只准备一次；只复制提交，隔离对象、配置、钩子和工作区，冷重开保留编辑', async () => {
  const head = run(workspace, 'rev-parse', 'HEAD');
  fs.writeFileSync(join(workspace, 'file'), 'dirty');
  fs.writeFileSync(join(workspace, 'other'), 'private');
  fs.writeFileSync(join(tmp, 'post-checkout'), '#!/bin/sh\necho hooked > ../hooked\nexit 1\n', { mode: 0o755 });
  run(workspace, 'config', 'core.hooksPath', tmp);
  const config = fs.readFileSync(join(workspace, '.git/config'));
  const host = createTaskTrees(options());
  const local = new HubWorkspaces({ list: () => ({ current: workspace, list: [{ path: workspace, name: 'local' }] }) }, host.authority);
  const grant = local.workspaceGrant('local');
  expect(grant).toBeTruthy();
  expect(local.registeredTree(task)).toBeUndefined();
  expect(await host.prepareTask({ ...task, workspaceId: 'other' })).toBe(false);
  expect(await host.prepareTask({ ...task, id: -1 })).toBe(false);
  vi.stubEnv('GIT_TRACE', join(tmp, 'trace'));
  vi.stubEnv('GIT_WORK_TREE', workspace);
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', 'core.hooksPath');
  vi.stubEnv('GIT_CONFIG_VALUE_0', tmp);
  const first = host.prepareTask(task);
  expect(host.prepareTask(task)).toBe(first);
  expect(host.authority.registered(1)).toBeUndefined();
  expect(await Promise.all([first, host.prepareTask({ ...task, id: 2 })])).toEqual([true, true]);
  const tree = local.registeredTree(task)!;
  expect(tree.workspace).toBe(grant);
  expect(host.authority.allowsLocalRoot!(root)).toBe(false);
  expect(run(tree.path, 'rev-parse', 'HEAD')).toBe(head);
  expect(run(tree.path, 'remote')).toBe('');
  expect(fs.readFileSync(join(tree.path, 'file'), 'utf8')).toBe('base');
  expect(fs.existsSync(join(tree.path, 'other'))).toBe(false);
  expect(fs.existsSync(join(root, 'hooked'))).toBe(false);
  expect(fs.existsSync(join(tmp, 'trace'))).toBe(false);
  const obj = join('.git/objects', head.slice(0, 2), head.slice(2));
  expect(fs.statSync(join(tree.path, obj)).nlink).toBe(1);
  fs.writeFileSync(join(tree.path, 'file'), 'editing');
  expect(await host.prepareTask(task)).toBe(true);
  expect(local.registeredTree(task)?.identity).toBe(tree.identity);
  expect(fs.readFileSync(join(workspace, 'file'), 'utf8')).toBe('dirty');
  expect(fs.readFileSync(join(workspace, '.git/config'))).toEqual(config);
  expect(run(workspace, 'rev-parse', 'HEAD')).toBe(head);
  const cold = createTaskTrees(options());
  expect(cold.authority.registered(1)).toBeUndefined();
  for (const id of [1, 2]) expect(await cold.restoreTask({ ...task, id })).toBe(true);
  expect(cold.authority.registered(1)?.identity).not.toBe(tree.identity);
  expect(cold.authority.registered(1)?.workspace).toBe(cold.authority.registered(2)?.workspace);
  expect(fs.readFileSync(join(tree.path, 'file'), 'utf8')).toBe('editing');
});

it.each(['tree', 'metadata', 'credential', 'approval'] as const)('%s 被换或缺证时热查和冷开均不补签', async kind => {
  const host = createTaskTrees(options());
  expect(await host.prepareTask(task)).toBe(true);
  const dir = host.authority.registered(1)!.path;
  if (kind === 'tree' || kind === 'metadata') {
    const target = kind === 'tree' ? dir : join(dir, '.git');
    fs.renameSync(target, target + '.old');
    fs.cpSync(target + '.old', target, { recursive: true });
  } else fs.unlinkSync(join(root, 'task-1.' + kind));
  expect(host.authority.registered(1)).toBeUndefined();
  expect(host.authority.inspect(dir)).toBeUndefined();
  expect(await host.prepareTask(task)).toBe(false);
  const cold = createTaskTrees(options());
  expect(await cold.restoreTask(task)).toBe(false);
  expect(await cold.prepareTask(task)).toBe(false);
});

it('复制期间账号撤权不登记任务树，也不解除私有根保护', async () => {
  let live = true;
  const host = createTaskTrees(options(), () => live);
  const pending = host.prepareTask(task);
  live = false;
  expect(await pending).toBe(false);
  expect(host.authority.grants()).toEqual([]);
  expect(host.authority.allowsLocalRoot!(root)).toBe(false);
  expect(fs.existsSync(join(root, 'task-1.approval'))).toBe(false);
  live = true;
  expect(await host.restoreTask(task)).toBe(false);
  expect(host.authority.registered(1)).toBeUndefined();
});

it('恢复不创建、不搭便车，重开后保留身份；另一实例不接管正在复制的树', async () => {
  const host = createTaskTrees(options()), other = createTaskTrees(options());
  const before = fs.readdirSync(root);
  expect(await host.restoreTask(task)).toBe(false);
  expect(fs.readdirSync(root)).toEqual(before);
  const copying = host.prepareTask(task);
  expect(await host.restoreTask(task)).toBe(false);
  expect(await other.prepareTask(task)).toBe(false);
  expect(await copying).toBe(true);
  expect(await other.restoreTask({ ...task, workspaceId: 'wrong' })).toBe(false);
  expect(await other.restoreTask(task)).toBe(true);
  const tree = other.authority.registered(task.id);
  expect(await other.restoreTask(task)).toBe(true);
  expect(other.authority.registered(task.id)).toBe(tree);
});

it('拒绝重叠、代次变化、源目录替换和占号残留', async () => {
  expect(() => createTaskTrees({ ...options(), root: join(workspace, '.git') })).toThrow();
  const host = createTaskTrees(options());
  expect(() => createTaskTrees({ ...options(), generation: 'next' })).toThrow();
  fs.mkdirSync(join(root, 'task-1.tree'));
  expect(await host.prepareTask(task)).toBe(false);
  fs.renameSync(workspace, workspace + '-old');
  fs.mkdirSync(workspace);
  expect(host.authority.grants()).toEqual([]);
  expect(() => createTaskTrees(options())).toThrow();
});
