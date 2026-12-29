import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HubWorkspaces, type RegisteredTree, type WorkspaceAuthority } from './workspace.js';

const root = process.platform === 'win32' ? 'C:\\' : '/';
const project = path.join(root, 'project');
const task = { id: 7, workspaceId: 'ws-1' };
function fixture() {
  const current = path.join(root, 'other');
  const entries = [{ path: project, name: '工程' }, { path: current, name: '其他' }];
  const local = { list: () => ({ current, list: entries }) };
  const grant = { path: project, id: task.workspaceId, identity: Symbol() };
  const grants = [grant];
  const tree: RegisteredTree = { taskId: task.id, workspaceId: grant.id, workspace: grant.identity,
    path: path.join(root, 'trees', '7'), identity: Symbol() };
  const dirs = new Map([grant, tree].map(d => [d.path, { path: d.path, identity: d.identity }] as const));
  const host: WorkspaceAuthority = {
    grants: () => grants, inspect: p => dirs.get(p), registered: () => tree,
    isolatedFrom: (candidate, roots) => candidate === tree && roots.includes(project) && roots.includes(current),
  };
  return { local, entries, grants, grant, host, tree, dirs, hub: new HubWorkspaces(local, host) };
}

describe('管家工作空间', () => {
  it('本机登记和当前目录不默认授权；只投影明确授权项', () => {
    const { local, hub } = fixture();
    const closed = new HubWorkspaces(local);
    expect(closed.list()).toEqual([]);
    expect(closed.workspaceAllowed(task.workspaceId)).toBe(false);
    expect(closed.registeredTree(task)).toBeUndefined();
    expect(hub.list()).toEqual([{ id: task.workspaceId, name: '工程', path: project,
      description: '', aliases: [], disabled: false, lastUsed: '' }]);
    const { workspaceAllowed } = hub;
    expect(workspaceAllowed(task.workspaceId)).toBe(true);
    for (const id of [project, '工程', 'WS-1', 'ws-1 ', 'other']) expect(workspaceAllowed(id)).toBe(false);
  });

  it('授权回收、本机移除或路径身份漂移后不沿用旧结果', () => {
    const { hub, tree, grants, grant, entries, dirs } = fixture();
    expect(hub.registeredTree(task)).toEqual(tree);
    grants.pop();
    expect(hub.workspaceAllowed(task.workspaceId)).toBe(false);
    expect(hub.registeredTree(task)).toBeUndefined();
    grants.push(grant);
    dirs.set(project, { path: project, identity: Symbol() });
    expect(hub.list()).toEqual([]);
    dirs.set(project, grant);
    entries.shift();
    expect(hub.registeredTree(task)).toBeUndefined();
  });

  it('同目录多 ID、重复 ID 和实际路径别名均拒绝', () => {
    const { hub, grants, grant, dirs, entries } = fixture();
    grants.push({ ...grant, id: 'alias' });
    expect(hub.list()).toEqual([]);
    grants.pop();
    grants.push({ ...grant, path: entries[1]!.path, identity: Symbol() });
    expect(hub.list()).toEqual([]);
    grants.pop();
    dirs.set(project, { path: entries[1]!.path, identity: grant.identity });
    expect(hub.list()).toEqual([]);
  });

  it('未授权的本机根也必须交给宿主核验，缺少物理隔离证明不放行', () => {
    const { hub, host, tree, entries } = fixture();
    expect(hub.registeredTree(task)).toEqual(tree);
    host.isolatedFrom = (candidate, roots) => {
      expect(candidate).toBe(tree);
      expect(roots).toEqual(entries.map(w => w.path));
      return false;
    };
    expect(hub.registeredTree(task)).toBeUndefined();
    delete host.isolatedFrom;
    expect(hub.registeredTree(task)).toBeUndefined();
    expect(hub.workspaceAllowed(task.workspaceId)).toBe(true);
  });

  it('按固定任务和工作空间核登记，拒绝树漂移和工作目录重叠', () => {
    const { hub, tree, host, dirs } = fixture();
    expect(hub.registeredTree({ ...task, id: 8 })).toBeUndefined();
    expect(hub.registeredTree({ ...task, workspaceId: 'other' })).toBeUndefined();
    for (const patch of [{ workspaceId: 'other' }, { workspace: Symbol() }, { identity: Symbol() }]) {
      host.registered = () => ({ ...tree, ...patch });
      expect(hub.registeredTree(task)).toBeUndefined();
    }
    const nested = { ...tree, path: path.join(project, 'child') };
    dirs.set(nested.path, nested);
    host.registered = () => nested;
    expect(hub.registeredTree(task)).toBeUndefined();
    host.registered = () => tree;
    dirs.set(tree.path, nested);
    expect(hub.registeredTree(task)).toBeUndefined();
    host.registered = () => undefined;
    expect(hub.registeredTree(task)).toBeUndefined();
  });
});
