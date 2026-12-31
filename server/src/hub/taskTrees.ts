import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import type { HubTask } from './contract.js';
import type { RegisteredTree, WorkspaceAuthority } from './workspace.js';
import { issueWorkspaceCredential, LocalWorkspaceAuthority, pinTaskTree, pinWorkspace,
  reopenWorkspaceCredential } from './workspaceAuthority.js';

const run = promisify(execFile);
type Options = { root: string; workspace: string; workspaceId: string; git: string; generation: string };

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('无法核实任务工作树');
}

function exists(file: string) {
  return !!fs.lstatSync(file, { throwIfNoEntry: false });
}

function fileText(file: string) {
  const s = fs.lstatSync(file);
  check(s.isFile() && s.nlink === 1 && s.size <= 65536);
  return fs.readFileSync(file, 'utf8');
}

function repository(dir: string) {
  const meta = join(dir, '.git');
  const keys = ['', 'objects', 'refs'].map(name => {
    const p = join(meta, name), s = fs.lstatSync(p, { bigint: true });
    check(s.isDirectory() && s.ino && fs.realpathSync.native(p) === p);
    return `${s.dev}:${s.ino}:${s.birthtimeNs}`;
  });
  for (const name of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates']) check(!exists(join(meta, name)));
  check(fileText(join(meta, 'HEAD')).trim());
  return JSON.stringify([keys, fileText(join(meta, 'config'))]);
}

// 仅在宿主独占的目录中追加。approval 不从 encoded 或树内文件推导。
function persist(base: string, credential: NonNullable<ReturnType<typeof issueWorkspaceCredential>>, repo = '') {
  const opts = { flag: 'wx', mode: 0o600, flush: true };
  fs.writeFileSync(base + '.credential', credential.encoded, opts);
  fs.writeFileSync(base + '.approval', JSON.stringify({ ...credential.approval, repo }), opts);
}

function restore(base: string, o: Options, taskId: number, treePath: string, shared?: ReturnType<typeof pinWorkspace>) {
  const approval = JSON.parse(fileText(base + '.approval'));
  check(approval.workspaceId === o.workspaceId && approval.workspacePath === o.workspace
    && approval.generation === o.generation && approval.taskId === taskId && approval.treePath === treePath);
  const result = reopenWorkspaceCredential(fileText(base + '.credential'), () => approval, shared);
  check(result && (!shared || approval.repo === repository(treePath)));
  return result;
}

async function copy(o: Options, dir: string, valid: () => boolean) {
  const source = repository(o.workspace);
  const env = {
    SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: osNull,
    GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: o.root,
  };
  async function git(...args: string[]) {
    check(valid());
    await run(o.git, ['-c', `core.hooksPath=${osNull}`, '-c', 'core.symlinks=false', '-c', 'gc.auto=0', ...args],
      { cwd: o.root, env, windowsHide: true, timeout: 120000, maxBuffer: 256 * 1024 });
  }
  await git('clone', '--quiet', '--local', '--no-hardlinks', '--no-checkout', '--no-recurse-submodules',
    '--template=', '--config', `core.hooksPath=${osNull}`, '--config', 'core.symlinks=false', '--', o.workspace, dir);
  check(valid() && repository(o.workspace) === source);
  repository(dir);
  await git('-C', dir, 'remote', 'remove', 'origin');
  check(valid());
  const repo = repository(dir);
  await git('-C', dir, 'reset', '--quiet', '--hard', 'HEAD');
  check(valid() && repository(o.workspace) === source && repository(dir) === repo);
}

const osNull = process.platform === 'win32' ? 'NUL' : '/dev/null';

export function createTaskTrees(options: Options, authorized?: () => boolean): {
  authority: WorkspaceAuthority;
  prepareTask(task: HubTask): Promise<boolean>;
  restoreTask(task: HubTask): Promise<boolean>;
} {
  const o = { ...options };
  const { root, workspace, workspaceId, generation } = o;
  check(isAbsolute(o.git) && fs.statSync(o.git).isFile());
  // 私有根作为独立锚点，不进入任务登记。即使没有活动树也固定工作空间身份。
  const anchor = join(root, 'workspace');
  const initial = pinWorkspace(workspaceId, workspace);
  const rootPin = pinTaskTree(1, initial, root);
  const binding = issueWorkspaceCredential(initial, rootPin, generation);
  check(binding);
  if (!exists(anchor + '.approval')) {
    check(!fs.readdirSync(root).length);
    persist(anchor, binding);
  }
  const { grant, tree: privateRoot } = restore(anchor, o, 1, root);
  const guard = new LocalWorkspaceAuthority(() => ({ grants: [grant], trees: [privateRoot] }));
  const trees = new Map<number, RegisteredTree>();
  const pending = new Map<number, Promise<boolean>>();
  const live = () => {
    try {
      return guard.registered(1) === privateRoot && fileText(anchor + '.credential') === binding.encoded
        && fileText(anchor + '.approval') === JSON.stringify({ ...binding.approval, repo: '' });
    } catch { return false; }
  };
  // 账号不可用时撤回任务授权，但仍须保留私有根防重叠保护。
  const allowed = () => live() && (!authorized || authorized() === true);
  const local = new LocalWorkspaceAuthority(() => ({ grants: allowed() ? [grant] : [], trees: [...trees.values()] }));
  function registered(id: number) {
    const tree = local.registered(id);
    if (!tree) return;
    try {
      restore(join(root, `task-${id}`), o, id, tree.path, grant);
      return tree;
    } catch { return; }
  }
  const authority: WorkspaceAuthority = {
    grants: () => local.grants(), registered,
    inspect(dir) {
      const entry = local.inspect(dir);
      return entry && 'taskId' in entry ? registered(entry.taskId) : entry;
    },
    allowsLocalRoot: dir => live() && guard.allowsLocalRoot(dir),
    isolatedFrom: (tree, roots) => registered(tree.taskId) === tree && local.isolatedFrom(tree, roots),
  };

  function matches(task: HubTask) {
    return Number.isSafeInteger(task?.id) && task.id > 0 && task.workspaceId === workspaceId;
  }
  function reopen(id: number) {
    if (trees.has(id)) return !!registered(id);
    const base = join(root, `task-${id}`);
    const { tree } = restore(base, o, id, base + '.tree', grant);
    trees.set(id, tree);
    return !!registered(id);
  }
  // 已受理或受理结果未知的原信，只能查证，不能借首次准备补齐缺证。
  async function restoreTask(task: HubTask) {
    try { return matches(task) && !pending.has(task.id) && allowed() && reopen(task.id); }
    catch { return false; }
  }
  async function prepare(id: number) {
    if (!allowed()) return false;
    const base = join(root, `task-${id}`), dir = base + '.tree';
    if (!trees.has(id) && !exists(base + '.approval')) {
      check(!exists(base + '.credential'));
      // mkdir 独占占号；崩溃残留和来源未知的目录均不得接管或删除。
      fs.mkdirSync(dir, { mode: 0o700 });
      const pin = pinTaskTree(id, grant, dir);
      const valid = () => allowed() && !!issueWorkspaceCredential(grant, pin, generation);
      await copy(o, dir, valid);
      const credential = issueWorkspaceCredential(grant, pin, generation);
      check(credential && allowed());
      persist(base, credential, repository(dir));
    }
    return reopen(id);
  }
  function prepareTask(task: HubTask) {
    if (!matches(task)) return Promise.resolve(false);
    const id = task.id;
    const active = pending.get(id);
    if (active) return active;
    const result = prepare(id).catch(() => false).finally(() => pending.delete(id));
    pending.set(id, result);
    return result;
  }
  return { authority, prepareTask, restoreTask };
}
