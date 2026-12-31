import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { HubRuntimeHost } from './assembly.js';
import { HubError, type HubTask } from './contract.js';
import type { EvidenceRequest } from './hostProducers.js';
import { commitProject } from './projectCommit.js';
import { createProjectEvidence, type Probe } from './projectEvidence.js';
import { createProjectFiles } from './projectFiles.js';
import type { ProjectTool } from './projectTools.js';
import { canImplement } from './rules.js';
import type { RegisteredTree } from './workspace.js';

function check(ok: unknown): asserts ok { if (!ok) throw new HubError(409, '任务版本、文件或验证条件不匹配'); }
function gitAt(git: string, cwd: string, args: string[]) {
  return execFileSync(git, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], { cwd, windowsHide: true,
    timeout: 5000, maxBuffer: 4194304, stdio: ['ignore','pipe','pipe'], encoding: 'utf8', env: {
      SystemRoot: process.env.SystemRoot, GIT_DIR: join(cwd, '.git'), GIT_WORK_TREE: cwd, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '',
    } });
}
const safe = (s: string) => s.length < 256 && /\.(?:txt|md|json|[cm]?[jt]sx?|css|html|vue|py|rs|go|java|toml|ya?ml)$/i.test(s)
  && !/(?:secret|credential|password|private[-_]?key|token|^auth\.)/i.test(s)
  && s.split('/').every(part => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part));
/** 文本探针不能证明应用行为；仅把直接交付的数据文件当作可实测入口。 */
export function directDataEntry(file: string, mode: string, criterion: string, wiring: string) {
  const names = (value: string) => (value.match(/[\p{L}\p{N}_/-]+(?:\.[\p{L}\p{N}_-]+)+/gu) ?? []).filter(safe);
  if (![criterion, wiring].every(value => {
    const files = names(value);
    return files.includes(file) && files.every(f => f === file);
  })) return false;
  if (/点击|渲染|路由|网络|发起请求|跨模块|下游|按钮|页面|重启|调用链|http|\b(?:UI|API|fetch|render|click)\b/i.test(criterion + '\n' + wiring)) return false;
  if (mode === 'json') return file.endsWith('.json') && /导入|加载|import|require/i.test(criterion);
  return mode === 'equals' && /\.(txt|md)$/i.test(file) && /全文|完整内容|逐字|exact|entire/i.test(criterion);
}
function planKey({ taskId, revision, sessionId, operationId, kind }: EvidenceRequest) {
  return JSON.stringify([taskId, revision, sessionId, operationId, kind]);
}
export function createProjectOperations(options: {
  root: string; git: string; tree(id: number): RegisteredTree | undefined; task(id: number): HubTask | undefined;
  current(session: string): boolean; capture: NonNullable<HubRuntimeHost['captureFor']>;
}) {
  const { task, tree, git } = options;
  const plans = new Map<string, Probe>();
  const cached = new Map<number, { revision: number; identity: symbol; files: string[] }>();
  function paths(id: number) {
    const t = task(id), dir = tree(id);
    if (!t || !dir) return [];
    const prior = cached.get(id);
    if (prior?.revision === t.revision && prior.identity === dir.identity) return prior.files;
    const files = gitAt(git, dir.path, ['ls-files','-z']).split('\0').filter(safe);
    const named = (t.original.match(/[\p{L}\p{N}_./-]+/gu) ?? []).filter(safe);
    const selected = [...new Set([...named, ...files])].slice(0, 128);
    cached.set(id, { revision: t.revision, identity: dir.identity, files: selected });
    return selected;
  }
  const files = createProjectFiles({ ...options, paths });
  function grantId(dir: RegisteredTree) {
    return createHash('sha256').update(readFileSync(join(options.root, `task-${dir.taskId}.credential`))).digest('hex');
  }
  function base(dir: RegisteredTree) {
    const path = join(options.root, `task-${dir.taskId}.start`);
    const grant = grantId(dir);
    if (!existsSync(path)) {
      const head = gitAt(git, dir.path, ['rev-parse','HEAD']).trim();
      check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head));
      writeFileSync(path, JSON.stringify({ grant, head }), { flag: 'wx', mode: 0o600 });
    }
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    check(saved.grant === grant && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(saved.head));
    return String(saved.head);
  }
  const settings = { ...options, grantId, base, plan: (r: EvidenceRequest) => plans.get(planKey(r)) };
  const evidence = createProjectEvidence(settings);
  const project: ProjectTool = async (request, signal, current) => {
    const { taskId, revision, operationId, sessionId, name } = request;
    const t = task(taskId), dir = tree(taskId);
    check(t && dir && t.revision === revision && t.owners.architect === sessionId && current() && !signal.aborted);
    const release = files.authority.acquire(dir);
    const valid = () => !signal.aborted && current() && files.authority.exclusive(dir) && options.current(sessionId)
      && task(taskId)?.revision === revision && tree(taskId)?.identity === dir.identity;
    try {
      check(valid());
      if (name === 'hub_commit') {
        check(canImplement(t, { role: 'architect', sessionId }));
        const allowed = paths(taskId);
        const dirty = gitAt(git, dir.path, ['ls-files','--modified','--others','-z']).split('\0').filter(Boolean);
        check(dirty.length && dirty.every(file => allowed.includes(file)));
        const initial = base(dir);
        const commit = await commitProject({ git, tree: dir, current: valid, paths: dirty, operationId, signal });
        check(valid());
        return { commit, base: initial, version: t.submission + 1 };
      }
      let plan: Probe;
      if (name === 'hub_design') {
        const { text, wiring } = request.args as {text: string; wiring: string[]};
        check(t.phase === 'design');
        plan = { kind: 'proposal', text, file: '', wiring };
      } else {
        const { criterion, wiring, file, expected, mode } = request.args as Record<string, string>;
        check(name === 'hub_verify' && paths(taskId).includes(file) && t.baseline?.criteria.includes(criterion)
          && (!t.reviewed || t.reviewed.wiring.includes(wiring)));
        // Node 的 JSON 加载器只接收已核验的 .json；永不 require 脚本、目录或扩展名不明的入口。
        check(mode !== 'json' || file.endsWith('.json'));
        const code = `const [file, expected, mode] = ${JSON.stringify([file, expected, mode])};
          const fs = require('node:fs'), path = require('node:path');
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1048576 || fs.realpathSync(file) !== path.resolve(file)) process.exit(2);
          const actual = fs.readFileSync(file,'utf8');
          const ok = mode === 'json' ? require('node:util').isDeepStrictEqual(require(path.resolve(file)), JSON.parse(expected)) :
            mode === 'contains' ? actual.includes(expected) : actual === expected;
          process.stdout.write(ok ? 'pass' : 'fail');`;
        const method = mode === 'json' ? 'Node JSON import / deep equality' : `UTF-8 file / ${mode}`;
        const observed = directDataEntry(file, mode, criterion, wiring);
        plan = { kind: 'run', code, method: `${method}: ${file}`, expectedStdout: 'pass', timeoutMs: 10000, criterion, wiring,
          covers: observed ? [wiring] : [], ...(!observed && { unobserved: '仅核对了文件内容，未验证所需入口或调用链' }) };
      }
      const req = { taskId, revision, sessionId, operationId, kind: plan.kind };
      const key = planKey(req);
      check(!plans.has(key));
      plans.set(key, plan);
      try {
        const result = await options.capture(req, signal, valid);
        check(valid());
        return plan.kind === 'proposal' ? { ...result, wiring: plan.wiring } : result;
      } finally { plans.delete(key); }
    } finally { release(); }
  };
  return { files, evidence, project };
}
