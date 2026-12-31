/// <reference lib="es2023.collection" />
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { artifactSemantics } from './artifactSemantics.js';
import type { HubTask } from './contract.js';
import type { HubInvocation } from './executionGate.js';
import type { EvidenceAuthority, EvidenceRequest } from './hostProducers.js';
import type { HubResource } from './policy.js';
import { canImplement } from './rules.js';
import type { RunGrant } from './runCollector.js';
import type { RegisteredTree } from './workspace.js';

export type Probe = NonNullable<ReturnType<EvidenceAuthority['probe']>>['plan'];
type Options = {
  git: string;
  task(id: number): HubTask | undefined;
  tree(id: number): RegisteredTree | undefined;
  current(id: string): boolean;
  /** 仅首次授权可恢复持久代次；跨重启撤权由宿主持久换代。 */
  grantId?(tree: RegisteredTree): string;
  /** 任务的原始基线，不随重做提交推进。 */
  base?(tree: RegisteredTree): string;
  plan(request: Readonly<EvidenceRequest>): Probe | undefined;
};
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const text = (s: string) => typeof s === 'string' && !!s.trim() && !s.includes('\0');

// 私有独立克隆。只对可直接复核的 detached HEAD / 普通松散分支复用 Git 的结果。
function looseHead(meta: string) {
  function read(file: string) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.size <= 4096) return readFileSync(file, 'utf8').trim();
  }
  const head = read(join(meta, 'HEAD'));
  if (head && oid.test(head)) return head;
  const branch = head?.match(/^ref: (refs\/heads\/[\w./-]+)$/)?.[1];
  if (branch && !branch.includes('..')) return read(join(meta, branch));
}

type Target = { commit: string; base: string };
function target(git: string, cwd: string, previous?: Target): Target | undefined {
  const meta = join(cwd, '.git');
  if (!isAbsolute(git) || !isAbsolute(cwd) || realpathSync(cwd) !== cwd || !lstatSync(meta).isDirectory()) return;
  if (previous && looseHead(meta) === previous.commit) return previous;
  const line = execFileSync(git, ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'log', '-1',
    '--no-show-signature', '--format=%H %P', 'HEAD', '--'], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 3000, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'pipe'],
    env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_DIR: meta, GIT_WORK_TREE: cwd,
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_ALLOW_PROTOCOL: '',
      GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: dirname(cwd) },
  }).trim();
  const [commit, base = commit] = line.split(' ');
  if (oid.test(commit) && oid.test(base)) return { commit, base };
}

type Claim = {
  tree: RegisteredTree; original: HubInvocation; resource: HubResource; plan: Probe;
  grant: RunGrant; retired: AbortSignal; revoke: AbortController;
};

/** current 核验原架构师会话；具体主调用由 captureFor 另行核验。仅宿主可提供 plan。 */
export function createProjectEvidence({ git, task, tree, current, plan, grantId: restore, base }: Options): EvidenceAuthority {
  const claims = new WeakMap<symbol, Claim>();
  // 按任务而非树记首次授权：撤权后即使更换树身份，也不能再从回调领回旧代。
  const restored = new Map<number, symbol>();
  const epochs = new WeakMap<symbol, { tree: RegisteredTree; owner: string; id: string; instanceId: string; head: Target }>();

  function inspect(t: RegisteredTree) {
    try {
      const live = tree(t.taskId), a = task(t.taskId);
      const epoch = epochs.get(t.identity);
      if (epoch && (!isDeepStrictEqual(live, epoch.tree) || !a || a.owners.architect !== epoch.owner)) {
        epochs.delete(t.identity);
        return;
      }
      if (!live || !isDeepStrictEqual(live, t) || typeof t.identity !== 'symbol' || typeof t.workspace !== 'symbol'
        || t.identity === t.workspace || !a?.baseline || a.id !== t.taskId || a.workspaceId !== t.workspaceId
        || !positive(a.id) || !positive(a.revision) || !positive(a.requirement) || !text(a.workspaceId)
        || !text(a.owners.architect) || !text(a.owners.analyst) || a.owners.analyst === a.owners.architect
        || !['design', 'review', 'build', 'acceptance', 'delivery'].includes(a.phase)) return;
      if (current(a.owners.architect) !== true) {
        epochs.delete(t.identity);
        return;
      }
      const contract = a.contract + (a.phase === 'design' ? 1 : 0);
      const version = a.submission + (a.phase === 'acceptance' || a.phase === 'delivery' ? 0 : 1);
      if (!positive(version) || !positive(a.contract + 1) || !Number.isSafeInteger(contract)) return;
      const head = target(git, t.path, epoch?.head);
      if (!head) return;
      const baseline = base ? base(t) : head.base;
      if (typeof baseline !== 'string' || baseline.length !== head.commit.length || !oid.test(baseline)) return;
      const instanceId = epoch?.instanceId ?? randomUUID();
      let grantId = epoch?.id ?? instanceId;
      if (!epoch && restore) {
        const previous = restored.get(a.id);
        if (!previous) {
          grantId = restore(t);
          if (!text(grantId) || grantId.length > 4096) return;
        } else epochs.delete(previous);
        restored.set(a.id, t.identity);
      }
      if (epoch) epoch.head = head;
      else epochs.set(t.identity, { tree: { ...t }, owner: a.owners.architect, id: grantId, instanceId, head });
      const grant: RunGrant = { taskId: a.id, workspaceId: a.workspaceId, architectSessionId: a.owners.architect,
        requirement: a.requirement, contract, version, commit: head.commit, base: baseline,
        environment: `node-${process.version}-${process.platform}-${process.arch}`,
        sourceId: 'project-evidence', grantId, instanceId, semantics: artifactSemantics(a) };
      return { task: a, grant };
    } catch {
      epochs.delete(t.identity);
      return;
    }
  }

  function live(key: symbol, expected?: RegisteredTree) {
    const c = claims.get(key);
    if (!c || c.retired.aborted || (expected && !isDeepStrictEqual(expected, c.tree))) return;
    const now = inspect(c.tree);
    if (now && now.task.revision === c.original.revision && isDeepStrictEqual(now.grant, c.grant)
      && permitted(now.task, c.plan.kind) && !c.retired.aborted) return c;
    c.revoke.abort();
    claims.delete(key);
  }
  function permitted(a: HubTask, kind: EvidenceRequest['kind']) {
    return kind === 'proposal' ? a.phase === 'design' : kind === 'run'
      && canImplement(a, { role: 'architect', sessionId: a.owners.architect });
  }

  return {
    git,
    claim(input, signal) {
      const { taskId, revision, sessionId, operationId, kind } = input;
      if (signal.aborted || !positive(taskId) || !positive(revision) || !text(sessionId) || !text(operationId)
        || (kind !== 'proposal' && kind !== 'run') || Object.keys(input).some(k =>
          !['taskId', 'revision', 'sessionId', 'operationId', 'kind'].includes(k))) return;
      const owner = task(taskId);
      if (!owner || owner.id !== taskId || owner.revision !== revision || owner.owners.architect !== sessionId
        || !permitted(owner, kind)) return;
      const registered = tree(taskId);
      if (!registered || registered.taskId !== taskId) return;
      const pinned = { ...registered };
      const state = inspect(pinned);
      if (!state || state.task.revision !== revision
        || state.grant.architectSessionId !== sessionId || !permitted(state.task, kind)) return;
      const selected = plan(Object.freeze({ taskId, revision, sessionId, operationId, kind }));
      if (!selected || selected.kind !== kind || signal.aborted) return;
      const key = Symbol(), revoke = new AbortController();
      const resource: HubResource = Object.freeze({ handle: key, effect: kind === 'proposal' ? 'read' : 'test' });
      const original: HubInvocation = Object.freeze({ taskId, revision, ownerId: sessionId, sessionId, tree: pinned.identity,
        runner: 'owner', request: Object.freeze({ kind: 'tool', resource }) });
      claims.set(key, { tree: pinned, original, resource, grant: state.grant, plan: structuredClone(selected),
        revoke, retired: AbortSignal.any([signal, revoke.signal]) });
      if (live(key)) return key;
    },
    original: key => live(key)?.original,
    current(key) {
      const c = live(key);
      if (!c) return;
      const { request: _, ...binding } = c.original;
      return { ...binding, allowed: true, readOnly: c.plan.kind === 'proposal' };
    },
    child: () => undefined,
    grant(key, t) {
      const c = live(key, t);
      if (!c) return;
      const { taskId, revision, ownerId, tree } = c.original;
      return { taskId, revision, ownerId, tree, workspaceId: t.workspaceId, kind: 'isolated', resources: new Set([c.resource]) };
    },
    resource: (t, handle) => live(handle, t)?.resource,
    probe(resource) {
      const c = live(resource.handle);
      if (c && c.resource === resource) return { plan: structuredClone(c.plan), retired: c.retired };
    },
    grantFor: t => inspect(t)?.grant,
  };
}
