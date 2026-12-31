import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HubTask } from './contract.js';
import { createTaskTrees } from './taskTrees.js';
import { commitProject } from './projectCommit.js';

const git = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0];
function run(cwd: string, ...args: string[]) {
  return execFileSync(git, args, { cwd, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } }).trim();
}
let tmp: string, workspace: string, dir: string, original: string;
let options: Parameters<typeof commitProject>[0];
beforeEach(async () => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'task commit-')));
  workspace = join(tmp, 'source');
  const root = join(tmp, 'private');
  fs.mkdirSync(root); fs.mkdirSync(workspace);
  run(workspace, 'init', '-q', '--template=');
  fs.writeFileSync(join(workspace, 'file'), 'base');
  fs.writeFileSync(join(workspace, '.gitignore'), 'hidden\n');
  run(workspace, 'add', '.');
  run(workspace, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  original = run(workspace, 'rev-parse', 'HEAD');
  const host = createTaskTrees({ root, workspace, workspaceId: 'local', generation: 'one', git });
  expect(await host.prepareTask({ id: 1, workspaceId: 'local' } as HubTask)).toBe(true);
  const tree = host.authority.registered(1)!;
  dir = tree.path;
  options = { git, tree, current: () => host.authority.registered(1) === tree, paths: ['file'],
    operationId: 'op-1', signal: new AbortController().signal };
  fs.writeFileSync(join(dir, 'file'), 'new');
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

it('只提交副本的明确文件，隔离继承配置，重放只认原版本', async () => {
  vi.stubEnv('GIT_TRACE', join(tmp, 'trace'));
  vi.stubEnv('GIT_DIR', join(workspace, '.git'));
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', 'core.hooksPath');
  vi.stubEnv('GIT_CONFIG_VALUE_0', tmp);
  fs.writeFileSync(join(tmp, 'reference-transaction'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(join(dir, '新 file'), 'added');
  options.paths = ['新 file', 'file'];
  const sha = await commitProject(options);
  expect(run(dir, 'rev-parse', 'HEAD')).toBe(sha);
  expect(run(dir, 'rev-parse', 'HEAD^')).toBe(original);
  expect(run(dir, 'status', '--porcelain')).toBe('');
  expect(await commitProject(options)).toBe(sha);
  expect(run(workspace, 'rev-parse', 'HEAD')).toBe(original);
  expect(fs.existsSync(join(tmp, 'trace'))).toBe(false);
  await expect(commitProject({ ...options, paths: ['file'] })).rejects.toThrow();
  fs.unlinkSync(join(dir, 'file'));
  await expect(commitProject(options)).rejects.toThrow();
  const next = await commitProject({ ...options, operationId: 'next', paths: ['file'] });
  expect(run(dir, 'rev-parse', 'HEAD')).toBe(next);
  await expect(commitProject(options)).rejects.toThrow();
});

it('拒绝越界、额外忽略文件、链接、暂存内容、钩子和配置替换', async () => {
  for (const path of ['../file', '.GIT/config', 'a\\b', 'file:ads', 'NUL', '*', 'file.', './file']) {
    await expect(commitProject({ ...options, paths: [path] })).rejects.toThrow();
  }
  await expect(commitProject({ ...options, tree: { ...options.tree, path: workspace } })).rejects.toThrow();
  const hidden = join(dir, 'hidden');
  fs.writeFileSync(hidden, 'extra');
  await expect(commitProject(options)).rejects.toThrow();
  fs.unlinkSync(hidden);
  fs.linkSync(join(workspace, 'file'), hidden);
  await expect(commitProject(options)).rejects.toThrow();
  fs.unlinkSync(hidden);
  const hooks = join(dir, '.git/hooks');
  fs.mkdirSync(hooks);
  await expect(commitProject(options)).rejects.toThrow();
  fs.rmdirSync(hooks);
  run(dir, 'add', 'file');
  await expect(commitProject(options)).rejects.toThrow();
  run(dir, 'reset', '-q', 'HEAD', '--', 'file');
  run(dir, 'config', 'include.path', join(tmp, 'config'));
  await expect(commitProject({ ...options, current: () => true })).rejects.toThrow();
  expect(run(dir, 'rev-parse', 'HEAD')).toBe(original);
});

it('中断、撤权和并发均不能重复发布', async () => {
  await expect(commitProject({ ...options, signal: AbortSignal.abort() })).rejects.toThrow();
  let calls = 0;
  await expect(commitProject({ ...options, current: () => ++calls < 10 })).rejects.toThrow();
  expect(run(dir, 'rev-parse', 'HEAD')).toBe(original);
  const results = await Promise.allSettled([commitProject(options), commitProject({ ...options, operationId: 'other' })]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(run(dir, 'rev-parse', 'HEAD^')).toBe(original);
});
