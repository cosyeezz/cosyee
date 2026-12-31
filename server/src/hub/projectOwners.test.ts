import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createProjectOwners } from './projectOwners.js';
import { HubStore } from './store.js';
import { createTaskOwners } from './taskOwners.js';
import { LocalWorkspaceAuthority, pinTaskTree, pinWorkspace } from './workspaceAuthority.js';

function fixture() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'project-owners-'));
  const databasePath = join(root, 'hub.sqlite'), project = join(root, 'project'), dir = join(root, 'tree');
  mkdirSync(project);
  mkdirSync(dir);
  const store = new HubStore(databasePath);
  const task = store.create({ id: 'create', fingerprint: 'create', actor: { role: 'user' }, at: 1 }, 'w', '任务');
  const handles: { close(): void }[] = [store];
  onTestFinished(() => {
    for (const handle of handles.reverse()) handle.close();
    rmSync(root, { recursive: true, force: true });
  });
  const state = { live: true, registered: true };
  function open(generation = 'g', accountId = 'local') {
    const grant = pinWorkspace('w', project), tree = pinTaskTree(task.id, grant, dir);
    const authority = new LocalWorkspaceAuthority(() => ({ grants: [grant], trees: state.registered ? [tree] : [] }));
    const options = { databasePath, workspaceId: 'w', accountId, generation };
    const source = createProjectOwners({ ...options, tree: id => authority.registered(id), live: () => state.live });
    const owners = createTaskOwners({ ...options, authority, config: { model: 'test', effort: 'medium' },
      current: source.current, provesAbsent: source.provesAbsent });
    handles.push(source, owners);
    return { source, owners };
  }
  return { open, state, databasePath, task, store, ...task.owners };
}

it('仅为就绪通道的已登记任务双主出证，普通 UUID、缺树、关闭及历史未知均拒绝', () => {
  const { open, state, analyst, architect } = fixture();
  const { source } = open();
  for (const id of [analyst, architect]) {
    expect(source.current(id)).toEqual({ isolated: true, accountId: 'local', generation: 'g' });
    expect(source.provesAbsent(id, 'unknown')).toBe(false);
  }
  expect(source.current(randomUUID())).toBeUndefined();
  state.live = false;
  expect(source.current(analyst)).toBeUndefined();
  state.live = true;
  state.registered = false;
  expect(source.current(architect)).toBeUndefined();
  state.registered = true;
  source.close();
  expect(source.current(analyst)).toBeUndefined();
});

it('独立连接重开后跟随最新版本，放弃任务后立即拒绝', async () => {
  const { open, task, store, analyst } = fixture();
  const first = open();
  expect(await first.owners.prepareTask(task)).toBe(true);
  first.owners.close();
  first.source.close();
  const latest = store.commit({ id: 'advance', fingerprint: 'advance', actor: { role: 'user' }, at: 2 }, 1,
    {}, { task: { ...task, revision: 2 }, notices: [] });
  const next = open();
  expect(await next.owners.restoreTask(latest)).toBe(true);
  expect(next.owners.gate.current(analyst)).toMatchObject({ revision: 2 });
  store.commit({ id: 'stop', fingerprint: 'stop', actor: { role: 'user' }, at: 3 }, 2,
    {}, { task: { ...latest, revision: 3, phase: 'abandoned' }, notices: [] });
  expect(next.source.current(analyst)).toBeUndefined();
});

it.each([['other', 'local'], ['g', 'another']])('重启换代或换号不能覆盖原授权 %s %s', async (generation, account) => {
  const { open, task, analyst, architect } = fixture();
  const first = open();
  expect(await first.owners.prepareTask(task)).toBe(true);
  const changed = open(generation, account);
  expect(changed.source.current(analyst)).toBe('revoked');
  expect(await changed.owners.restoreTask(task)).toBe(false);
  expect(first.source.current(architect)).toBe('revoked');
  expect(await open().owners.restoreTask(task)).toBe(false);
});

it.each(['首版', '占号'])('另一角色的%s与最新任务不符时也拒绝当前角色', kind => {
  const { open, databasePath, analyst, architect, store, task } = fixture();
  store.commit({ id: 'advance', fingerprint: 'advance', actor: { role: 'user' }, at: 2 }, 1,
    {}, { task: { ...task, revision: 2 }, notices: [] });
  const { source } = open();
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(databasePath);
  try {
    if (kind === '首版') {
      db.prepare("UPDATE hub_journal SET entry=json_set(entry,'$.task.owners.architect',?) WHERE revision=1").run(randomUUID());
    } else {
      db.prepare('UPDATE hub_owners SET session=? WHERE session=?').run(randomUUID(), architect);
    }
    expect(source.current(analyst)).toBeUndefined();
  } finally { db.close(); }
});
