import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MergeRequest } from './merge.js';
import { syntheticMergeGit, type MergeGitAuthority, type SyntheticRegistration } from './mergeGit.js';

const created = new Set<string>();
afterEach(() => {
  for (const directory of created) {
    const temp = realpathSync(tmpdir());
    if (path.dirname(directory) !== temp || !path.basename(directory).startsWith('cosyee-hub-merge-')
      || realpathSync(directory) !== directory) throw new Error('拒绝删除非本测试临时目录');
    rmSync(directory, { recursive: true });
    created.delete(directory);
  }
});

function fixture() {
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), 'cosyee-hub-merge-'));
  created.add(directory);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'Synthetic', GIT_COMMITTER_NAME: 'Synthetic',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  function git(args: string[], input = '') {
    return execFileSync('git', args, { cwd: directory, input, env, encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
  }
  git(['init', '--bare', '--template=', '--object-format=sha1', '--initial-branch=target', '.']);
  const target = 'refs/heads/target';
  const source = 'refs/heads/task';
  const receipt = 'refs/hub/merge/7/9';
  function commit(text: string, ...parents: string[]) {
    const blob = git(['hash-object', '-w', '--stdin'], text);
    const tree = git(['mktree'], `100644 blob ${blob}\tfile\n`);
    return git(['commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-m', text]);
  }
  const base = commit('base');
  const head = commit('head', base);
  git(['update-ref', target, base]);
  git(['update-ref', source, head]);
  const request: MergeRequest = { id: 'hub:merge:7:9', taskId: 7, workspaceId: 'ws', revision: 9,
    approved: { base, commit: head, requirement: 1, contract: 0, version: 1, choices: [], risks: [], summary: '排序',
      evidence: [{ criterion: '升序', environment: '合成', method: '点击', result: 'pass', wiring: '列表',
        log: { ref: 'log', digest: 'digest' } }] } };
  const registered: SyntheticRegistration = { directory, identity: Symbol(), taskId: 7, workspaceId: 'ws',
    synthetic: true, target, source };
  const original = structuredClone(request);
  const live = structuredClone(request);
  const host: MergeGitAuthority = { registered: () => registered, approval: () => original, current: async () => live };
  const port = syntheticMergeGit(host);
  const read = (ref: string) => git(['rev-parse', '--verify', ref]);
  return { host, port, registered, git, read, commit, request, live, target, source, receipt, base, head };
}

describe('临时隔离裸仓合并端口', { timeout: 30000 }, () => {
  it('指定双亲、任务树和持久原号；重开后目标继续前进仍可核账，重复申请不动引用', async () => {
    const { port, host, git, read, commit, request, target, source, receipt, base, head } = fixture();
    expect(await port.inspect(request)).toMatchObject({ base, head, ancestor: true });
    expect(await port.reconcile(request)).toBe('unknown');
    expect(await port.apply(request)).toBe('accepted');
    const merged = read(target);
    expect(read(receipt)).toBe(merged);
    expect(read(source)).toBe(head);
    expect(read(`${merged}^{tree}`)).toBe(read(`${head}^{tree}`));
    expect(git(['show', '-s', '--format=%P', merged])).toBe(`${base} ${head}`);
    const later = commit('later', merged);
    git(['update-ref', target, later, merged]);
    const reopened = syntheticMergeGit(host);
    expect(await reopened.reconcile(request)).toEqual({ id: request.id, commit: merged, parents: [base, head] });
    expect(await reopened.apply(request)).toBe('unknown');
    expect(read(target)).toBe(later);
    expect(read(receipt)).toBe(merged);
  });

  it('登记缺失、审批不符、分支注入、目录越界均不受理', async () => {
    const { port, host, request, registered, read, target, base } = fixture();
    host.registered = () => undefined;
    expect(await port.apply(request)).toBe('unknown');
    host.registered = () => registered;
    expect(await port.apply({ ...request, workspaceId: 'other' })).toBe('unknown');
    expect(await port.apply({ ...request, approved: { ...request.approved, version: 2 } })).toBe('unknown');
    registered.source += '\nupdate refs/heads/other';
    expect(await port.apply(request)).toBe('unknown');
    registered.source = 'refs/heads/task';
    const directory = registered.directory;
    registered.directory = path.dirname(directory);
    expect(await port.inspect(request)).toBe('unknown');
    registered.directory = directory;
    host.approval = () => undefined;
    expect(await port.apply(request)).toBe('unknown');
    expect(read(target)).toBe(base);
  });

  it('生成结果后再次核验证据，失效原号不可复用', async () => {
    const { host, port, live, request, target, read, base } = fixture();
    let checks = 0;
    host.current = async () => {
      if (++checks === 2) live.approved.evidence[0]!.log.digest = 'changed';
      return live;
    };
    expect(await port.apply(request)).toBe('stale');
    expect(await port.reconcile(request)).toBe('stale');
    host.current = async () => request;
    expect(await port.apply(request)).toBe('unknown');
    expect(read(target)).toBe(base);
  });

  it.each(['target', 'source'])('最终读取之后 %s 被并发推进，整笔引用事务失败', async which => {
    const { host, port, live, request, target, source, read, base, head, git, commit, receipt } = fixture();
    const other = commit('other', head);
    let checks = 0;
    host.current = async () => {
      if (++checks === 2) git(['update-ref', which === 'target' ? target : source, other]);
      return live;
    };
    expect(await port.apply(request)).toBe('unknown');
    expect(read(target)).toBe(which === 'target' ? other : base);
    expect(git(['for-each-ref', receipt])).toBe('');
    expect(await port.reconcile(request)).toBe('unknown');
  });

  it('目标仅通过第二父链包含回执，不冒充原号合入事实', async () => {
    const { port, request, git, read, commit, base, target } = fixture();
    expect(await port.apply(request)).toBe('accepted');
    git(['update-ref', target, commit('side', base, read(target))]);
    expect(await port.reconcile(request)).toBe('unknown');
  });
});
