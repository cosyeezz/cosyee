import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { MergeGit, MergeRequest } from './merge.js';

/** 仅供隔离合成仓。宿主保证独占登记、目录身份不变、无外部对象库/工作树及不可信配置。 */
export interface SyntheticRegistration {
  directory: string;
  identity: symbol;
  taskId: number;
  workspaceId: string;
  target: string;
  source: string;
  synthetic: true;
}
export interface MergeGitAuthority {
  registered(taskId: number, workspaceId: string): SyntheticRegistration | undefined;
  /** 由可信日志独立取得原批准。apply 还必须验证当前持久占号，冻结许可直至引用事务结束。 */
  approval(taskId: number, revision: number, mode: 'inspect' | 'apply' | 'reconcile'): MergeRequest | undefined;
  /** 从当前登记工件、证据和版本独立重建；无法核实返回 undefined。 */
  current(taskId: number, workspaceId: string): Promise<MergeRequest | undefined>;
}

const sha = /^[a-f0-9]{40}$/;
const branch = /^refs\/heads\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;
function checked(ok: unknown): asserts ok {
  if (!ok) throw new Error('无法核实隔离合并条件');
}

// 不继承 GIT_DIR、对象库、配置注入、用户身份或远程传输设置。
function git(directory: string, args: string[], input = '', allowNegative = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_ALLOW_PROTOCOL: '',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
      GIT_AUTHOR_NAME: 'Hub synthetic', GIT_COMMITTER_NAME: 'Hub synthetic',
      GIT_AUTHOR_EMAIL: 'hub@example.invalid', GIT_COMMITTER_EMAIL: 'hub@example.invalid',
    };
    const child = execFile('git', [`--git-dir=${directory}`, '-c', 'core.hooksPath=' + path.join(directory, 'HEAD'),
      '-c', 'commit.gpgSign=false', ...args], { env, timeout: 10000, maxBuffer: 256 * 1024, windowsHide: true },
    (error, stdout) => {
      if (error && !(allowNegative && error.code === 1)) reject(error);
      else resolve(error ? 'no' : stdout.trim());
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(input);
  });
}

async function open(host: MergeGitAuthority, request: MergeRequest, mode: 'inspect' | 'apply' | 'reconcile') {
  const { id, taskId, workspaceId, revision, approved } = request;
  checked(Number.isSafeInteger(taskId) && taskId > 0 && Number.isSafeInteger(revision) && revision > 0
    && id === `hub:merge:${taskId}:${revision}` && workspaceId.trim() && sha.test(approved.base)
    && sha.test(approved.commit) && approved.base !== approved.commit);
  const registration = host.registered(taskId, workspaceId);
  checked(registration);
  const registered = { ...registration };
  const { directory, source, target } = registered;
  checked(registered.synthetic === true && typeof registered.identity === 'symbol' && registered.taskId === taskId
    && registered.workspaceId === workspaceId && branch.test(source) && branch.test(target)
    && source.toLowerCase() !== target.toLowerCase());
  function authorize() {
    checked(isDeepStrictEqual(host.registered(taskId, workspaceId), registered)
      && isDeepStrictEqual(host.approval(taskId, revision, mode), request));
  }
  authorize();
  const temp = await realpath(tmpdir());
  checked(path.dirname(directory) === temp && /^cosyee-hub-merge-[A-Za-z0-9_-]+$/.test(path.basename(directory))
    && await realpath(directory) === directory && (await stat(directory)).isDirectory());
  const run = (args: string[], input?: string, negative?: boolean) => git(directory, args, input, negative);
  checked(await run(['rev-parse', '--is-bare-repository']) === 'true');
  for (const ref of [source, target]) {
    checked(await run(['symbolic-ref', '-q', ref], '', true) === 'no');
  }
  const receipt = `refs/hub/merge/${taskId}/${revision}`;
  const digest = createHash('sha256').update(JSON.stringify([workspaceId, target, source, approved, request.reviewed])).digest('hex');
  const message = `${id} ${digest}`;
  async function read(ref: string) {
    const oid = await run(['rev-parse', '--verify', ref]);
    checked(sha.test(oid));
    return oid;
  }
  async function inspect() {
    const base = await read(target);
    const head = await read(source);
    const ancestor = await run(['merge-base', '--is-ancestor', base, head], '', true) !== 'no';
    const current = await host.current(taskId, workspaceId);
    authorize();
    checked(current);
    return { base, head, ancestor: ancestor && isDeepStrictEqual(current, request),
      evidence: current.approved.evidence, reviewed: current.reviewed };
  }
  async function apply() {
    const { base, commit: head } = approved;
    async function verify() {
      const live = await inspect();
      return live.base === base && live.head === head && live.ancestor;
    }
    // 用同一个只创建一次的引用封存失效操作；与迟到执行互斥，冲突一律交原号对账。
    async function stale() {
      authorize();
      await run(['update-ref', '--no-deref', '--stdin'], `create ${receipt} ${base}\n`);
      return 'stale' as const;
    }
    if (!await verify()) return stale();
    const tree = await read(`${head}^{tree}`);
    authorize();
    const commit = await run(['commit-tree', tree, '-p', base, '-p', head, '-m', message]);
    checked(sha.test(commit));
    if (!await verify()) return stale();
    authorize();
    await run(['update-ref', '--no-deref', '--stdin'],
      `verify ${source} ${head}\nupdate ${target} ${commit} ${base}\ncreate ${receipt} ${commit}\n`);
    return 'accepted' as const;
  }
  async function reconcile() {
    checked(await run(['symbolic-ref', '-q', receipt], '', true) === 'no');
    const commit = await read(receipt);
    if (commit === approved.base) return 'stale' as const;
    const parents = [approved.base, approved.commit];
    const tree = await read(`${approved.commit}^{tree}`);
    const body = (await run(['show', '-s', '--format=%T%n%P%n%B', commit])).replace(/\r\n/g, '\n');
    checked(body === `${tree}\n${parents.join(' ')}\n${message}`);
    // 不扫描无限历史；超出窗口不判失败、不重做。
    const chain = await run(['rev-list', '--first-parent', '--max-count=4096', target]);
    checked(chain.split(/\r?\n/).includes(commit));
    authorize();
    return { id, commit, parents };
  }
  return { inspect, apply, reconcile };
}

export function syntheticMergeGit(host: MergeGitAuthority): MergeGit {
  return {
    async inspect(request) {
      try { return await (await open(host, structuredClone(request), 'inspect')).inspect(); } catch { return 'unknown'; }
    },
    async apply(request) {
      try { return await (await open(host, structuredClone(request), 'apply')).apply(); } catch { return 'unknown'; }
    },
    async reconcile(request) {
      try { return await (await open(host, structuredClone(request), 'reconcile')).reconcile(); } catch { return 'unknown'; }
    },
  };
}
