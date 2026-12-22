import { constants, type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { EngineAccountInfo, SessionKind } from '@cosyee/shared';
import { encodeCwdCandidates, isSafeId, isSessionUuid, pathKey } from '../../paths.js';
import type { AdoptedSession } from '../contract.js';
import { LegacyReadError, readLegacyHistory, type LegacyHistory } from './legacyHistory.js';

/** 由注册点声明旧后端的定位格式，不能按新引擎的注册次序逐一试认领。 */
export type LegacyBackend =
  | { kind: 'claude' }
  | { kind: 'thread' | 'session' }
  | { kind: 'file'; sessions: string };

export interface LegacySourceHost {
  projects: string;
  engineProjects: string;
  delegateProjects?(accountId: string): string | undefined;
  backends: ReadonlyMap<string, LegacyBackend>;
  /** 账号菜单的只读快照，精确匹配本机、旧引擎和旧账号。没有该账号返回 undefined。 */
  accountState(engine: string, accountId: string): EngineAccountInfo['state'] | undefined;
  toHost?(guest: string): string | null;
}

/** 只接收宿主已确认的单一用途和原绑定。缺项不填当前选中值。 */
export interface LegacySessionInput {
  id: string;
  binding?: { engine: string; accountId?: string; nativeId?: string };
  kind?: SessionKind;
  cwd?: string;
  model?: string;
  effort?: string;
  title?: string;
}

type Origin = 'projects' | 'engine-projects' | 'delegate';
interface Candidate {
  origin: Origin;
  root: string;
  file: string;
  rootId: string;
  dirId: string;
  revision: string;
}

export type LegacyDiagnostic =
  | 'invalid-id' | 'not-found' | 'unsafe-path' | 'source-changed' | 'source-unavailable'
  | 'multiple-roots' | 'multiple-projects' | 'binding-conflict' | 'missing-binding' | 'unknown-engine'
  | 'missing-kind' | 'invalid-cwd' | 'cwd-conflict' | 'missing-account' | 'account-not-found'
  | 'account-unavailable' | 'missing-native' | 'invalid-native' | 'empty-history' | 'damaged-history';

type LegacyDetails = Omit<AdoptedSession, 'native'> & { kind: SessionKind; title: string };
type LegacyAdoption =
  | { backend: 'native'; value: LegacyDetails }
  | { backend: 'remote'; value: LegacyDetails & { engine: string; nativeId: string } }
  | { backend: 'acp'; value: AdoptedSession; fileRevision?: string };

export interface LegacyMigrationPlan {
  sessionId: string;
  engine: string;
  source: { origin: Origin; file: string; revision: string; sha256: string };
  lastActiveAt: number;
  /** 原生只读。导入时按物理行号取原文，不能把裁剪过的展示条目写回。 */
  action: { type: 'native' } | { type: 'store'; frameLines: number[] };
  adoption: LegacyAdoption;
}

export interface LegacySessionResult {
  origin?: Origin;
  history?: LegacyHistory;
  diagnostics: LegacyDiagnostic[];
  plan?: LegacyMigrationPlan;
}

export function legacyAdoption(result: LegacySessionResult, engine: string, id: string) {
  const plan = result.plan;
  return plan && plan.engine === engine && plan.sessionId === id ? plan.adoption : null;
}

function absolute(value: string) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f]/.test(value)) return false;
  if (process.platform === 'win32') {
    if (!/^[a-z]:[\\/]/i.test(value) || /[<>:"|?*]/.test(value.slice(2))) return false;
    if (value.slice(3).split(/[\\/]/).some(name => /[. ]$/.test(name) || device.test(name))) return false;
  }
  return !value.split(/[\\/]/).some(name => name === '..' || name === '.');
}

const device = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const identity = (s: BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join(':');
const revision = (s: BigIntStats) => [identity(s), s.size, s.mtimeNs, s.ctimeNs].join(':');

async function inspect(file: string, directory: boolean, signal?: AbortSignal) {
  const stat = await fs.lstat(file, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return undefined;
    throw e;
  });
  signal?.throwIfAborted();
  if (!stat) return;
  if (!stat.ino || stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) {
    throw new LegacyReadError('unsafe-path');
  }
  return directory ? identity(stat) : revision(stat);
}

async function rootIdentity(root: string, signal?: AbortSignal) {
  if (!absolute(root) || path.resolve(root) === path.parse(root).root) throw new LegacyReadError('unsafe-path');
  let dir = path.parse(root).root;
  let key: string | undefined;
  for (const component of path.relative(dir, root).split(path.sep)) {
    dir = path.join(dir, component);
    key = await inspect(dir, true, signal);
    if (!key) return;
  }
  const resolved = await fs.realpath(root);
  signal?.throwIfAborted();
  if (pathKey(resolved) !== pathKey(path.resolve(root))) throw new LegacyReadError('unsafe-path');
  return key;
}

// 与旧 locate 一样先看 cwd，回退遵循 readdir 顺序。即使快路径命中也要排除同根的第二份。
async function locate(origin: Origin, root: string, id: string, cwd?: string, signal?: AbortSignal) {
  const rootId = await rootIdentity(root, signal);
  if (!rootId) return;
  const preferred = cwd ? encodeCwdCandidates(cwd).map(pathKey) : [];
  let selected: Candidate | undefined;
  let multiple = false;
  let rank = Infinity;
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    signal?.throwIfAborted();
    const priority = preferred.indexOf(pathKey(entry.name));
    if (entry.isSymbolicLink() && priority >= 0) throw new LegacyReadError('unsafe-path');
    if (!entry.isDirectory() || !/^[\w-]+$/.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    const dirId = await inspect(dir, true, signal);
    if (!dirId) throw new LegacyReadError('source-changed');
    const file = path.join(dir, id + '.jsonl');
    const stamp = await inspect(file, false, signal);
    if (!stamp) continue;
    if (selected) multiple = true;
    if (!selected || (priority >= 0 && priority < rank)) {
      selected = { origin, root, file, rootId, dirId, revision: stamp };
      rank = priority < 0 ? Infinity : priority;
    }
    if (multiple && (!preferred.length || rank === 0)) break;
  }
  if (selected) return { selected, multiple };
}

async function readCandidate(source: Candidate, id: string, signal?: AbortSignal) {
  const { root, file, rootId, dirId, revision: expected } = source;
  const verify = async () => {
    signal?.throwIfAborted();
    if (await rootIdentity(root, signal) !== rootId || await inspect(path.dirname(file), true, signal) !== dirId ||
        await inspect(file, false, signal) !== expected || pathKey(await fs.realpath(file)) !== pathKey(file)) {
      throw new LegacyReadError('source-changed');
    }
  };
  await verify();
  signal?.throwIfAborted();
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    signal?.throwIfAborted();
    if (revision(await handle.stat({ bigint: true })) !== expected) throw new LegacyReadError('source-changed');
    const history = await readLegacyHistory(handle, id, signal);
    signal?.throwIfAborted();
    if (revision(await handle.stat({ bigint: true })) !== expected) throw new LegacyReadError('source-changed');
    await verify();
    return history;
  } finally {
    await handle.close();
  }
}

function hostCwd(host: LegacySourceHost, cwd: string) {
  const mapped = host.toHost?.(cwd);
  if (mapped) return mapped;
  if (process.platform === 'win32' && cwd.startsWith('/mnt/')) {
    const match = /^\/mnt\/([a-z])\/(.+)$/i.exec(cwd);
    if (match) return match[1].toUpperCase() + ':\\' + match[2].replaceAll('/', '\\');
  }
  return cwd;
}

async function adoptionFor(backend: LegacyBackend, engine: string, nativeId: string | undefined,
  id: string, details: LegacyDetails, signal?: AbortSignal): Promise<LegacyAdoption> {
  if (backend.kind === 'claude') {
    if (!isSessionUuid(id) || (nativeId !== undefined && nativeId !== id)) throw new LegacyReadError('invalid-native');
    return { backend: 'native', value: details };
  }
  if (!nativeId) throw new LegacyReadError('invalid-native');
  if (backend.kind !== 'file') {
    if (!/^[\w-]{1,128}$/.test(nativeId)) throw new LegacyReadError('invalid-native');
    return { backend: 'remote', value: { ...details, engine, nativeId } };
  }
  if (details.kind === 'delegate' && isSafeId(nativeId)) {
    return { backend: 'acp', value: { ...details, native: { kind: 'uuid', id: nativeId } } };
  }

  // 文件型旧定位必须是注入根的直接子文件。这里只验证，不构造目标、更不调用会复制的 adopt。
  const name = path.basename(nativeId);
  if (!absolute(nativeId) || !absolute(backend.sessions) || !/^[\w-][\w.-]{0,239}$/.test(name) ||
      name.includes('..') || !name.endsWith('.jsonl') ||
      pathKey(path.dirname(nativeId)) !== pathKey(backend.sessions)) throw new LegacyReadError('invalid-native');
  if (!await rootIdentity(backend.sessions, signal)) throw new LegacyReadError('invalid-native');
  const fileRevision = await inspect(nativeId, false, signal);
  if (!fileRevision || pathKey(await fs.realpath(nativeId)) !== pathKey(nativeId)) throw new LegacyReadError('invalid-native');
  return { backend: 'acp', fileRevision, value: { ...details, native: { kind: 'file', id: nativeId } } };
}

/** 每次从注入的旧来源独立取快照。没有 plan 时仅供展示，禁止继续试下一个适配器。 */
export async function readLegacySessionSource(host: LegacySourceHost, input: LegacySessionInput,
  signal?: AbortSignal): Promise<LegacySessionResult> {
  signal?.throwIfAborted();
  const { id, binding, kind, cwd: explicitCwd, model, effort, title } = input;
  const diagnostics: LegacyDiagnostic[] = [];
  const result: LegacySessionResult = { diagnostics };
  function blocked(code: LegacyDiagnostic) {
    diagnostics.push(code);
    return result;
  }
  if (!isSafeId(id) || device.test(id)) return blocked('invalid-id');
  const { engine, accountId, nativeId } = binding ?? {};
  const backend = engine ? host.backends.get(engine) : undefined;
  try {
    const roots: [Origin, string][] = [['projects', host.projects], ['engine-projects', host.engineProjects]];
    if (backend?.kind === 'claude' && kind === 'delegate' && isSafeId(accountId)) {
      const root = host.delegateProjects?.(accountId);
      if (root !== undefined) roots.push(['delegate', root]);
    }
    let source: Candidate | undefined;
    for (const [origin, root] of roots) {
      signal?.throwIfAborted();
      const match = await locate(origin, root, id, explicitCwd, signal);
      // 空目录没有循环体，最后一个根也没有下一次迭代可以检查取消。
      signal?.throwIfAborted();
      if (!match) continue;
      if (match.multiple && !diagnostics.includes('multiple-projects')) diagnostics.push('multiple-projects');
      if (source) {
        diagnostics.push('multiple-roots');
        break;
      }
      source = match.selected;
    }
    if (!source) return blocked('not-found');
    const history = await readCandidate(source, id, signal);
    signal?.throwIfAborted();
    result.origin = source.origin;
    result.history = history;
    if (history.issues.length) diagnostics.push('damaged-history');
    if (!history.scan.hasMessages || !history.parsed.active.length) diagnostics.push('empty-history');
    if (!engine) return blocked('missing-binding');
    if (!backend) return blocked('unknown-engine');
    const native = source.origin !== 'engine-projects';
    if (native !== (backend.kind === 'claude')) return blocked('binding-conflict');
    if (!kind || !['chat', 'delegate', 'automation', 'oneshot'].includes(kind)) return blocked('missing-kind');
    if (!accountId?.trim() || accountId !== accountId.trim()) return blocked('missing-account');
    const scanned = history.scan.cwd && hostCwd(host, history.scan.cwd);
    signal?.throwIfAborted();
    const cwd = explicitCwd ?? scanned;
    if (!cwd || !absolute(cwd)) return blocked('invalid-cwd');
    const project = path.basename(path.dirname(source.file));
    if ((scanned && pathKey(scanned) !== pathKey(cwd)) ||
        !encodeCwdCandidates(cwd).some(name => pathKey(name) === pathKey(project))) return blocked('cwd-conflict');
    if (diagnostics.length) return result;
    const state = host.accountState(engine, accountId);
    signal?.throwIfAborted();
    if (state === undefined) return blocked('account-not-found');
    if (state !== 'ready') return blocked('account-unavailable');
    if (backend.kind !== 'claude' && !nativeId) return blocked('missing-native');

    const adoption = await adoptionFor(backend, engine, nativeId, id, {
      accountId, kind, cwd, createdAt: history.createdAt, model: model ?? history.scan.model,
      effort, title: title ?? history.title,
    }, signal);
    signal?.throwIfAborted();
    const { origin, file, revision } = source;
    result.plan = {
      sessionId: id, engine, adoption, lastActiveAt: history.lastActiveAt,
      source: { origin, file, revision, sha256: history.sha256 },
      action: native ? { type: 'native' } : {
        type: 'store',
        frameLines: history.parsed.active.filter(({ entry }) => entry.type === 'user' || entry.type === 'assistant' ||
          (entry.type === 'system' && entry.subtype === 'compact_boundary')).map(item => item.line),
      },
    };
    return result;
  } catch (e) {
    signal?.throwIfAborted();
    if (e instanceof LegacyReadError) return blocked(e.code);
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return blocked('source-changed');
    if (code === 'ELOOP') return blocked('unsafe-path');
    return blocked('source-unavailable');
  }
}
