import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync, openSync, readSync,
  realpathSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { HubError, type TaskStore } from './contract.js';
import { HubExecutionGate, type HubInvocation } from './executionGate.js';
import type { HubExecution, HubResource } from './policy.js';
import type { HubWorkspaces, RegisteredTree } from './workspace.js';

interface Registration {
  taskId: number;
  revision: number;
  ownerId: string;
  tree: symbol;
  path: string;
  effect: 'read' | 'write';
  /** 宿主已经持有覆盖本次同步调用的独占保护；不是在这里尝试加锁。 */
  exclusive(tree: RegisteredTree): boolean;
}

interface Call {
  original: HubInvocation;
  current(): HubExecution | undefined;
  resource: HubResource;
  path: string;
}

type Operation = Call & ({ text?: never; expectedVersion?: never } | { text: string; expectedVersion: string | null });
const limit = 1024 * 1024;
function deny(): never { throw new HubError(403, '未授权的工作树文件'); }
function conflict(): never { throw new HubError(409, '文件或目录已变化，请重新核实'); }
function io<T>(fn: () => T): T {
  try { return fn(); } catch (error) {
    if (error instanceof HubError) throw error;
    throw new HubError(503, '无法核实工作树文件操作结果');
  }
}

function components(relative: string) {
  if (typeof relative !== 'string' || relative.length > 1024) deny();
  const parts = relative.split('/');
  if (parts.length > 64 || parts.some(p => !p || /[. ]$|[\x00-\x1f\\:*?"<>|~]/u.test(p)
    || /^(?:\.git$|(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$))/i.test(p)
    || Buffer.from(p).toString() !== p)) deny();
  return parts;
}

function identity(s: BigIntStats) {
  if (!s.ino) deny();
  return `${s.dev}:${s.ino}:${s.birthtimeNs}`;
}
function stamp(s: BigIntStats) {
  if (!s.isFile() || s.nlink !== 1n || s.size > BigInt(limit)) deny();
  return `${identity(s)}:${s.size}:${s.ctimeNs}:${s.mtimeNs}:${s.mode}`;
}

// 同时固定父链与叶子（包括不存在），不能让旧资源跟随同名替换。
function inspect(root: string, parts: string[]) {
  if (!path.isAbsolute(root) || path.parse(root).root === root) deny();
  let file = root;
  const parents: string[] = [];
  for (const part of parts) {
    const dir = lstatSync(file, { bigint: true });
    if (!dir.isDirectory() || realpathSync.native(file) !== file) deny();
    parents.push(identity(dir));
    file = path.join(file, part);
  }
  const leaf = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (leaf && (!leaf.isFile() || realpathSync.native(file) !== file)) deny();
  const mark = leaf ? stamp(leaf) : null;
  return { file, mark, mode: leaf && Number(leaf.mode & 0o777n), key: JSON.stringify([parents, mark]) };
}

function read(file: string, mark: string) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (stamp(stat) !== mark) conflict();
    const data = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < data.length;) {
      const n = readSync(fd, data, offset, data.length - offset, offset);
      if (!n) conflict();
      offset += n;
    }
    if (stamp(fstatSync(fd, { bigint: true })) !== mark) conflict();
    const text = data.toString();
    if (text.includes('\0') || !Buffer.from(text).equals(data)) deny();
    return { text, version: createHash('sha256').update(mark).update('\0').update(data).digest('hex') };
  } finally { closeSync(fd); }
}

function publish(target: ReturnType<typeof inspect>, text: string, check: () => void) {
  const temp = path.join(path.dirname(target.file), `.hub-${randomUUID()}`);
  const fd = openSync(temp, 'wx', 0o600);
  let moved = false;
  try {
    let id: string;
    try {
      writeFileSync(fd, text);
      if (target.mode !== undefined) fchmodSync(fd, target.mode);
      id = identity(fstatSync(fd, { bigint: true }));
    } finally { closeSync(fd); }
    // Windows 在关闭最后一个写句柄后才刷新时间戳。
    const staged = lstatSync(temp, { bigint: true });
    if (identity(staged) !== id) conflict();
    check();
    if (stamp(staged) !== stamp(lstatSync(temp, { bigint: true }))) conflict();
    if (target.mark === null) linkSync(temp, target.file); // 原子只创建，不覆盖并发创建者
    else {
      renameSync(temp, target.file);
      moved = true;
    }
  } finally { if (!moved) unlinkSync(temp); }
}

/** 仅供宿主。登记与执行均须保护树和授权；不向模型暴露 register 或 current。 */
export function createTreeFiles(store: Pick<TaskStore, 'get'>, workspaces: Pick<HubWorkspaces, 'registeredTree'>) {
  const bindings = new WeakMap<HubResource, Registration & {
    registered: RegisteredTree; parts: string[]; target: ReturnType<typeof inspect>;
  }>();

  function register(input: Registration): HubResource {
    const spec = { ...input };
    const parts = components(spec.path);
    const task = store.get(spec.taskId);
    if (!task || task.id !== spec.taskId || task.revision !== spec.revision
      || ![task.owners.analyst, task.owners.architect].includes(spec.ownerId)
      || (spec.effect !== 'read' && spec.effect !== 'write')) deny();
    const tree = workspaces.registeredTree(task);
    if (!tree || tree.identity !== spec.tree || tree.taskId !== task.id || tree.workspaceId !== task.workspaceId || tree.identity === tree.workspace
      || typeof spec.exclusive !== 'function' || spec.exclusive(tree) !== true) deny();
    const target = io(() => inspect(tree.path, parts));
    const resource = Object.freeze({ handle: Symbol(), effect: spec.effect });
    bindings.set(resource, { ...spec, registered: { ...tree }, parts, target });
    return resource;
  }

  function execute({ original, current, resource, path: relative, text, expectedVersion }: Operation) {
    const b = bindings.get(resource);
    if (!b || relative !== b.path || original.request.kind !== b.effect || original.runner !== 'owner') deny();
    const gate = new HubExecutionGate(store, workspaces, {
      original: () => original, current: () => current(), child: () => undefined,
      grant: () => ({ taskId: b.taskId, revision: b.revision, ownerId: b.ownerId, tree: b.tree,
        workspaceId: b.registered.workspaceId, kind: 'isolated', resources: new Set([resource]) }),
      resource: (tree, handle) => handle === resource.handle && tree.path === b.registered.path
        && tree.identity === b.tree && tree.workspace === b.registered.workspace ? resource : undefined,
      perform: (_, tree) => io(() => {
        const { target } = b;
        const check = () => {
          if (bindings.get(resource) !== b || b.exclusive(tree) !== true) deny();
          if (inspect(tree.path, b.parts).key !== target.key) conflict();
        };
        check();
        const before = target.mark === null ? null : read(target.file, target.mark);
        if (b.effect === 'read') {
          if (text !== undefined || expectedVersion !== undefined) deny();
          if (!before) conflict();
          check();
          return JSON.stringify(before);
        }
        if (typeof text !== 'string' || text.length > limit || Buffer.byteLength(text) > limit
          || text.includes('\0') || Buffer.from(text).toString() !== text) deny();
        if (expectedVersion !== (before?.version ?? null)) conflict();
        publish(target, text, () => {
          check();
          if (target.mark !== null && read(target.file, target.mark).version !== expectedVersion) conflict();
        });
        bindings.delete(resource);
        return null;
      }),
    });
    return gate.execute(Symbol());
  }
  return { register, revoke: (resource: HubResource) => bindings.delete(resource), execute };
}
