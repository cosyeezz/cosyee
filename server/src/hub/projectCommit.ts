import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { RegisteredTree } from './workspace.js';
import { reopenWorkspaceCredential } from './workspaceAuthority.js';

const run = promisify(execFile);
const nil = process.platform === 'win32' ? 'NUL' : '/dev/null';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
type Options = { git: string; tree: RegisteredTree; current: () => boolean; paths: readonly string[];
  operationId: string; signal: AbortSignal };

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('无法核实任务提交');
}
function text(file: string) {
  const s = fs.lstatSync(file);
  check(s.isFile() && s.nlink === 1 && s.size <= 65536);
  return fs.readFileSync(file, 'utf8');
}
function safe(path: string) {
  check(typeof path === 'string' && path.length <= 4096 && path === path.normalize('NFC')
    && !/[\x00-\x1f\x7f\\:*?"<>|\[\]\ufffd]/.test(path) && !path.startsWith('-'));
  for (const part of path.split('/')) check(part && !/[ .]$/.test(part)
    && !/^(?:\.git(?:modules)?|git~\d+|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?)$/i.test(part));
}
function sha(value: string) {
  check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.trim()));
  return value.trim();
}

// Git 会自行遍历元数据和忽略文件；调用前拒绝链接、共享文件和嵌套仓库。
async function inspect(root: string, signal: AbortSignal) {
  const pending = [''];
  let count = 0;
  const batch: string[] = [];
  async function flush() {
    const names = batch.splice(0);
    const stats = await Promise.all(names.map(name => fs.promises.lstat(join(root, name))));
    stats.forEach((stat, i) => {
      if (stat.isDirectory()) pending.push(names[i]);
      else check(stat.isFile() && stat.nlink === 1);
    });
  }
  while (pending.length) {
    const dir = pending.pop()!;
    const entries = await fs.promises.opendir(join(root, dir));
    for await (const entry of entries) {
      signal.throwIfAborted();
      check(++count <= 500000);
      const name = dir ? `${dir}/${entry.name}` : entry.name;
      if (name !== '.git' && !name.startsWith('.git/')) safe(name);
      else check(!/^\.git\/(?:hooks|config\.worktree|commondir|worktrees|modules|objects\/info\/(?:http-)?alternates|info\/grafts|MERGE_HEAD|CHERRY_PICK_HEAD|rebase-.*)$/i.test(name));
      batch.push(name);
      if (batch.length === 32) await flush();
    }
    await flush();
  }
}

/** current 必须由宿主绑定原树、授权及复审版本；私有根只能由宿主写入。 */
export async function commitProject({ git, tree, current, paths, operationId, signal }: Options): Promise<string> {
  const { path: root, taskId, workspaceId } = tree;
  const base = join(dirname(root), `task-${taskId}`), meta = join(root, '.git');
  check(isAbsolute(git) && fs.statSync(git).isFile() && root === base + '.tree'
    && typeof operationId === 'string' && /^[\w.:-]{1,256}$/.test(operationId)
    && Array.isArray(paths) && paths.length && paths.length <= 1024);
  const files = [...paths].sort();
  files.forEach(safe);
  check(new Set(files.map(p => p.toLowerCase())).size === files.length && files.join(' ').length <= 24000);
  const scope = digest(JSON.stringify(files));
  const receipt = `${base}.commit-${digest(operationId)}`;
  function guard() {
    signal.throwIfAborted();
    check(current() === true);
    signal.throwIfAborted();
  }
  guard();
  const approval = JSON.parse(text(base + '.approval'));
  check(approval.treePath === root && approval.taskId === taskId && approval.workspaceId === workspaceId
    && reopenWorkspaceCredential(text(base + '.credential'), () => approval));
  const [keys, config] = JSON.parse(approval.repo);
  const head = text(join(meta, 'HEAD'));
  check(/^ref: refs\/heads\/[\w./-]+\r?\n?$/.test(head));
  const branch = head.slice(5).trim();
  safe(branch);
  function verify() {
    guard();
    for (const [i, name] of ['', 'objects', 'refs'].entries()) {
      const s = fs.lstatSync(join(meta, name), { bigint: true });
      check(s.isDirectory() && keys[i] === `${s.dev}:${s.ino}:${s.birthtimeNs}`);
    }
    check(text(join(meta, 'config')) === config && text(join(meta, 'HEAD')) === head);
  }
  verify();
  const index = join(meta, 'index'), lock = index + '.lock';
  const env = { SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nil,
    GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_DIR: meta, GIT_WORK_TREE: root };
  async function command(args: string[], staged?: string) {
    verify();
    const { stdout } = await run(git, ['-c', `core.hooksPath=${nil}`, '-c', 'core.fsmonitor=false',
      '-c', 'gc.auto=0', '-c', 'core.autocrlf=false', '-c', 'user.name=Task Host',
      '-c', 'user.email=task@localhost.invalid', ...args], { cwd: root, signal, windowsHide: true,
      env: { ...env, GIT_INDEX_FILE: staged ?? index }, timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
    verify();
    return stdout;
  }
  await inspect(root, signal);
  verify();
  fs.closeSync(fs.openSync(lock, 'wx', 0o600));
  let installed = false;
  try {
    const parent = sha(text(join(meta, branch)));
    check(sha(await command(['rev-parse', '--verify', 'HEAD^{commit}'])) === parent);
    const prior = fs.lstatSync(receipt, { throwIfNoEntry: false }) && JSON.parse(text(receipt));
    if (prior) check(prior.scope === scope && prior.sha === parent && prior.binding === approval.digest);
    check(!(await command(['diff-index', '--cached', '--no-ext-diff', '--no-renames', '--name-only', parent, '--'])));
    // 从提交重建索引，不信任工作索引的 stat、skip-worktree 或 assume-unchanged。
    const scratch = `${base}.index`;
    check(!fs.lstatSync(scratch, { throwIfNoEntry: false }));
    try {
      await command(['read-tree', parent], scratch);
      const modes = await command(['ls-files', '--stage', '-z'], scratch);
      check(modes.split('\0').every(line => !line || /^100(?:644|755) /.test(line)));
      async function changes() {
        const diff = await command(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', '--'], scratch);
        const others = await command(['ls-files', '--others', '-z'], scratch);
        return (diff + others).split('\0').filter(Boolean).sort();
      }
      const dirty = await changes();
      if (prior) {
        check(!dirty.length);
        return parent;
      }
      check(JSON.stringify(dirty) === JSON.stringify(files));
      await command(['add', '-f', '-A', '--', ...files], scratch);
      const changed = await command(['diff-index', '--cached', '--no-renames', '--name-only', '-z', parent, '--'], scratch);
      check(JSON.stringify(changed.split('\0').filter(Boolean).sort()) === JSON.stringify(files));
      const snapshot = sha(await command(['write-tree'], scratch));
      const result = sha(await command(['commit-tree', snapshot, '-p', parent, '-m', `Task ${taskId}: ${operationId}`], scratch));
      await inspect(root, signal);
      check(!(await changes()).length);
      verify();
      fs.renameSync(scratch, lock);
      // 先记候选 SHA，再 CAS 发布。中断时只认已吻合的结果，不按同号重造提交。
      fs.writeFileSync(receipt, JSON.stringify({ scope, binding: approval.digest, sha: result }),
        { flag: 'wx', mode: 0o600, flush: true });
      await command(['update-ref', '--no-deref', branch, result, parent]);
      fs.renameSync(lock, index);
      installed = true;
      check(sha(await command(['rev-parse', '--verify', 'HEAD'])) === result);
      return result;
    } finally { fs.rmSync(scratch, { force: true }); }
  } finally { if (!installed) fs.rmSync(lock, { force: true }); }
}
