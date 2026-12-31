import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { createAssignmentRuntime, type AssignmentAuthority } from './assignmentRuntime.js';
import { HubApi } from './api.js';
import { LocalArtifactRegistry } from './artifactRegistry.js';
import { ProposalCollector, type ProposalPort } from './proposalCollector.js';
import { RunCollector, type RunPort } from './runCollector.js';
import { artifactTransition } from './artifacts.js';
import { HubError, type Artifact, type TaskStore } from './contract.js';
import { HubDispatch, type OwnerPort, type PrepareTask } from './dispatch.js';
import { FrontInbox, type FrontPort } from './front.js';
import { createRouteCards } from './routeCards.js';
import { createFileTools, type FileAuthority } from './fileTools.js';
import { FrontRecovery } from './frontRecovery.js';
import { createVerifiedLetter } from './letterProof.js';
import { attachedRegistry, type HubChannelRegistry } from './channelRegistry.js';
import { createLetterScope } from './letterScope.js';
import type { MergeGit } from './merge.js';
import { MergeRecovery } from './mergeRecovery.js';
import { openManagerOwnerGate, type ManagerGate, type ManagerOwnerSource } from './managerOwner.js';
import type { OwnerGate } from './owner.js';
import { createRoleChannel, type RoleChannelDeps } from './roleChannel.js';
import { createRoleReader } from './roleReader.js';
import { createHubRoleTools, type HubRoleDeps } from './roleTools.js';
import { HubStore } from './store.js';
import { buildHubSnapshot } from './view.js';
import { HubWorkspaces, type WorkspaceAuthority } from './workspace.js';

/** 只由进程宿主提供。一个库对应一个宿主；不从用户请求或偏好恢复能力。 */
export interface HubHost extends Pick<HubRoleDeps, 'artifacts' | 'verifiedLetter'> {
  databasePath: string;
  authority: WorkspaceAuthority;
  gate: OwnerGate | ManagerOwnerSource;
  /** 按原任务和双负责人幂等准备工作树与身份；不得启动会话或发送消息。 */
  prepareTask?: PrepareTask;
  /** 仅恢复既有登记，绝不为已受理或结果未知的原信新建资源。 */
  restoreTask?: PrepareTask;
  /** 持久的受信授权代次，不能使用工作空间 id 或页面参数替代。 */
  routeGeneration?(workspaceId: string): string | undefined;
  fileAuthority?: FileAuthority;
  /** 所有投递及恢复均退出后，释放宿主持有的登记连接。 */
  closeResources?(): void;
  runnerBridge?: Pick<ReturnType<typeof import('./runnerBridge.js').createRunnerBridge>, 'bind' | 'changed' | 'close'>;
  front: FrontPort & { stop?(): Promise<unknown>; available?(): boolean };
  /** 撤销绑定、取消外部等待并让在途调用返回；不撤销已受理消息。 */
  attach(tools: ReturnType<typeof createHubRoleTools>): () => void;
  report(problem: 'dispatch' | 'front' | 'merge' | 'close'): void;
}

type ChannelSource = Pick<RoleChannelDeps, 'original' | 'current' | 'registration' | 'run'>;
/** 服务器只接收按真实运行实例绑定的通道，不向引擎暴露裸业务工具或可替换的原信核验。 */
export interface HubRuntimeHost extends Omit<HubHost, 'attach' | 'verifiedLetter' | 'artifacts'> {
  project?: import('./projectTools.js').ProjectTool;
  bindFront?(resolve: () => import('./frontText.js').FrontTextDeps | undefined): void;
  artifacts?: never;
  runs: RunPort;
  proposals: ProposalPort;
  attach?: never;
  verifiedLetter?: never;
  /** 缺省仅记录批准；隔离验证由可信宿主显式提供合成仓库端口。 */
  mergeGit?: MergeGit;
  assignments?: Omit<AssignmentAuthority, 'current'> & Partial<Pick<AssignmentAuthority, 'current'>>;
  /** 第二参仅由受信宿主保存；不交给角色、网页或工作树进程。 */
  attachChannel(bind: (source: ChannelSource) => ReturnType<typeof createRoleChannel>,
    collect: (kind: 'proposal' | 'run', taskId: number, workspaceId: string, handle: symbol, recheck?: () => void) => Promise<Artifact>,
    context: { store: Pick<TaskStore, 'get'>; workspaces: Pick<HubWorkspaces, 'registeredTree'> }): () => void;
  /** 仅等待已撤销的宿主采集退出。 */
  drainEvidence?(): Promise<void>;
  captureFor?(request: import('./hostProducers.js').EvidenceRequest, signal: AbortSignal,
    current: () => boolean): Promise<{ kind: 'proposal' | 'run'; artifact: unknown }>;
}

interface Environment {
  assignmentJobs?: AssignmentAuthority['current'];
  local: ConstructorParameters<typeof HubWorkspaces>[0];
  owners(store: TaskStore, gate: OwnerGate): OwnerPort;
}

/** 启动边界不能因旧宿主或混合对象降级为裸工具。 */
export function assembleRuntimeHub(host: HubRuntimeHost, env: Environment) {
  if (!host || typeof host !== 'object' || 'attach' in host || 'verifiedLetter' in host
    || typeof host.attachChannel !== 'function') throw new HubError(503, '管家运行通道尚未就绪');
  return assembleHub(host, env, true);
}

export function assembleHub(host: HubHost | HubRuntimeHost, env: Environment, runtimeOnly = false) {
  const runtime = 'attachChannel' in host;
  if (runtimeOnly && !runtime) throw new HubError(503, '管家运行通道尚未就绪');
  if (!isAbsolute(host.databasePath) || !host.authority || !host.gate || !host.front
    || (runtime ? 'artifacts' in host || typeof host.attachChannel !== 'function'
      || typeof host.runs?.current !== 'function' || typeof host.runs.consume !== 'function'
      || typeof host.proposals?.target !== 'function' || typeof host.proposals.consume !== 'function'
      : typeof host.artifacts?.snapshot !== 'function' || typeof host.attach !== 'function')) {
    throw new HubError(503, '管家宿主尚未就绪');
  }
  const store = new HubStore(host.databasePath);
  const workspaces = new HubWorkspaces(env.local, host.authority);
  let assignments: ReturnType<typeof createAssignmentRuntime> | undefined;
  let registry: LocalArtifactRegistry | undefined;
  let inbox: FrontInbox | undefined;
  let routes: ReturnType<typeof createRouteCards> | undefined;
  let detach: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  let ready = false;
  let factory: Parameters<HubRuntimeHost['attachChannel']>[0] | undefined;
  let resumeOwners: (() => Promise<void>) | undefined;
  let restoring: Promise<void> | undefined;
  let managerOwners: ReturnType<typeof openManagerOwnerGate> | undefined;
  function report(problem: Parameters<HubHost['report']>[0]) {
    try { host.report(problem); } catch { /* 诊断不能影响已提交的操作。 */ }
  }
  let collecting = 0;
  let drained: (() => void) | undefined;
  // 仅限制外部采集等待；派信、前台和合并仍须等到真实回执落盘。
  function waitForCollectors() {
    if (!collecting && !(runtime && host.drainEvidence)) return;
    // 先同步挂好计数回执，等 detach 撤权后再取生产者的在途任务；二者共用同一截止期。
    const tickets = collecting ? new Promise<void>(done => { drained = done; }) : undefined;
    const evidence = Promise.resolve().then(() => runtime ? host.drainEvidence?.() : undefined);
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        drained = undefined;
        report('close');
        resolve();
      }, 5000);
      void Promise.allSettled([tickets, evidence]).then(results => {
        clearTimeout(timer);
        drained = undefined;
        if (results.some(r => r.status === 'rejected')) report('close');
        resolve();
      });
    });
  }
  function release() {
    for (const resource of [managerOwners, registry, inbox, routes, assignments, workspaces, store, { close: () => host.closeResources?.() }]) {
      try { resource?.close(); } catch { report('close'); }
    }
  }
  try {
    const workspaceGrant = (id: string) => ready && workspaces.workspaceGrant(id);
    const workspaceAllowed = (id: string) => workspaceGrant(id) !== false;
    const source = host.gate;
    const gate: ManagerGate = 'authorize' in source ? {
      authorize: (task, role, purpose) => workspaceAllowed(task.workspaceId) ? source.authorize(task, role, purpose) : undefined,
      provesAbsent: (session, id) => ready && source.provesAbsent?.(session, id) === true,
    } : {
      authorize: () => undefined,
      ready: () => ready,
      onRecovery(resume) { resumeOwners = resume; },
      bindRunners(checks) { host.runnerBridge?.bind({ ...checks, letter: id => ready ? store.letterById(id) : undefined }); },
      letter(grant, id) {
        if (!ready || grant.action !== 'resume') return;
        const letter = store.letterById(id);
        if (letter?.id === id && letter.taskId === grant.taskId && letter.to === grant.role &&
            letter.sessionId === grant.sessionId && (letter.state === 'unknown' || letter.state === 'accepted')) return letter.text;
      },
      openManager(check) {
        if (managerOwners || ready || closing) throw new HubError(503, '负责人宿主重复挂接');
        managerOwners = openManagerOwnerGate(host.databasePath, store, workspaces, source, check);
        return managerOwners;
      },
    };
    // 已受理信不会再进入派发；先恢复原树和原身份，未知信也只恢复以供查证。
    async function restoreOpen() {
      if (!host.restoreTask) return;
      const seen = new Set<number>();
      for (const letter of store.unsettled()) {
        if (!ready) return;
        if (letter.state === 'pending' || seen.has(letter.taskId)) continue;
        const task = store.get(letter.taskId);
        if (!task || task.owners[letter.to] !== letter.sessionId || ['merged', 'abandoned'].includes(task.phase)) continue;
        const grant = workspaceGrant(task.workspaceId);
        if (!grant) continue;
        seen.add(task.id);
        try {
          if (await host.restoreTask(task) !== true || !ready || workspaceGrant(task.workspaceId) !== grant ||
              store.get(task.id)?.revision !== task.revision) report('dispatch');
        } catch { report('dispatch'); }
      }
    }
    const prepare = host.prepareTask;
    const dispatch = new HubDispatch(store, env.owners(store, gate), prepare === undefined ? undefined : async task => {
      const grant = workspaceGrant(task.workspaceId);
      if (grant === false) return false;
      // 后续 pending 不能使已开工任务在丢失登记后按新任务重建，哪怕原信已 handled。
      const prior = host.restoreTask && store.letters(task.id).some(l =>
        l.state === 'accepted' || l.state === 'handled' || l.state === 'unknown');
      const activate = prior ? host.restoreTask! : prepare;
      return await activate.call(host, task) === true && workspaceGrant(task.workspaceId) === grant;
    });
    if (host.routeGeneration) {
      routes = createRouteCards(host.databasePath, {
        api: { handle: (...args) => api.handle(...args), sendReviewed: (body, rev) => api.sendReviewed(body, rev) }, store,
        scope() {
          const grants = workspaces.list().flatMap(({ id }) => {
            const generation = workspaceAllowed(id) && host.routeGeneration?.(id);
            return generation ? [{ workspaceId: id, generation }] : [];
          });
          const ids = new Set(grants.map(g => g.workspaceId));
          const taskIds = store.snapshot().tasks.filter(t => ids.has(t.workspaceId) && !['merged', 'abandoned'].includes(t.phase))
            .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 100).map(t => t.id);
          return { workspaces: grants, taskIds };
        },
      }, host.front);
    }
    const front = inbox = new FrontInbox(host.databasePath, routes?.port ?? host.front, () => {});
    const recovery = new FrontRecovery(front, () => report('front'));
    const merges = 'attachChannel' in host && host.mergeGit
      ? new MergeRecovery(host.databasePath, host.mergeGit, workspaceGrant,
        () => report('merge')) : undefined;
    // 离线裸工具只验证批准转换；运行通道必须实际装有合并恢复器。
    const mergeAvailable = !runtime || !!merges;
    const reconcile = () => merges?.wake().catch(() => report('merge'));
    const readSnapshot = () => {
      const log = store.snapshot();
      const questions = front.snapshot();
      const visible = workspaces.list();
      const allowed = new Set(visible.map(w => w.id));
      const cards = routes?.entries() ?? [];
      const fingerprint = createHash('sha256').update(JSON.stringify([visible, cards, mergeAvailable])).digest('hex');
      const revision = store.checkedSnapshotRevision(log.revision, questions.revision, fingerprint);
      const snapshot = buildHubSnapshot({ revision, tasks: log.tasks.filter(t => allowed.has(t.workspaceId)),
        entries: log.entries.filter(e => allowed.has(e.task.workspaceId)) }, visible, Date.now(), questions.records, mergeAvailable);
      return cards.length ? { ...snapshot, flow: [...snapshot.flow, ...cards] } : snapshot;
    };
    const flush = () => dispatch.flush().catch(() => report('dispatch'));
    // 运行通道与网页使用同一只读端。离线裸工具夹具才可替换登记库。
    let artifacts: HubRoleDeps['artifacts'];
    let collect: Parameters<HubRuntimeHost['attachChannel']>[1];
    if (runtime) {
      const runs = new RunCollector(host.runs);
      const proposals = new ProposalCollector(runs, host.proposals);
      const local = registry = new LocalArtifactRegistry(host.databasePath, proposals, id => store.get(id));
      artifacts = local.reader;
      const register: typeof collect = async (kind, id, workspace, handle, recheck) => {
        const collector = kind === 'run' ? runs : kind === 'proposal' ? proposals : undefined;
        const grant = workspaceGrant(workspace);
        if (!collector || !grant) throw new HubError(403, '工件采集未授权');
        const ticket = await collector.collect(id, workspace, handle);
        if (workspaceGrant(workspace) !== grant) throw new HubError(403, '工件采集未授权');
        recheck?.();
        return local.register(ticket);
      };
      collect = async (...args) => {
        // 先计数再进入宿主端口。即使等待超时，register 落库前仍会复核 ready。
        collecting++;
        try { return await register(...args); }
        finally { if (--collecting === 0) drained?.(); }
      };
    } else {
      artifacts = host.artifacts;
    }
    const deps: Omit<HubRoleDeps, 'verifiedLetter'> = {
      store, readSnapshot, now: Date.now, artifacts, artifactReader: runtime ? artifacts : undefined, workspaceAllowed,
      files: runtime && host.fileAuthority ? createFileTools(store, workspaces, host.fileAuthority) : undefined,
      notify: task => { host.runnerBridge?.changed(task); void flush(); },
      routeAuto(op, text) {
        if (host.front.available && !host.front.available()) throw new HubError(503, '没有可用的前台账号');
        front.routeAuto(op, text); void recovery.wake();
      },
    };
    const api: HubApi = new HubApi({ ...deps, mergeAvailable, routeAction: routes?.action, transition: artifactTransition(artifacts),
      notify(saved) {
        deps.notify(saved);
        // 这只是唤醒信号；实际许可来自不可变的验收与用户批准日志。
        if (saved.phase === 'merging' && saved.approved) void reconcile();
      },
    });
    if (runtime) {
      const authority = host.assignments;
      if (authority) assignments = createAssignmentRuntime(host.databasePath, store, workspaces, {
        current: id => env.assignmentJobs ? env.assignmentJobs(id) : authority.current?.(id),
        execution: authority.execution, invocation: authority.invocation.bind(authority),
        permits: authority.permits.bind(authority), inspect: authority.inspect.bind(authority), submit: authority.submit.bind(authority),
      }, (task, tree) => {
        if (!ready || closing || !managerOwners) return false;
        const grant = managerOwners.gate.authorize(task, 'architect', 'existing');
        return grant?.action === 'resume' && grant.taskId === task.id && grant.revision === task.revision
          && grant.sessionId === task.owners.architect && grant.workspaceId === task.workspaceId
          && grant.tree === tree.identity && grant.cwd === tree.path && ready && !closing;
      });
      const entryAt = store.entryAt.bind(store);
      const reader = createRoleReader({ store, workspaceAllowed, workspaceGrant, entryAt });
      detach = host.attachChannel(factory = source => {
        if (!ready) throw new HubError(503, '管家会话未挂接');
        const current = () => ready ? source.current() : undefined;
        const scope = createLetterScope(() => {
          const live = current();
          if (live?.kind === 'owner' && live.authorizedMain === true && live.turnId) {
            return { sessionId: live.sessionId, turnId: live.turnId };
          }
        });
        const verifiedLetter = createVerifiedLetter({ store, entryAt, letterById: store.letterById.bind(store),
          execution: scope.execution, currentTurn: scope.currentTurn });
        const tools = createHubRoleTools({ ...deps, verifiedLetter }, reader);
        const { sessionId, taskId, revision, role } = source.original;
        const assignment = role === 'architect' && source.run
          ? assignments?.attach(sessionId, taskId, revision, source.run) : undefined;
        const capture = host.captureFor;
        return createRoleChannel({ assignment, project: role === 'architect' ? host.project : undefined, store, workspaces: { workspaceAllowed, workspaceGrant }, tools, original: source.original,
          evidence: role === 'architect' && capture ? (kind, operationId, signal, valid) =>
            capture({ taskId, revision, sessionId, operationId, kind }, signal, valid) : undefined,
          current, registration: ref => ready ? source.registration(ref) : undefined, withLetter: scope.withLetter });
      }, collect!, { store: { get: id => store.get(id) }, workspaces });
    } else {
      // 仅供离线装配验证，服务器启动契约不接受此入口。
      const tools = createHubRoleTools({ ...deps, verifiedLetter: (call, role) => host.verifiedLetter(call, role) });
      detach = host.attach({
        definitions: binding => ready ? tools.definitions(binding) : [],
        execute(...args) {
          if (!ready) throw new HubError(503, '管家会话未挂接');
          return tools.execute(...args);
        },
      });
    }
    if (typeof detach !== 'function') throw new HubError(503, '管家会话未挂接');
    ready = true;
    return {
      ownsRegistry(registry: HubChannelRegistry) {
        return !!(ready && registry && factory && detach && attachedRegistry(detach, factory) === registry);
      },
      // 正文尚未到达时不知道目标；成功响应也会返回所有可见任务，因此固定整个可见集合。
      beginRequest() {
        const before = workspaces.captureGrants();
        return { handle(...args: Parameters<HubApi['handle']>) {
          if (!ready) return { status: 503, body: { error: '管家未就绪' } };
          const after = workspaces.captureGrants();
          if (after.size !== before.size || [...before].some(([id, token]) => after.get(id) !== token)) {
            return { status: 403, body: { error: '工作空间授权已变化，请刷新核对' } };
          }
          return api.handle(...args);
        } };
      },
      handle(...args: Parameters<HubApi['handle']>) {
        return ready ? api.handle(...args) : { status: 503, body: { error: '管家未就绪' } };
      },
      assignmentPage: (ownerId: string, after?: string) => ready ? assignments?.reconcile(ownerId, after) : undefined,
      /** 仅对账持久信件、前台请求和已明确批准的合并，不按业务阶段启动开发。 */
      async recover() {
        if (!ready) return;
        try { routes?.recover(); } catch { report('front'); }
        // 已受理的原信不会再次进入 dispatch，先检查本机遗留队首。
        const dispatchReady = async () => {
          if (host.restoreTask) {
            restoring ??= Promise.resolve().then(restoreOpen).finally(() => { restoring = undefined; });
            await restoring;
          }
          if (ready) await resumeOwners?.();
          if (ready) await flush();
        };
        await Promise.all([dispatchReady(), !host.front.available || host.front.available() ? recovery.wake() : undefined, reconcile()]);
      },
      /** 仅供可信宿主按前台原号查证；不作为 HTTP 或角色工具。 */
      reconcileExhaustedFront(id: string): Promise<void> {
        return ready ? recovery.reconcileExhausted(id) : Promise.resolve();
      },
      close(): Promise<void> {
        if (closing) return closing;
        ready = false;
        host.runnerBridge?.close();
        // 先禁止新调用，再撤销绑定。在途真实回执仍须落盘，所有端口退出后才关库。
        // 只在总装关闭时停止前台；单个角色通道换版不触碰其他问答。
        const stopFront = Promise.resolve().then(() => host.front.stop?.());
        closing = Promise.allSettled([dispatch.stop(), recovery.stop(), merges?.stop(), stopFront, restoring,
          waitForCollectors()]).then(results => {
          if (results.some(result => result.status === 'rejected')) report('close');
          release();
        });
        try { detach?.(); } catch { report('close'); }
        return closing;
      },
    };
  } catch (error) {
    host.runnerBridge?.close();
    release();
    throw error;
  }
}
