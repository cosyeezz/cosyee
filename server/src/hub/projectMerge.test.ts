import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { HubTask } from './contract.js';
import { executeMerge, type MergeRequest } from './merge.js';
import { createProjectMerge } from './projectMerge.js';
import { createTaskTrees } from './taskTrees.js';

const git = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0];
const workspaceId = 'local';
let tmp: string, workspace: string, dir: string, request: MergeRequest, current: boolean;
let tree: ReturnType<typeof createTaskTrees>['authority']['registered'];
const port = () => createProjectMerge({ git, workspace, workspaceId, tree, current: () => current });
function run(cwd: string, ...args: string[]) {
  return execFileSync(git, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } }).trim();
}
function change(cwd: string, text: string) {
  fs.writeFileSync(join(cwd, 'file'), text);
  run(cwd, 'add', 'file');
  run(cwd, 'commit', '-qm', text);
  return run(cwd, 'rev-parse', 'HEAD');
}
beforeEach(async () => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'hub project-')));
  workspace = join(tmp, 'project');
  const root = join(tmp, 'private');
  fs.mkdirSync(root); fs.mkdirSync(workspace);
  run(workspace, 'init', '-q', '--template=', '-b', 'main');
  const base = change(workspace, 'base');
  const host = createTaskTrees({ git, root, workspace, workspaceId, generation: 'one' });
  expect(await host.prepareTask({ id: 1, workspaceId } as HubTask)).toBe(true);
  tree = host.authority.registered;
  dir = tree(1)!.path;
  current = true;
  request = { id: 'hub:merge:1:7', revision: 7, taskId: 1, workspaceId, approved: {
    base, commit: change(dir, 'delivery'), requirement: 1, version: 1, contract: 0, summary: 'done', risks: [], choices: [],
    evidence: [{ criterion: 'c', wiring: 'w', environment: 'local', method: 'run', result: 'pass',
      log: { ref: 'log', digest: 'a'.repeat(64) } }],
  } };
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

it('独立仓按批准双亲合入，检出后洁净，重开按原号在第一父链查证', async () => {
  const gitPort = port();
  expect(await gitPort.inspect(request)).toMatchObject({ ancestor: true });
  expect(await gitPort.apply(request)).toBe('accepted');
  const commit = run(workspace, 'rev-parse', 'HEAD');
  expect(run(workspace, 'status', '--porcelain')).toBe('');
  expect(fs.readFileSync(join(workspace, 'file'), 'utf8')).toBe('delivery');
  expect(await gitPort.apply(request)).toBe('unknown');
  change(workspace, 'later');
  expect(await port().reconcile(request)).toEqual({ id: request.id, commit, parents: [request.approved.base, request.approved.commit] });
  request.approved.summary = 'different';
  expect(await port().reconcile(request)).toBe('unknown');
});

it('无批准、失权、错误版本和换分支不执行', async () => {
  const p = port();
  expect(await executeMerge(1, 7, { load: async () => ({ task: { id: 1 } as HubTask }), cas: async () => true }, p,
    () => Symbol())).toEqual({ state: 'denied' });
  expect(await p.apply(request)).toBe('unknown');
  expect(await p.inspect(request)).toMatchObject({ ancestor: true });
  current = false;
  expect(await p.apply(request)).toBe('unknown');
  current = true;
  expect(await p.apply({ ...request, approved: { ...request.approved, commit: 'a'.repeat(40) } })).toBe('unknown');
  expect(await p.inspect(request)).toMatchObject({ ancestor: true });
  run(workspace, 'switch', '-qc', 'other');
  run(dir, 'switch', '-qc', 'other');
  expect(await p.apply(request)).toBe('unknown');
  expect(run(workspace, 'rev-parse', 'HEAD')).toBe(request.approved.base);
});

it('检查后源仓或任务树变脏、基线并发推进均保留现场', async () => {
  const p = port();
  for (const cwd of [workspace, dir]) {
    expect(await p.inspect(request)).toMatchObject({ ancestor: true });
    const file = join(cwd, 'untracked');
    fs.writeFileSync(file, 'mine');
    expect(await p.apply(request)).toBe('unknown');
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');
    fs.unlinkSync(file);
  }
  expect(await p.inspect(request)).toMatchObject({ ancestor: true });
  run(workspace, 'update-index', '--assume-unchanged', 'file');
  fs.writeFileSync(join(workspace, 'file'), 'hidden');
  expect(await p.apply(request)).toBe('unknown');
  expect(fs.readFileSync(join(workspace, 'file'), 'utf8')).toBe('hidden');
  run(workspace, 'update-index', '--no-assume-unchanged', 'file');
  fs.writeFileSync(join(workspace, 'file'), 'base');
  expect(await p.inspect(request)).toMatchObject({ ancestor: true });
  const later = change(workspace, 'concurrent');
  expect(await p.apply(request)).toBe('unknown');
  expect(run(workspace, 'rev-parse', 'HEAD')).toBe(later);
  fs.unlinkSync(join(tmp, 'private', 'task-1.credential'));
  expect(await p.inspect(request)).toBe('unknown');
});
