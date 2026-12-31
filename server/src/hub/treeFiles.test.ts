import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HubTask } from './contract.js';
import type { HubInvocation } from './executionGate.js';
import type { HubExecution, HubResource } from './policy.js';
import { createTreeFiles } from './treeFiles.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(ownerId = 'b') {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'hub-files-')));
  roots.push(root);
  const dir = path.join(root, 'src');
  mkdirSync(dir);
  const file = path.join(dir, 'a.ts');
  writeFileSync(file, '原文\r\n');
  const task: HubTask = { id: 7, revision: 3, workspaceId: 'ws', original: '排序',
    owners: { analyst: 'a', architect: 'b' }, phase: 'build', updatedAt: 1,
    requirement: 1, contract: 0, submission: 0, decisions: [], baseline: { goal: '排序', criteria: ['升序'],
      scope: ['列表'], simpleFix: true, singleModule: true, unchangedContract: true, rationale: '只改比较器' } };
  const tree = { taskId: 7, workspaceId: 'ws', path: root, workspace: Symbol(), identity: Symbol() };
  const files = createTreeFiles({ get: () => task }, { registeredTree: () => tree });
  const binding = { taskId: 7, revision: 3, ownerId, tree: tree.identity, runner: 'owner', sessionId: ownerId } as const;
  const run: HubExecution = { ...binding, allowed: true, readOnly: false };
  const guard = { held: true };
  function call(effect: 'read' | 'write', relative = 'src/a.ts') {
    const resource = files.register({ ...binding, path: relative, effect, exclusive: () => guard.held });
    const original: HubInvocation = Object.freeze({ ...binding, request: Object.freeze({ kind: effect, resource }) });
    return { original, resource, path: relative, current: () => run };
  }
  const read = () => JSON.parse(files.execute(call('read'))!);
  return { files, task, run, tree, root, dir, file, guard, call, read };
}

describe('隔离树单文件执行', () => {
  it('保留原文，按版本替换；旧绑定与旧版本都不可再用', () => {
    const { read, files, call } = fixture();
    const { text, version } = read();
    expect(text).toBe('原文\r\n');
    const write = { ...call('write'), text: '新文', expectedVersion: version };
    expect(files.execute(write)).toBeNull();
    expect(read().text).toBe('新文');
    expect(() => files.execute(write)).toThrow();
    expect(() => files.execute({ ...write, ...call('write') })).toThrow();
  });

  it('仅 null 表示创建，冲突不覆盖', () => {
    const { files, call, dir } = fixture();
    const create = () => ({ ...call('write', 'src/new'), text: '', expectedVersion: null });
    const stale = create();
    expect(files.execute(create())).toBeNull();
    expect(() => files.execute(stale)).toThrow();
    expect(() => files.execute(create())).toThrow();
    expect(readFileSync(path.join(dir, 'new'), 'utf8')).toBe('');
  });

  it('分析员可读不可写，架构师也须实时满足实施条件和执行身份', () => {
    for (const owner of ['a', 'b']) {
      const { files, read, task, run, call, guard, tree, file } = fixture(owner);
      const write = { ...call('write'), text: '改', expectedVersion: read().version };
      const denied = () => expect(() => files.execute(write)).toThrow(expect.objectContaining({ status: 403 }));
      if (owner === 'a') denied();
      task.phase = 'review'; denied(); task.phase = 'build';
      run.allowed = false; denied(); run.allowed = true;
      run.readOnly = true; denied(); run.readOnly = false;
      run.sessionId = 'other'; denied(); run.sessionId = owner;
      guard.held = false; denied(); guard.held = true;
      task.revision++; denied(); task.revision--;
      tree.identity = Symbol(); denied();
      expect(readFileSync(file, 'utf8')).toBe('原文\r\n');
    }
  });

  it('拒绝伪造、错绑、撤销、读改写与 shell', () => {
    const { files, call } = fixture();
    const input = call('read');
    const fake: HubResource = { ...input.resource };
    expect(() => files.execute({ ...input, resource: fake })).toThrow();
    expect(() => files.execute({ ...input, resource: call('read').resource })).toThrow();
    expect(() => files.execute({ ...input, path: 'src/b.ts' })).toThrow();
    expect(() => files.execute({ ...input, text: 'x', expectedVersion: null })).toThrow();
    const shell = { ...input.original, request: { kind: 'shell' } } as unknown as HubInvocation;
    expect(() => files.execute({ ...input, original: shell })).toThrow();
    files.revoke(input.resource);
    expect(() => files.execute(input)).toThrow();
  });

  it('拒绝路径别名、目录、链接、二进制与超限内容', () => {
    const { files, call, root, file } = fixture();
    for (const name of ['.', '..', '../x', 'src/../x', 'src//x', '/x', 'C:/x', 'a\\b', '.GiT',
      'src/.git', 'src/x.', 'src/x ', 'git~1', 'src/NUL.txt', 'x:stream', 'src']) {
      expect(() => call('read', name), name).toThrow();
    }
    writeFileSync(file, Buffer.from([255]));
    expect(() => files.execute(call('read'))).toThrow();
    writeFileSync(file, Buffer.alloc(1024 * 1024 + 1));
    expect(() => call('read')).toThrow();
    writeFileSync(file, 'ok');
    linkSync(file, path.join(root, 'alias'));
    expect(() => call('read')).toThrow();
    symlinkSync(root, path.join(root, 'link'), 'junction');
    expect(() => call('read', 'link/new')).toThrow();
  });

  it('提交前目标被改写，保留竞争者内容并清理暂存', () => {
    const { files, call, read, dir, file, guard } = fixture();
    const input = { ...call('write'), text: '覆盖', expectedVersion: read().version };
    Object.defineProperty(guard, 'held', { get() {
      if (readdirSync(dir).some(name => name.startsWith('.hub-'))) writeFileSync(file, '竞争者内容');
      return true;
    } });
    expect(() => files.execute(input)).toThrow(expect.objectContaining({ status: 409 }));
    expect(readFileSync(file, 'utf8')).toBe('竞争者内容');
    expect(readdirSync(dir)).toEqual(['a.ts']);
  });

  it('在 current 回查时换父目录，即使叶子仍缺失也不能创建', () => {
    const { files, call, dir, run } = fixture();
    const input = call('write', 'src/new');
    expect(() => files.execute({ ...input, current: () => {
      renameSync(dir, `${dir}-old`); mkdirSync(dir); return run;
    }, expectedVersion: null, text: 'x' })).toThrow(expect.objectContaining({ status: 409 }));
  });
});
