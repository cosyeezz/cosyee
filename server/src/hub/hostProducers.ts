import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { artifactSemantics } from './artifactSemantics.js';
import type { HubRuntimeHost } from './assembly.js';
import { HubError } from './contract.js';
import { HubExecutionGate, type ExecutionHost } from './executionGate.js';
import type { HubResource } from './policy.js';
import type { ProposalObservation, ProposalPort, ProposalTarget } from './proposalCollector.js';
import type { RunGrant, RunObservation, RunPort } from './runCollector.js';
import type { RegisteredTree } from './workspace.js';

type Attach = Parameters<HubRuntimeHost['attachChannel']>;
type Probe = { kind: 'proposal'; file: string; text?: string; wiring: readonly string[] } | {
  kind: 'run'; code: string; expectedStdout: string; timeoutMs: number; method?: string; unobserved?: string;
  criterion: string; wiring: string; covers: readonly string[];
};
/** 管理器独立登记精确资源及只读探针。更换目标必须换资源，撤权同步 abort。 */
export interface EvidenceRequest {
  taskId: number; revision: number; sessionId: string; operationId: string; kind: 'proposal' | 'run';
}
export interface EvidenceAuthority extends Omit<ExecutionHost, 'perform'> {
  /** 按宿主登记的探针签发原调用，不接受模型提供的探针、脚本或路径。 */
  claim?(request: Readonly<EvidenceRequest>, signal: AbortSignal): symbol | undefined;
  git: string;
  grantFor(tree: RegisteredTree): RunGrant | undefined;
  probe(resource: HubResource): { plan: Probe; retired: AbortSignal } | undefined;
}
function check(ok: unknown): asserts ok {
  if (!ok) throw new HubError(403, '无法核实工件来源或执行权限');
}
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const exec = promisify(execFile);
const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot } : {};

async function snapshot(git: string, cwd: string, signal: AbortSignal) {
  check(path.isAbsolute(git) && await realpath(cwd) === cwd);
  // 仓库元数据及 git 可执行文件由管理器保护，不继承宿主 Git 定向或外部配置。
  const read = async (...args: string[]) => (await exec(git, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, signal, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, encoding: 'buffer', windowsHide: true,
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_ALLOW_PROTOCOL: '', GIT_CEILING_DIRECTORIES: path.dirname(cwd), GIT_TERMINAL_PROMPT: '0' },
  })).stdout;
  const [root, head, gitDir, common] = (await read('rev-parse', '--show-toplevel', 'HEAD', '--absolute-git-dir',
    '--path-format=absolute', '--git-common-dir')).toString().trimEnd().split(/\r?\n/);
  check(root && path.resolve(root) === cwd && head && /^(?:[\da-f]{40}|[\da-f]{64})$/.test(head));
  const status = await read('status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none');
  check(gitDir && common && path.isAbsolute(gitDir) && path.isAbsolute(common));
  return { head, statusDigest: sha(status), dirty: status.length !== 0, gitDir: path.resolve(gitDir), common: path.resolve(common) };
}

// 关联工作树的 HEAD 在独立 gitDir；分支引用还可能位于共享仓库。只监听共享引用，不递归扫描对象库。
function monitor(root: string, git: Awaited<ReturnType<typeof snapshot>>, cancel: AbortController) {
  const watchers: FSWatcher[] = [];
  const abort = () => cancel.abort();
  const close = () => { for (const watcher of watchers) watcher.close(); };
  const observe = (dir: string, recursive: boolean, match?: RegExp) => {
    const watcher = watch(dir, { recursive }, (_, name) => {
      if (!name || !match || match.test(name)) abort();
    });
    watchers.push(watcher);
    watcher.on('error', abort).on('close', abort);
  };
  try {
    observe(root, true);
    const outside = (p: string) => !p.startsWith(root + path.sep);
    if (outside(git.gitDir)) observe(git.gitDir, false, /^(HEAD|index|refs)(\.|$)/i);
    if (outside(git.common)) {
      observe(git.common, false, /^(packed-refs|refs|reftable)(\.|$)/i);
      observe(path.join(git.common, 'refs'), true);
    }
    return close;
  } catch (error) { close(); throw error; }
}

async function design(root: string, file: string) {
  const parts = file.split('/');
  check(parts.length <= 32 && parts.every(p => p && !/[\\:\0]/.test(p) && !/[. ]$/.test(p) && p.toLowerCase() !== '.git'));
  let name = root;
  for (const part of parts) {
    name = path.join(name, part);
    check(!(await lstat(name)).isSymbolicLink());
  }
  const before = await lstat(name, { bigint: true });
  check(before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= 262144n && await realpath(name) === name);
  const fd = await open(name, 'r');
  try {
    const same = async () => {
      const s = await fd.stat({ bigint: true });
      check(s.dev === before.dev && s.ino === before.ino && s.size === before.size && s.ctimeNs === before.ctimeNs
        && s.mtimeNs === before.mtimeNs && s.nlink === 1n && await realpath(name) === name);
    };
    await same();
    const bytes = Buffer.alloc(Number(before.size));
    check((await fd.read(bytes)).bytesRead === bytes.length);
    await same();
    const current = await lstat(name, { bigint: true });
    check(!current.isSymbolicLink() && current.dev === before.dev && current.ino === before.ino && current.nlink === 1n);
    return bytes;
  } finally { await fd.close(); }
}

async function execute(plan: Extract<Probe, { kind: 'run' }>, cwd: string, signal: AbortSignal,
  git: Awaited<ReturnType<typeof snapshot>>) {
  check(Number.isSafeInteger(plan.timeoutMs) && plan.timeoutMs >= 1 && plan.timeoutMs <= 120000
    && plan.code.trim() && Buffer.byteLength(plan.code) <= 8192 && plan.expectedStdout.length > 0
    && plan.expectedStdout.length <= 98304 && !signal.aborted);
  const argv = [process.execPath, '--permission', `--allow-fs-read=${cwd}`, '--no-addons', '--no-global-search-paths',
    '--max-old-space-size=128', '-e', plan.code];
  check(!cwd.includes('*') && !cwd.includes(','));
  const start = performance.now();
  const child = spawn(process.execPath, argv.slice(1), { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const out: Buffer[] = [], err: Buffer[] = [];
  let size = 0, timeout = false, overflow = false, failed = false;
  const kill = () => { child.kill('SIGKILL'); };
  const fail = () => { failed = true; kill(); };
  const timer = setTimeout(() => { timeout = true; kill(); }, plan.timeoutMs);
  const save = (chunks: Buffer[]) => (b: Buffer) => {
    if ((size += b.length) > 96 * 1024) { overflow = true; kill(); return; }
    chunks.push(b);
  };
  child.stdout.on('data', save(out)).on('error', fail);
  child.stderr.on('data', save(err)).on('error', fail);
  signal.addEventListener('abort', kill, { once: true });
  try {
    await new Promise<void>(resolve => {
      child.on('error', () => { failed = true; });
      child.once('close', () => resolve());
    });
  } finally { clearTimeout(timer); signal.removeEventListener('abort', kill); }
  check(!failed && !overflow && !signal.aborted);
  const durationMs = performance.now() - start;
  timeout ||= durationMs >= plan.timeoutMs;
  const stdout = Buffer.concat(out), stderr = Buffer.concat(err), exitCode = child.exitCode;
  const failure = timeout ? 'timeout' : child.signalCode ? `signal ${child.signalCode}` : exitCode !== 0 ? `exit ${exitCode}`
    : !stdout.equals(Buffer.from(plan.expectedStdout)) ? 'stdout mismatch' : undefined;
  const reason = failure ?? plan.unobserved;
  // 一行宿主头，随后按长度保留两路原字节；登记库对整个帧再做 SHA-256。
  const header = { argv, cwd, git, exitCode, signal: child.signalCode, durationMs, timeout, reason,
    stdout: stdout.length, stderr: stderr.length, stdoutDigest: sha(stdout), stderrDigest: sha(stderr) };
  const bytes = Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), stdout, stderr]);
  return { bytes, ...header, digest: sha(bytes), assertions: [!failure], entryObserved: !plan.unobserved && !failure,
    method: plan.method ?? 'node -e / exact stdout', criterion: plan.criterion, wiring: plan.wiring, covers: [...plan.covers] };
}

export class HubProposalSource implements ProposalPort {
  private readonly pending = new Map<symbol, { target: ProposalTarget; observation?: ProposalObservation }>();
  target(id: number, workspace: string) {
    for (const { target } of this.pending.values()) {
      if (target.grant.taskId === id && target.grant.workspaceId === workspace) return structuredClone(target);
    }
  }
  async consume(key: symbol) {
    const row = this.pending.get(key), result = row?.observation;
    if (row) delete row.observation;
    return result;
  }
  async publish(collect: Attach[1], actual: RunGrant, bytes: Buffer, wiring: readonly string[]) {
    const ref = randomUUID(), key = Symbol(), digest = sha(bytes);
    check(!this.target(actual.taskId, actual.workspaceId));
    this.pending.set(key, { target: { grant: actual, ref, digest, wiring }, observation: { actual, ref, bytes } });
    try { return await collect('proposal', actual.taskId, actual.workspaceId, key); }
    finally { this.pending.delete(key); }
  }
}

export class HubRunSource implements RunPort {
  private readonly pending = new Map<symbol, RunObservation>();
  constructor(readonly current: RunPort['current']) {}
  async consume(key: symbol) {
    const result = this.pending.get(key);
    this.pending.delete(key);
    return result;
  }
  async publish(collect: Attach[1], actual: RunGrant, log: Awaited<ReturnType<typeof execute>>) {
    const key = Symbol();
    this.pending.set(key, { ...log, actual, ref: randomUUID(), missed: [] });
    try { return await collect('run', actual.taskId, actual.workspaceId, key); }
    finally { this.pending.delete(key); }
  }
}

export function createEvidence(authority: EvidenceAuthority) {
  let active: { context: Attach[2]; collect: Attach[1]; stop: AbortController } | undefined;
  const pending = new Set<Promise<unknown>>();
  const proposals = new HubProposalSource();
  const runs = new HubRunSource((id, workspace) => {
    if (!active) return;
    const { store, workspaces } = active.context;
    const task = store.get(id);
    if (!task?.baseline || task.workspaceId !== workspace) return;
    const tree = workspaces.registeredTree(task);
    const grant = tree && authority.grantFor(tree);
    if (grant && grant.taskId === id && grant.workspaceId === workspace && grant.architectSessionId === task.owners.architect
      && grant.requirement === task.requirement && isDeepStrictEqual(grant.semantics, artifactSemantics(task))) return structuredClone(grant);
  });
  async function produce(key: symbol, call?: { request: Readonly<EvidenceRequest>; signal: AbortSignal; current(): boolean }) {
    check(active && pending.size < 4);
    const { context, collect, stop } = active;
    const original = authority.original(key);
    check(original?.runner === 'owner' && 'resource' in original.request);
    const resource = original.request.resource, probe = authority.probe(resource);
    check(probe && !probe.retired.aborted);
    const plan = structuredClone(probe.plan);
    if (call) check(call.current() && call.request.kind === plan.kind && call.request.taskId === original.taskId &&
      call.request.revision === original.revision && call.request.sessionId === original.ownerId && original.sessionId === original.ownerId);
    check(plan.kind === 'proposal' ? resource.effect === 'read' : plan.kind === 'run' && resource.effect === 'test');
    const cancel = new AbortController();
    const signal = AbortSignal.any([stop.signal, probe.retired, cancel.signal, ...(call ? [call.signal] : [])]);
    let pin: { tree: RegisteredTree; actual: RunGrant } | undefined;
    function guarded<T>(action: (tree: RegisteredTree, grant: RunGrant) => T) {
      check(!signal.aborted && (!call || call.current()));
      let result!: T;
      const gate = new HubExecutionGate(context.store, context.workspaces, {
        original: k => authority.original(k), current: k => authority.current(k), grant: (k, t) => authority.grant(k, t),
        child: (k, id) => authority.child(k, id), resource: (t, h) => authority.resource(t, h),
        perform(_, tree, request) {
          const actual = runs.current(tree.taskId, tree.workspaceId), live = authority.probe(resource);
          check(actual && actual.architectSessionId === original!.ownerId && 'resource' in request && request.resource === resource
            && authority.original(key)?.runner === 'owner' && tree.taskId === original!.taskId && tree.identity === original!.tree
            && live?.retired === probe!.retired && isDeepStrictEqual(live.plan, plan) && !signal.aborted);
          pin ??= { tree, actual };
          check(isDeepStrictEqual(pin, { tree, actual }));
          result = action(tree, actual);
          return null;
        },
      });
      gate.execute(key);
      return result;
    }
    const git = authority.git;
    const inspect = () => guarded(tree => snapshot(git, tree.path, signal));
    const timer = setInterval(() => {
      try { guarded(() => {}); } catch { cancel.abort(); }
    }, 250);
    let unwatch: (() => void) | undefined;
    try {
      const before = await inspect();
      const result = await guarded((tree, grant) => {
        check(before.head === grant.commit);
        if (plan.kind === 'proposal') {
          if (plan.text === undefined) return design(tree.path, plan.file);
          check(!plan.file && !!plan.text.trim() && Buffer.byteLength(plan.text) <= 262144);
          return Buffer.from(plan.text);
        }
        check(!before.dirty && context.store.get(tree.taskId)?.contract === grant.contract);
        unwatch = monitor(tree.path, before, cancel);
        return execute(plan, tree.path, signal, before);
      });
      check(isDeepStrictEqual(before, await inspect()));
      const register: Attach[1] = (kind, id, workspace, handle) => collect(kind, id, workspace, handle, () => {
        guarded(() => {});
      });
      return await guarded(async (_, actual) => {
        if (Buffer.isBuffer(result)) {
          check(plan.kind === 'proposal');
          const artifact = await proposals.publish(register, actual, result, plan.wiring);
          return { kind: 'proposal' as const, artifact, length: result.length, git: before };
        }
        const artifact = await runs.publish(register, actual, result);
        return { kind: 'run' as const, artifact, log: result };
      });
    } finally { clearInterval(timer); cancel.abort(); unwatch?.(); }
  }
  return {
    runs: { current: runs.current, consume: runs.consume.bind(runs) },
    proposals: { target: proposals.target.bind(proposals), consume: proposals.consume.bind(proposals) },
    attach(context: Attach[2], collect: Attach[1]) {
      check(!active && context && collect);
      const stop = new AbortController();
      active = { context, collect, stop };
      return () => { if (active?.stop === stop) active = undefined; stop.abort(); };
    },
    async capture(key: symbol, call?: Parameters<typeof produce>[1]) {
      const job = produce(key, call);
      pending.add(job);
      try { return await job; } finally { pending.delete(job); }
    },
    async drainEvidence() { await Promise.allSettled([...pending]); },
  };
}
