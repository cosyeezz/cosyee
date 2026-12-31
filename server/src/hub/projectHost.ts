import { createHash } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assembleRuntimeHub, type HubRuntimeHost } from './assembly.js';
import { HubError } from './contract.js';
import type { FrontTextDeps } from './frontText.js';
import { openFrontModel } from './localFront.js';
import type { ProjectOwnerGate } from './owner.js';
import { createProjectDelegates } from './projectDelegates.js';
import { createProjectMerge } from './projectMerge.js';
import { createProjectOwners } from './projectOwners.js';
import { createProjectOperations } from './projectOperations.js';
import { createProjectSessions } from './projectSessions.js';
import { createHubRuntimeHost } from './runtimeHost.js';
import { HubStore } from './store.js';
import { createTaskTrees } from './taskTrees.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type Local = Parameters<typeof assembleRuntimeHub>[1]['local'];
function gitPath() {
  const paths = process.platform === 'win32' ? [join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe'),
    join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'cmd', 'git.exe')] : ['/usr/bin/git','/usr/local/bin/git','/opt/homebrew/bin/git'];
  return paths.find(p => statSync(p, { throwIfNoEntry: false })?.isFile());
}

/** 普通桌面：独立的双主文本会话，原生工具始终为空。只向宿主角色通道提交结构化请求。 */
export function openProjectHub(home: string, local: Local, workspace: string, resolve: () => FrontTextDeps | undefined) {
  const deps = resolve(), git = gitPath();
  if (!deps || !git || !statSync(join(workspace, '.git'), { throwIfNoEntry: false })?.isDirectory()) return;
  const pin = Object.freeze({ ...deps.binding });
  const workspaceId = hash(workspace), generation = hash(JSON.stringify(pin));
  const dir = join(home, 'hub-projects', workspaceId);
  const root = join(dir, 'trees'), databasePath = join(dir, 'hub.sqlite');
  const report: HubRuntimeHost['report'] = problem => console.warn('[hub] 项目宿主未完成', problem);
  let closed = false;
  function resolvePinned() {
    if (closed || !local.list().list.some(w => w.path === workspace)) return;
    const now = resolve();
    if (now && isDeepStrictEqual(now.binding, pin) && isDeepStrictEqual(now.authorize(), pin)) return now;
  }
  const live = () => !!resolvePinned();
  if (!live()) return;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const trees = createTaskTrees({ root, workspace, workspaceId, git, generation }, live);
  const tree = (id: number) => trees.authority.registered(id);
  const store = new HubStore(databasePath);
  const cleanup: (() => void)[] = [() => store.close()];
  function closeResources() {
    if (closed) return;
    closed = true;
    for (const release of cleanup.reverse()) try { release(); } catch { report('close'); }
  }
  try {
    const owners = createProjectOwners({ databasePath, workspaceId, accountId: pin.accountId, generation, tree, live });
    cleanup.push(() => owners.close());
    const current = (id: string) => { const proof = owners.current(id); return !!proof && proof !== 'revoked'; };
    const token = Symbol();
    const gate: ProjectOwnerGate = { authorize(task, role) {
      const sessionId = task.owners[role], actual = tree(task.id);
      if (!actual || !isDeepStrictEqual(task, store.get(task.id)) || !current(sessionId)) return;
      return { taskId: task.id, workspaceId, revision: task.revision, role, sessionId, cwd: actual.path,
        accountId: pin.accountId, engine: 'text', placement: 'local', action: 'resume', config: { model: pin.model, effort: 'default' },
        tree: actual.identity, generation: token };
    } };
    const sessions = createProjectSessions({ databasePath, resolve: resolvePinned, live, report: () => report('dispatch') });
    cleanup.push(() => { void sessions.close().catch(() => report('close')); });
    const delegates = createProjectDelegates({ databasePath, resolve: resolvePinned, task: id => store.get(id), live });
    cleanup.push(() => { void delegates.close().catch(() => report('close')); });
    // 不把本项目历史交给切换后的另一个账号；前台与负责人使用同一次核验得到的绑定。
    const front = openFrontModel(databasePath, resolvePinned);
    cleanup.push(() => { void front.stop().catch(() => report('close')); });
    let runtime: HubRuntimeHost;
    const ops = createProjectOperations({ root, tree, git, task: id => store.get(id), current,
      capture: (...args) => runtime.captureFor!(...args) });
    cleanup.push(() => ops.files.close());
    runtime = createHubRuntimeHost({ databasePath, authority: trees.authority, gate: { authorize: () => undefined },
      runners: () => ({ resolve: () => ({ kind: 'denied' }) }), evidence: ops.evidence, fileAuthority: ops.files.authority,
      front: { ...front, stop: async () => { await Promise.all([front.stop(), sessions.close(), delegates.close()]); } }, report, closeResources,
      routeGeneration: id => id === workspaceId && live() ? generation : undefined,
      prepareTask: async task => live() && await trees.prepareTask(task) && live(),
      restoreTask: async task => live() && await trees.restoreTask(task) && live() });
    runtime.project = (request, signal, valid) => request.name === 'hub_delegate'
      ? delegates.run(request, signal, valid) : ops.project(request, signal, valid);
    runtime.mergeGit = createProjectMerge({ git, workspace, workspaceId, tree, current: live });
    const attach = runtime.attachChannel;
    runtime.attachChannel = (factory, collect, context) => {
      const stop = attach(factory, collect, context);
      try {
        const detach = sessions.bind(factory);
        return () => { try { detach(); } finally { stop(); } };
      } catch (error) { stop(); throw error; }
    };
    const hub = assembleRuntimeHub(runtime, { local, owners: tasks => sessions.owners(tasks, gate) });
    const recover = async () => {
      for (const task of store.snapshot().tasks) {
        if (closed) return;
        if (!['merged','abandoned'].includes(task.phase) && !(await trees.restoreTask(task)) && task.phase === 'merging') {
          throw new HubError(409, '合并任务的原工作树不可用');
        }
      }
      await hub.recover();
      if (!closed) sessions.recover();
    };
    void recover().catch(() => report('dispatch'));
    return hub;
  } catch (error) { closeResources(); throw error; }
}
