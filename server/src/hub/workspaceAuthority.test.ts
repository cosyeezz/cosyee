import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Workspaces, type StateStore } from '../workspaces.js';
import { HubWorkspaces } from './workspace.js';
import { issueWorkspaceCredential, LocalWorkspaceAuthority, pinTaskTree, pinWorkspace,
  reopenWorkspaceCredential } from './workspaceAuthority.js';

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});
function mkdir(dir: string) {
  fs.mkdirSync(dir);
  cleanup.push(() => fs.rmdirSync(dir));
  return dir;
}
function fixture() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'cosyee-authority-'));
  cleanup.push(() => fs.rmdirSync(root));
  const project = mkdir(path.join(root, 'project'));
  const trees = mkdir(path.join(root, 'trees'));
  const dir = mkdir(path.join(trees, 'tree'));
  const task = { id: 7, workspaceId: 'ws-1' };
  const grant = pinWorkspace(task.workspaceId, project);
  const tree = pinTaskTree(task.id, grant, dir);
  const registry = { grants: [grant], trees: [tree] };
  const host = new LocalWorkspaceAuthority(() => registry);
  const entries = [{ path: project, name: '项目' }];
  const local = { list: () => ({ current: project, list: entries }) };
  return { root, project, dir, task, grant, tree, registry, host, entries, hub: new HubWorkspaces(local, host) };
}

describe('本机目录重开凭据', () => {
  it('从序列化原证和独立授权恢复新身份，仍受现时登记约束', () => {
    const { grant, tree, task, project } = fixture();
    const { encoded, approval } = issueWorkspaceCredential(grant, tree, 'gen-1')!;
    const restored = reopenWorkspaceCredential(encoded, () => approval)!;
    expect(restored.grant.identity).not.toBe(grant.identity);
    expect(restored.tree.identity).not.toBe(tree.identity);
    expect(restored.tree.workspace).toBe(restored.grant.identity);
    const registry = { grants: [restored.grant], trees: [restored.tree] };
    const host = new LocalWorkspaceAuthority(() => registry);
    const local = { list: () => ({ current: project, list: [{ path: project, name: '项目' }] }) };
    const hub = new HubWorkspaces(local, host);
    expect(hub.registeredTree(task)).toEqual(restored.tree);
    registry.grants = [];
    expect(hub.registeredTree(task)).toBeUndefined();
  });

  it('同工作空间双任务冷恢复仅共享同代原证', () => {
    const { grant, tree, task, dir, registry, hub } = fixture();
    const second = pinTaskTree(8, grant, mkdir(path.join(path.dirname(dir), 'second')));
    const first = issueWorkspaceCredential(grant, tree, 'g1')!;
    const restored = reopenWorkspaceCredential(first.encoded, () => first.approval)!;
    const other = issueWorkspaceCredential(grant, second, 'g1')!;
    const next = reopenWorkspaceCredential(other.encoded, () => other.approval, restored.grant)!;
    registry.grants = [restored.grant];
    registry.trees = [restored.tree, next.tree];
    expect(hub.registeredTree(task)).toEqual(restored.tree);
    expect(hub.registeredTree({ ...task, id: 8 })).toEqual(next.tree);
    const changed = issueWorkspaceCredential(grant, second, 'g2')!;
    expect(reopenWorkspaceCredential(changed.encoded, () => changed.approval, restored.grant)).toBeUndefined();
  });

  it('拒绝缺证、撤权、代次变化、改绑及不同路径替代', () => {
    const { grant, tree, project, dir } = fixture();
    const { encoded, approval } = issueWorkspaceCredential(grant, tree, 'gen-1')!;
    expect(reopenWorkspaceCredential(encoded, () => undefined)).toBeUndefined();
    for (const patch of [{ workspaceId: 'other' }, { taskId: 8 }, { generation: 'gen-2' },
      { workspacePath: dir }, { treePath: project }, { digest: '' }]) {
      expect(reopenWorkspaceCredential(encoded, () => ({ ...approval, ...patch }))).toBeUndefined();
    }
    for (const bad of [undefined, '', '{', JSON.parse(encoded), JSON.stringify({ ...approval }),
      JSON.stringify({ ...JSON.parse(encoded), treeKey: '0:0:0' })]) {
      expect(reopenWorkspaceCredential(bad, () => approval)).toBeUndefined();
    }
  });

  it('不能由路径、登记副本、另一授权或空代次补签', () => {
    const { grant, tree, project } = fixture();
    expect(issueWorkspaceCredential({ ...grant }, tree, 'gen-1')).toBeUndefined();
    expect(issueWorkspaceCredential(grant, { ...tree }, 'gen-1')).toBeUndefined();
    expect(issueWorkspaceCredential(pinWorkspace(grant.id, project), tree, 'gen-1')).toBeUndefined();
    expect(issueWorkspaceCredential(grant, tree, ' ')).toBeUndefined();
  });
});

describe('本机管家授权', () => {
  it('同 ID 撤权重授可用，旧树不续权，异常授权不连坐', () => {
    const { grant, task, registry, hub, dir, project, root } = fixture();
    expect(hub.workspaceGrant(grant.id)).toBe(grant.identity);
    registry.grants = [];
    expect(hub.workspaceGrant(grant.id)).toBe(false);
    const next = pinWorkspace(grant.id, project);
    const bad = pinWorkspace('other', mkdir(path.join(root, 'other')));
    registry.grants = [next, bad, bad, { ...bad }];
    expect(hub.workspaceGrant(grant.id)).toBe(next.identity);
    expect(hub.registeredTree(task)).toBeUndefined();
    registry.trees = [pinTaskTree(task.id, next, dir)];
    expect(hub.registeredTree(task)).toEqual(registry.trees[0]);
  });

  it('移除当前工作空间时跳过独占树，向后再向前回退，仅剩受保护项则置空', () => {
    const { host, root, dir, project } = fixture();
    const before = mkdir(path.join(root, 'before'));
    const after = mkdir(path.join(root, 'after'));
    const state = { current: project, workspaces: [before, project, dir, after].map(p => ({ path: p, name: p })) };
    const local = new Workspaces({ state, save() {} } as unknown as StateStore);
    const hub = new HubWorkspaces(local, host);
    try {
      local.remove(project);
      expect(state.current).toBe(after);
      local.remove(after);
      expect(state.current).toBe(before);
      local.remove(before);
      expect(state.current).toBe(null);
      expect(state.workspaces.map(w => w.path)).toEqual([dir]);
    } finally { hub.close(); }
  });

  it('普通工作空间加入和切换都拒绝活动树及其父子目录，解绑后放行', () => {
    const { host, dir, project } = fixture();
    const state = { workspaces: [{ path: dir, name: '旧登记' }], current: null };
    const local = new Workspaces({ state, save() {} } as unknown as StateStore);
    const hub = new HubWorkspaces(local, host);
    for (const p of [dir, path.dirname(dir), mkdir(path.join(dir, 'child'))]) {
      expect(() => local.add(p)).toThrow(/独占任务树/);
      expect(() => local.setCurrent(p)).toThrow(/独占任务树/);
    }
    expect(state.current).toBe(null);
    local.setCurrent(project);
    hub.close();
    local.setCurrent(dir);
    expect(state.current).toBe(dir);
  });

  it('只接受宿主原登记，撤权和撤树立即生效', () => {
    const { project, dir, task, grant, tree, registry, host, hub } = fixture();
    expect(hub.workspaceAllowed(project)).toBe(false);
    expect(host.inspect(path.dirname(dir))).toBeUndefined();
    expect(hub.registeredTree(task)).toEqual(tree);
    registry.trees = [];
    expect(host.inspect(dir)).toBeUndefined();
    expect(hub.registeredTree(task)).toBeUndefined();
    registry.trees = [tree];
    registry.grants = [];
    expect(host.registered(task.id)).toBeUndefined();
    expect(hub.list()).toEqual([]);
    registry.grants = [{ ...grant }];
    expect(hub.list()).toEqual([]);
    registry.grants = [pinWorkspace(grant.id, dir)];
    expect(host.grants()).toEqual([]);
  });

  it.each(['project', 'dir'] as const)('拒绝 %s 原路径换目录', key => {
    const f = fixture();
    const { encoded, approval } = issueWorkspaceCredential(f.grant, f.tree, 'gen-1')!;
    const original = f[key], moved = path.join(f.root, 'moved');
    fs.renameSync(original, moved);
    cleanup.push(() => fs.renameSync(moved, original));
    mkdir(original);
    expect(reopenWorkspaceCredential(encoded, () => approval)).toBeUndefined();
    expect(issueWorkspaceCredential(f.grant, f.tree, 'gen-1')).toBeUndefined();
    expect(f.host.inspect(original)).toBeUndefined();
    expect(f.hub.registeredTree(f.task)).toBeUndefined();
  });

  it('拒绝非规范路径、目录链接及链接下的目录', () => {
    const { root, project } = fixture();
    mkdir(path.join(project, 'child'));
    const alias = path.join(root, 'alias');
    fs.symlinkSync(project, alias, process.platform === 'win32' ? 'junction' : 'dir');
    cleanup.push(() => fs.unlinkSync(alias));
    for (const dir of [alias, path.join(alias, 'child'), project + path.sep, 'relative', path.parse(root).root]) {
      expect(() => pinWorkspace('ws', dir)).toThrow();
    }
  });

  it('未授权根为独立兄弟目录可用，失效、指向树或其上下级的链接均拒绝', () => {
    const { root, dir, entries, task, tree, hub } = fixture();
    const sibling = mkdir(path.join(path.dirname(dir), 'tree-other'));
    const other = { path: sibling, name: '未授权' };
    entries.push(other);
    expect(hub.registeredTree(task)).toEqual(tree);
    other.path = path.join(root, 'missing');
    expect(hub.registeredTree(task)).toBeUndefined();
    const child = mkdir(path.join(dir, 'child'));
    for (const [i, target] of [dir, path.dirname(dir), child].entries()) {
      const alias = path.join(root, `alias-${i}`);
      fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
      cleanup.push(() => fs.unlinkSync(alias));
      other.path = alias;
      expect(hub.registeredTree(task)).toBeUndefined();
    }
    entries.pop();
    expect(hub.registeredTree(task)).toEqual(tree);
  });

  it('物理隔离检查拒绝兄弟树路径下被替换的目录实体', () => {
    const { grant, dir, registry, host, task, tree } = fixture();
    const other = mkdir(path.join(path.dirname(dir), 'sibling'));
    registry.trees.push(pinTaskTree(8, grant, other));
    expect(host.registered(task.id)).toEqual(tree);
    const moved = other + '-old';
    fs.renameSync(other, moved);
    cleanup.push(() => fs.renameSync(moved, other));
    mkdir(other);
    expect(host.registered(task.id)).toBeUndefined();
  });

  it('物理隔离检查独立拒绝同目录和双向祖先，不因共同父目录误拒', () => {
    const { root, project, dir, tree, host } = fixture();
    const child = mkdir(path.join(dir, 'child'));
    expect(host.isolatedFrom(tree, [project])).toBe(true);
    for (const other of [dir, root, child]) expect(host.isolatedFrom(tree, [project, other])).toBe(false);
  });

  it('拒绝重复授权、重复任务、共享树和嵌套树', () => {
    const { project, dir, grant, tree, registry, task, host } = fixture();
    for (const other of [grant, pinWorkspace('ws-2', project), pinWorkspace(grant.id, dir)]) {
      registry.grants = [grant, other];
      expect(host.grants()).toEqual([]);
      expect(host.registered(task.id)).toBeUndefined();
    }
    registry.grants = [grant];
    const child = mkdir(path.join(dir, 'child'));
    for (const other of [tree, pinTaskTree(8, grant, dir), pinTaskTree(8, grant, child),
      pinTaskTree(task.id, grant, mkdir(path.join(path.dirname(dir), 'other')))]) {
      registry.trees = [tree, other];
      expect(host.registered(task.id)).toBeUndefined();
      expect(host.registered(other.taskId)).toBeUndefined();
    }
    registry.trees = [pinTaskTree(task.id, grant, project)];
    expect(host.registered(task.id)).toBeUndefined();
  });
});
