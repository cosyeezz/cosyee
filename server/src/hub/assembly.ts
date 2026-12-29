import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { createAssignmentRuntime, type AssignmentAuthority } from './assignmentRuntime.js';
import { HubApi } from './api.js';
import { LocalArtifactRegistry } from './artifactRegistry.js';
import { ProposalCollector, type ProposalPort } from './proposalCollector.js';
import { RunCollector, type RunPort } from './runCollector.js';
import { artifactTransition } from './artifacts.js';
import { HubError, type Artifact, type TaskStore } from './contract.js';
import { HubDispatch, type OwnerPort } from './dispatch.js';
import { FrontInbox, type FrontPort } from './front.js';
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
  front: FrontPort & { stop?(): Promise<unknown> };
  /** 撤销绑定、取消外部等待并让在途调用返回；不撤销已受理消息。 */
  attach(tools: ReturnType<typeof createHubRoleTools>): () => void;
  report(problem: 'dispatch' | 'front' | 'merge' | 'close'): void;
}

type ChannelSource = Pick<RoleChannelDeps, 'original' | 'current' | 'registration' | 'run'>;
/** 服务器只接收按真实运行实例绑定的通道，不向引擎暴露裸业务工具或可替换的原信核验。 */
export interface HubRuntimeHost extends Omit<HubHost, 'attach' | 'verifiedLetter' | 'artifacts'> {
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
  let detach: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  let ready = false;
  let factory: Parameters<HubRuntimeHost['attachChannel']>[0] | undefined;
  let resumeOwners: (() => Promise<void>) | undefined;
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
    for (const resource of [managerOwners, registry, inbox, assignments, workspaces, store]) {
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
    const dispatch = new HubDispatch(store, env.owners(store, gate));
    const front = inbox = new FrontInbox(host.databasePath, host.front, () => {});
    const recovery = new FrontRecovery(front, () => report('front'));
    const merges = 'attachChannel' in host && host.mergeGit
      ? new MergeRecovery(host.databasePath, host.mergeGit, workspaceGrant,
        () => report('merge')) : undefined;
    const reconcile = () => merges?.wake().catch(() => report('merge'));
    const readSnapshot = () => {
      const log = store.snapshot();
      const questions = front.snapshot();
      const visible = workspaces.list();
      const allowed = new Set(visible.map(w => w.id));
      const fingerprint = createHash('sha256').update(JSON.stringify(visible)).digest('hex');
      const revision = store.checkedSnapshotRevision(log.revision, questions.revision, fingerprint);
      return buildHubSnapshot({ revision, tasks: log.tasks.filter(t => allowed.has(t.workspaceId)),
        entries: log.entries.filter(e => allowed.has(e.task.workspaceId)) }, visible, Date.now(), questions.records);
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
      store, readSnapshot, now: Date.now, artifacts, workspaceAllowed,
      notify: () => { void flush(); },
      routeAuto(op, text) { front.routeAuto(op, text); void recovery.wake(); },
    };
    const api = new HubApi({ ...deps, transition: artifactTransition(artifacts),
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
        return createRoleChannel({ assignment, store, workspaces: { workspaceAllowed, workspaceGrant }, tools, original: source.original,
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
        // 已受理的原信不会再次进入 dispatch，先检查本机遗留队首。
        const dispatchReady = async () => {
          await resumeOwners?.();
          if (ready) await flush();
        };
        await Promise.all([dispatchReady(), recovery.wake(), reconcile()]);
      },
      /** 仅供可信宿主按前台原号查证；不作为 HTTP 或角色工具。 */
      reconcileExhaustedFront(id: string): Promise<void> {
        return ready ? recovery.reconcileExhausted(id) : Promise.resolve();
      },
      close(): Promise<void> {
        if (closing) return closing;
        ready = false;
        // 先禁止新调用，再撤销绑定。在途真实回执仍须落盘，所有端口退出后才关库。
        // 只在总装关闭时停止前台；单个角色通道换版不触碰其他问答。
        const stopFront = Promise.resolve().then(() => host.front.stop?.());
        closing = Promise.allSettled([dispatch.stop(), recovery.stop(), merges?.stop(), stopFront,
          waitForCollectors()]).then(results => {
          if (results.some(result => result.status === 'rejected')) report('close');
          release();
        });
        try { detach?.(); } catch { report('close'); }
        return closing;
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
