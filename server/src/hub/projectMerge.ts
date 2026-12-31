import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import type { MergeGit, MergeRequest } from './merge.js';
import type { RegisteredTree } from './workspace.js';

interface Options {
  git: string;
  workspace: string;
  workspaceId: string;
  tree(id: number): RegisteredTree | undefined;
  current(): boolean;
}
const run = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const nil = process.platform === 'win32' ? 'NUL' : '/dev/null';
const flags = ['-c', `core.hooksPath=${nil}`, '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'commit.gpgSign=false'];
const env = { SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nil,
  GIT_ATTR_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file', GIT_AUTHOR_NAME: 'Hub', GIT_COMMITTER_NAME: 'Hub',
  GIT_AUTHOR_EMAIL: 'hub@localhost.invalid', GIT_COMMITTER_EMAIL: 'hub@localhost.invalid' };
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('无法核实本机合入现场');
}
function pin(dir: string) {
  check(isAbsolute(dir));
  const meta = join(dir, '.git');
  const dirs = [dir, meta, join(meta, 'objects'), join(meta, 'refs')].map(p => {
    const s = fs.lstatSync(p, { bigint: true });
    check(s.isDirectory() && s.ino && fs.realpathSync.native(p) === p);
    return `${s.dev}:${s.ino}:${s.birthtimeNs}`;
  });
  for (const name of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates', 'info/grafts', 'shallow']) {
    check(!fs.lstatSync(join(meta, name), { throwIfNoEntry: false }));
  }
  const file = join(meta, 'config'), stat = fs.lstatSync(file);
  check(stat.isFile() && stat.size <= 65536);
  const config = fs.readFileSync(file, 'utf8');
  check(!/^\s*\[\s*(?:include(?:if)?|filter|url|submodule|extensions)\b/im.test(config)
    && !/^\s*(?:worktree|sparsecheckout|sshcommand|proxycommand|alternateRefsCommand)\b/im.test(config));
  return JSON.stringify([dirs, config]);
}

// prepare 后 Git 持有目标引用和回执锁；中途失败只中止引用事务，不强制还原用户文件。
async function publish(o: Options, commands: string, checkout: () => Promise<void>, guard: () => void) {
  const child = spawn(o.git, [...flags, 'update-ref', '--stdin', '--no-deref'],
    { cwd: o.workspace, env, windowsHide: true, timeout: 120000 });
  const closed = new Promise<boolean>(resolve => {
    child.on('error', () => resolve(false));
    child.on('close', code => resolve(code === 0));
  });
  child.stderr.resume();
  child.stdin.on('error', () => child.kill());
  try {
    const prepared = new Promise<boolean>(resolve => {
      let output = '';
      child.stdout.on('data', chunk => {
        output += chunk;
        if (output.includes('prepare: ok\n')) resolve(true);
      });
    });
    child.stdin.write(`start\n${commands}prepare\n`);
    check(await Promise.race([prepared, closed.then(() => false)]));
    await checkout();
    guard();
    child.stdin.end('commit\n');
    check(await closed);
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end('abort\n');
    await closed;
  }
}

/** 只交给 executeMerge：用户批准、占号和证据存储由受信宿主核验，不作为外部命令入口。 */
export function createProjectMerge(options: Options): MergeGit {
  const o = { ...options }, source = o.workspace;
  check(isAbsolute(o.git) && fs.statSync(o.git).isFile() && o.workspaceId.trim());
  const sourcePin = pin(source);
  // inspect 和 apply 收到的请求是不同副本。仅持有一次性、同代、同分支的检查结果。
  const tickets = new Map<string, { identity: symbol; workspace: symbol; digest: string; treePin: string }>();
  function open(input: MergeRequest) {
    const r = structuredClone(input), { id, taskId, revision, approved: d, reviewed } = r;
    check([taskId, revision, d.version, d.requirement].every(n => Number.isSafeInteger(n) && n > 0)
      && id === `hub:merge:${taskId}:${revision}` && r.workspaceId === o.workspaceId
      && oid.test(d.base) && oid.test(d.commit) && d.base !== d.commit && d.base.length === d.commit.length
      && d.evidence.length && d.evidence.every(e => e.result === 'pass')
      && (d.contract === 0 ? !reviewed : reviewed?.version === d.contract && reviewed.requirement === d.requirement));
    check(o.current());
    const entry = o.tree(taskId);
    check(entry && entry.taskId === taskId && entry.workspaceId === r.workspaceId
      && typeof entry.identity === 'symbol' && typeof entry.workspace === 'symbol' && entry.identity !== entry.workspace);
    const { path: dir, identity, workspace } = entry;
    check([relative(dir, source), relative(source, dir)].every(p => isAbsolute(p) || /^\.\.(?:[\\/]|$)/.test(p)));
    const treePin = pin(dir);
    function guard() {
      const live = o.tree(taskId);
      check(live && live.identity === identity && live.workspace === workspace && live.taskId === taskId
        && live.workspaceId === r.workspaceId && live.path === dir && pin(source) === sourcePin && pin(dir) === treePin && o.current());
    }
    async function git(cwd: string, ...args: string[]) {
      guard();
      const { stdout } = await run(o.git, [...flags, ...args], { cwd, env, windowsHide: true, timeout: 90000, maxBuffer: 1024 * 1024 });
      return stdout.trimEnd();
    }
    const project = (...args: string[]) => git(source, ...args);
    const receipt = `refs/hub/merge/${taskId}/${revision}`;
    const message = (branch: string) => `${id} ${createHash('sha256').update(JSON.stringify([branch, r])).digest('hex')}`;
    async function branchOf(cwd: string) {
      const branch = await git(cwd, 'symbolic-ref', '--no-recurse', 'HEAD');
      check(/^refs\/heads\/[^\s]+$/.test(branch));
      return branch;
    }
    async function clean(cwd: string) {
      const meta = join(cwd, '.git');
      if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'index.lock']
        .some(name => fs.existsSync(join(meta, name)))) return false;
      // status 会跳过 assume-unchanged / skip-worktree；流式检查索引，不保留路径清单。
      guard();
      const child = spawn(o.git, [...flags, 'ls-files', '-v', '--stage', '-z'],
        { cwd, env, windowsHide: true, timeout: 90000, stdio: ['ignore', 'pipe', 'ignore'] });
      const done = new Promise<boolean>(resolve => {
        child.on('error', () => resolve(false));
        child.on('close', code => resolve(code === 0));
      });
      let tail = '';
      for await (const chunk of child.stdout) {
        const text = tail + chunk.toString('latin1');
        const end = text.lastIndexOf('\0') + 1;
        tail = text.slice(end);
        if (tail.length > 65536 || /(?:^|\0)(?!H (?:100644|100755|120000) )[^\0]/.test(text.slice(0, end))) {
          child.kill();
          await done;
          return false;
        }
      }
      check(await done && !tail);
      return !await git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none');
    }
    async function inspect() {
      const [base, head, target, from, projectClean, taskClean] = await Promise.all([
        project('rev-parse', '--verify', 'HEAD'), git(dir, 'rev-parse', '--verify', 'HEAD'),
        branchOf(source), branchOf(dir), clean(source), clean(dir),
      ]);
      const ancestor = base === d.base && head === d.commit && target === from && projectClean && taskClean
        && await git(dir, 'merge-base', base, head) === base;
      guard();
      return { base, head, ancestor, evidence: d.evidence, reviewed, target };
    }
    async function reconcile() {
      const branch = await branchOf(source);
      const commit = await project('rev-parse', '--verify', receipt);
      check(oid.test(commit));
      const [tree, body, history] = await Promise.all([
        project('rev-parse', `${d.commit}^{tree}`), project('show', '-s', '--no-notes', '--format=%T%n%P%n%B', commit),
        project('rev-list', '--first-parent', '--max-count=4096', branch),
      ]);
      check(body === `${tree}\n${d.base} ${d.commit}\n${message(branch)}` && history.split('\n').includes(commit));
      guard();
      return { id, commit, parents: [d.base, d.commit] };
    }
    async function apply() {
      const ticket = tickets.get(id);
      tickets.delete(id);
      check(ticket && ticket.identity === identity && ticket.workspace === workspace && ticket.treePin === treePin);
      const before = await inspect();
      check(before.ancestor && ticket.digest === message(before.target));
      const branch = before.target;
      // 仅导入已批准对象，不落 FETCH_HEAD、远程跟踪分支或标签。
      await project('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules',
        '--no-auto-maintenance', '--refmap=', '--', dir, d.commit);
      const tree = await project('rev-parse', `${d.commit}^{tree}`);
      check(oid.test(tree));
      const merge = await project('commit-tree', tree, '-p', d.base, '-p', d.commit, '-m', message(branch));
      check(oid.test(merge));
      guard();
      await publish(o, `update ${branch} ${merge} ${d.base}\ncreate ${receipt} ${merge}\n`, async () => {
        const live = await inspect();
        check(live.ancestor && live.target === branch);
        // 双树检出保留并发编辑，拒绝覆盖未跟踪文件；不用 reset --hard。
        await project('read-tree', '-m', '-u', d.base, merge);
        check(await project('write-tree') === tree && await git(dir, 'rev-parse', 'HEAD') === d.commit
          && await branchOf(dir) === branch && await clean(dir));
        await project('diff-files', '--quiet', '--ignore-submodules=none');
        check(!await project('ls-files', '--others', '--exclude-standard', '-z') && await branchOf(source) === branch);
      }, guard);
      return 'accepted' as const;
    }
    async function issue() {
      tickets.delete(id);
      const { target, ...live } = await inspect();
      if (live.ancestor) {
        if (tickets.size >= 256) tickets.delete(tickets.keys().next().value!);
        tickets.set(id, { identity, workspace, digest: message(target), treePin });
      }
      return live;
    }
    return { inspect: issue, apply, reconcile };
  }
  return {
    async inspect(r) { try { return await open(r).inspect(); } catch { return 'unknown'; } },
    async apply(r) { try { return await open(r).apply(); } catch { return 'unknown'; } },
    async reconcile(r) { try { return await open(r).reconcile(); } catch { return 'unknown'; } },
  };
}
