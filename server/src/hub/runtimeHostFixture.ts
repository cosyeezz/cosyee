import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, onTestFinished, vi } from 'vitest';
import { Manager } from '../claude/manager.js';
import { createAppTools, runnerTools } from '../engine/host/appTools.js';
import { createClaudeAdapter } from '../engine/adapters/claude/index.js';
import { FakeClaude } from '../engine/adapters/claude/fake.js';
import { fileAccountSites } from '../engine/host/claudeAccounts.js';
import { createHostTestRegistry } from '../engine/runtime/testing.js';
import type { OwnerGate } from './owner.js';
import { createHandler, type HttpDeps } from '../http.js';
import { SessionMailbox } from '../session/mailbox.js';
import { SessionStore } from '../session/store.js';
import { HandoffStore } from '../session/coordinator/handoffStore.js';
import { DotState } from '../state.js';
import { StateStore } from '../workspaces.js';
import { LocalArtifactRegistry } from './artifactRegistry.js';
import { artifactSemantics } from './artifactSemantics.js';
import { assembleRuntimeHub, type HubRuntimeHost } from './assembly.js';
import { HubChannelRegistry } from './channelRegistry.js';
import type { Delivery, HubTask, Role, TaskStore } from './contract.js';
import type { ManagerGate, ManagerOwnerSource } from './managerOwner.js';
import type { MergeRequest } from './merge.js';
import { syntheticMergeGit } from './mergeGit.js';
import type { ProposalObservation, ProposalTarget } from './proposalCollector.js';
import type { RunGrant, RunObservation } from './runCollector.js';
import type { HubSnapshot } from './view.js';
import { issueWorkspaceCredential, LocalWorkspaceAuthority, pinTaskTree, pinWorkspace, reopenWorkspaceCredential } from './workspaceAuthority.js';

const accountId = 'default', workspaceId = 'local', taskId = 1;
const target = 'refs/heads/target', source = 'refs/heads/task';
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

function diskFixture() {
  const temp = realpathSync(tmpdir());
  const root = mkdtempSync(join(temp, 'cosyee-hub-merge-'));
  const cwd = join(root, 'task-tree'), workspace = join(root, 'workspace');
  const stateFile = join(root, 'state.json'), databasePath = join(root, 'hub.sqlite');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'Test', GIT_COMMITTER_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  function git(args: string[], input = '') {
    return execFileSync('git', args, { cwd: root, env, input, encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();
  }
  function commit(script: string, parent?: string) {
    const blob = git(['hash-object', '-w', '--stdin'], script);
    const tree = git(['mktree'], `100644 blob ${blob}\tcheck.cjs\n`);
    return git(['commit-tree', tree, ...parent ? ['-p', parent] : [], '-m', 'synthetic']);
  }
  const read = (ref: string) => git(['rev-parse', '--verify', ref]);
  const remove = () => {
    assert(dirname(root) === temp && /^cosyee-hub-merge-[\w-]+$/.test(basename(root)) && realpathSync(root) === root);
    rmSync(root, { recursive: true });
  };
  try {
    git(['init', '--bare', '--template=', '--object-format=sha1', '--initial-branch=target', '.']);
    const base = commit('');
    git(['update-ref', target, base]);
    git(['update-ref', source, base]);
    mkdirSync(cwd);
    mkdirSync(workspace);
    writeFileSync(stateFile, '{}', { flag: 'wx' });
    const grant = pinWorkspace(workspaceId, workspace);
    const credential = issueWorkspaceCredential(grant, pinTaskTree(taskId, grant, cwd), 'epoch-1')!;
    const credentialFile = join(root, 'approval.json');
    const authorityFile = join(root, 'host-authority.json');
    writeFileSync(credentialFile, credential.encoded, { flag: 'wx' });
    writeFileSync(authorityFile, JSON.stringify(credential.approval), { flag: 'wx' });
    return { root, cwd, stateFile, databasePath, base, git, read, commit, remove, credentialFile, authorityFile };
  } catch (error) { remove(); throw error; }
}

function open(disk: ReturnType<typeof diskFixture>) {
  const { root, cwd, stateFile, databasePath, base, read, commit, git } = disk;
  const approval: NonNullable<ReturnType<typeof issueWorkspaceCredential>>['approval'] = JSON.parse(readFileSync(disk.authorityFile, 'utf8'));
  const { grant, tree } = reopenWorkspaceCredential(readFileSync(disk.credentialFile, 'utf8'), () => approval)!;
  const flags = { revoked: false, generation: Symbol(), outage: false };
  const generation = flags.generation;
  const authority = new LocalWorkspaceAuthority(() => flags.revoked ? { grants: [], trees: [] } : { grants: [grant], trees: [tree] });
  const state = new StateStore(stateFile, { groupsFile: null, defaultDirs: { claude: join(root, 'claude'), codex: join(root, 'codex') } });
  const sessions = new SessionStore({ state, enginesFile: join(root, 'session-engines.json') });
  const home = join(root, 'claude');
  mkdirSync(home, { recursive: true });
  const script = new FakeClaude(home);
  const tools = createAppTools();
  const forwarded = vi.fn(tools.callTool);
  const adapter = createClaudeAdapter({ ...fileAccountSites(), machine: 'local', baseHome: home,
    version: async () => '2.1.351', accounts: {
      listAsync: async () => ({ list: [{ id: accountId, label: 'offline', name: null, plan: null, loggedIn: true,
        disabled: false, isDefault: true, active: true }] }),
      dirFor: id => id === accountId ? null : undefined, activeId: () => accountId, subagentClaudeId: () => accountId,
      sessionAccountState: id => ({ id: accountId, missing: sessions.boundClaudeAccount(id) !== accountId }),
    } });
  let permit: string | undefined;
  // 信箱可先受理，但只有原信已在 Hub 记为 accepted 后才让脚本驱动开轮。
  let mailbox!: SessionMailbox;
  const runtime = createHostTestRegistry([adapter], { workRoot: root, spawn: script.spawn, callTool: forwarded,
    onEvent(_id, event) {
      if (event.kind === 'turn.start') starts.push(...event.data.messageIds);
    },
    database: join(root, 'runtime.sqlite'), skills: [], mcp: [], createMailbox(store) {
    return mailbox = new SessionMailbox({ store, startClosed: true, delivery: {
      async prepare(id, item) {
        if (item.messageId !== permit) return { status: 'busy' };
        return runtime.peekLocal(id)!.prepareDelivery(item, false, 'main');
      },
      async deliver(id, item, claim) { return runtime.peekLocal(id)!.deliverReserved(item, claim); },
    } });
  } });
  const accepted = vi.spyOn(mailbox, 'acceptOwner');
  const handoffs = runtime.store.attach((db, durable) => new HandoffStore(db, durable));
  const dual = { local: Object.assign(runtime, { handoffs }), opened: runtime, connectMailbox() {}, stopDelivery() {}, pendingHandoff: () => false,
    record: (id: string) => runtime.store.get(id),
    hasOwner: (id: string) => !!runtime.peekLocal(id)?.live, hasAnyTurn: (id: string) => !!runtime.peekLocal(id)?.current.turn };
  const manager = new Manager({ store: state, sessionStore: sessions, deferRecover: true, dual,
    dots: new DotState(state), sessions: { locateSync: () => null },
  } as unknown as ConstructorParameters<typeof Manager>[0]);
  // 本地账号只读隔离目录。保留 Manager 的建稿、绑定、检查、系统消息发送和关停。
  Object.assign(manager, {
    accounts: { activeId: () => accountId, validateTarget: (id: string) => ({ ok: id === accountId && realpathSync(home) === home, dir: home }),
      boundAccount: (id: string) => sessions.boundClaudeAccount(id),
      resolve: (id: string) => ({ id: sessions.boundClaudeAccount(id) ?? undefined, dir: null }) },
    profiles: { isBound: () => false, resolve: () => 'synthetic', bind() {} },
    onNewSessionStart() {}, async flushPending() {},
    alignConfigToAccount: (_id: string, _account: string, options: { base: unknown }) => options.base,
  });
  const channels = new HubChannelRegistry();
  let ownerGate!: OwnerGate;
  const registrations = new Map<string, { role: Role; generation: symbol; tree: symbol }>();
  const drafts = vi.spyOn(manager, 'createDraft');
  const db = new sqlite.DatabaseSync(databasePath);
  let store!: TaskStore;
  const task = () => store.get(taskId)!;
  const sourceOf: ManagerOwnerSource = {
    original(id) {
      const t = store.bySession(id);
      if (!t || t.id !== tree.taskId || t.workspaceId !== tree.workspaceId) return;
      const role = t.owners.analyst === id ? 'analyst' : 'architect';
      if (t.owners[role] !== id) return;
      // 预留前只登记隔离的本地主会话槽；此记录本身不能启动驱动或取得工具权限。
      if (!hub.ownsRegistry(channels) || approval.treePath !== cwd || approval.workspacePath !== grant.path) return;
      const bound = sessions.boundClaudeAccount(id), record = runtime.store.get(id), opening = mailbox.opening(id);
      if ((bound && bound !== accountId) || (record && (record.kind !== 'chat' || record.parent || record.cwd !== cwd || record.ephemeral
        || record.account.machine !== 'local' || record.account.type !== 'claude' || record.account.accountId !== bound))
        || (opening && (opening.cwd !== cwd || opening.accountId !== bound || opening.engine !== 'claude' || opening.machine !== 'local'))) return;
      if (!registrations.has(id)) {
        if (registrations.size >= 2 || !authority.isolatedFrom(tree, [grant.path]) || flags.generation !== generation) return;
        registrations.set(id, { role, generation, tree: tree.identity });
      }
      const slot = registrations.get(id)!;
      const authorizedMain = slot.role === role && slot.generation === generation && slot.tree === tree.identity
        && !mailbox.isIsolated(id) && !manager.hasPendingPrompt(id) && (record ? record.sessionId === id && bound === accountId
          : !runtime.peekLocal(id) && (!opening || bound === accountId));
      if (!authorizedMain) return;
      return { sessionId: id, taskId, workspaceId, role, revision: t.revision, kind: 'owner', authorizedMain,
        placement: 'local', engine: 'claude', accountId, cwd, generation, generationId: approval.generation,
        tree: tree.identity, treeId: approval.digest };
    },
    current(id) {
      if (flags.revoked || authority.registered(taskId)?.identity !== tree.identity) return 'revoked';
      const original = this.original(id);
      if (original && authority.isolatedFrom(tree, [grant.path])) return { ...original, generation: flags.generation, isolated: true,
        config: { engine: 'claude', model: 'sonnet', effort: 'high' } };
    },
    provesAbsent: (id, msg) => mailbox.messageState(id, msg) === 'absent',
  };
  function ownership() {
    return db.prepare(`SELECT d.session,d.generation,d.tree,d.account,d.cwd,l.role,l.state,l.reservation FROM hub_manager_drafts d
      JOIN hub_owner_ledger l ON l.session=d.session AND l.reservation=d.reservation ORDER BY l.role`).all();
  }
  function proof(id: string) {
    const now = sourceOf.current(id);
    if (!now || now === 'revoked' || now.generation !== generation || sessions.boundClaudeAccount(id) !== accountId) return;
    const record = runtime.store.get(id);
    if (record?.account.type !== 'claude' || record.cwd !== cwd || record.account.accountId !== accountId) return;
    const s = runtime.peekLocal(id);
    if (!s || !runtime.isCurrent(s) || !runtime.store.matchesSession(s.record) || !hub.ownsRegistry(channels)) return;
    // 与 Manager 建稿、续投共用同一个已打开的门，逐次走 OwnerLedger.inspect 和 checkHubOwner。
    const permit = ownerGate.authorize(task(), now.role, 'existing');
    if (permit?.action !== 'resume' || permit.sessionId !== id || permit.accountId !== record.account.accountId
      || permit.generation !== now.generation || permit.tree !== now.tree || permit.revision !== now.revision) return;
    return { ...now, authorizedMain: permit.action === 'resume' };
  }

  const cleanup: Array<() => void> = [];
  const starts: string[] = [];
  const standby = (id: string) => {
    const t = store.bySession(id);
    assert(t);
    const role = t.owners.analyst === id ? 'analyst' : 'architect';
    const resume = ownerGate.authorize(t, role, 'existing');
    assert(resume?.action === 'resume' && resume.sessionId === id && resume.generation === generation && resume.tree === tree.identity);
    return resume;
  };
  runtime.resources.resolve = request => tools.resources.resolve(request);
  async function session(id: string) {
    const resume = standby(id);
    const existing = runtime.peekLocal(id);
    if (existing) return existing;
    const engine = await runtime.get('claude');
    const s = runtime.localSession(id) ?? runtime.add(engine, { sessionId: resume.sessionId, cwd: resume.cwd, kind: 'chat',
      model: resume.config.model, account: { machine: engine.machine, type: engine.type, accountId: resume.accountId } });
    const retired = new AbortController();
    const registered = () => runtime.peekLocal(id) === s && hub.ownsRegistry(channels) && !retired.signal.aborted;
    const execution = runnerTools({ kind: 'owner', registry: channels, retired: retired.signal,
      begin(instance, version, signal) {
        assert(instance === s && version > 0 && !signal.aborted);
        // 工作空间授权代次保持稳定；通道代次只属于这次驱动启动，跨角色、重开均不可复用。
        const lease = Symbol(`${id}:${version}`);
        const current = () => {
          const live = !signal.aborted && registered() && proof(id);
          return live ? { ...live, generation: lease } : undefined;
        };
        const original = current();
        assert(original);
        return { original, current, letterById: key => store.letters(taskId).find(l => l.id === key) };
      },
    }, registered);
    cleanup.push(tools.register({ engine: 'claude', accountId, hub: execution.hub, onNativeId() {},
      init: { sessionId: id, cwd, isNew: !s.record.native, account: { id: accountId, dir: join(root, 'claude') },
        config: { ...resume.config, permissionMode: 'auto' },
        hooks: { onEvent() {}, onStatus() {}, onSettings() {}, onTurnEnd() {}, onExit() {} } },
    }, execution), () => retired.abort());
    s.bindHub({ sessionId: id }, execution.owner!, registered);
    return s;
  }
  // 仅操作 FakeClaude 的 CLI 标准流；主调用证明、子代理分类和 SDK 请求均由 Claude 驱动处理。
  async function cliCall(proc: FakeClaude['processes'][number], name: string, args: Record<string, unknown>, parent: string | null) {
    const key = randomUUID(), use = randomUUID();
    proc.send({ type: 'assistant', parent_tool_use_id: parent, message: { role: 'assistant', id: randomUUID(), model: 'sonnet',
      content: [{ type: 'tool_use', name: `mcp__cosyee__${name}`, input: args, id: use }] } });
    proc.send({ type: 'control_request', request_id: key, request: { subtype: 'mcp_message', server_name: 'cosyee', tool_use_id: use,
      message: { jsonrpc: '2.0', id: key, method: 'tools/call', params: { name, arguments: args } } } });
    return vi.waitFor(() => {
      const frame = proc.stdin.find(f => f.type === 'control_response' && f.response.request_id === key);
      const reply = frame?.response.response.mcp_response;
      assert(reply?.id === key);
      return reply;
    }, { interval: 5, timeout: 5000 });
  }
  async function turn(role: Role, name: string, args: Record<string, unknown>, mode?: 'revoke' | 'rotate' | 'invalid') {
    const before = task(), id = before.owners[role];
    const letters = store.letters(taskId);
    const letter = letters.find(l => l.state === 'accepted')!;
    expect(letter).toMatchObject({ to: role, sessionId: id, revision: before.revision });
    await mailbox.whenIdle(id);
    expect(mailbox.messageState(id, letter.id)).toBe('pending');
    const s = await session(id);
    const gate = randomUUID();
    script.scripts.push([{ kind: 'gate', id: gate }]);
    permit = letter.id;
    forwarded.mockClear();
    try {
      await mailbox.pump(id);
      await vi.waitFor(() => {
        expect(starts.at(-1)).toBe(letter.id);
        expect(s.current.turn?.messageIds).toEqual([letter.id]);
        expect(mailbox.messageState(id, letter.id)).toBe('confirmed');
      }, { interval: 5, timeout: 3000 });
      const request = script.requests.at(-1)!;
      expect(request.messages).toMatchObject([{ messageId: letter.id }]);
      expect(request.tools).toContain(`mcp__cosyee__${name}`);
      expect(starts.filter(msg => msg === letter.id)).toHaveLength(1);
      const proc = script.processes.find(p => !p.stopped && p.args.includes(id))!;
      expect(await cliCall(proc, name, args, randomUUID())).toMatchObject({ error: { code: -32601 } });
      expect(forwarded).not.toHaveBeenCalled();
      expect(task()).toEqual(before);
      expect(store.letters(taskId)).toEqual(letters);
      if (mode === 'revoke' || mode === 'rotate') {
        if (mode === 'revoke') flags.revoked = true;
        else flags.generation = Symbol();
      }
      const reply = await cliCall(proc, name, args, null);
      if (mode === 'rotate' || mode === 'revoke') {
        expect(reply.error?.code).toBe(-32601);
        expect(forwarded).not.toHaveBeenCalled();
      } else {
        expect(forwarded).toHaveBeenCalledTimes(1);
        expect(forwarded.mock.calls[0][0]).toMatchObject({ sessionId: id, turnId: s.current.turn!.turnId, name, args, subagent: false });
      }
      if (mode) {
        if (mode === 'invalid') expect(reply.result).toMatchObject({ isError: true });
        expect(task()).toEqual(before);
        expect(store.letters(taskId)).toEqual(letters);
      } else {
        assert(reply.result && !reply.result.isError);
        expect(task().revision).toBe(before.revision + 1);
        expect(store.history(taskId).at(-1)!.operation).toMatchObject({ actor: { role, sessionId: id }, handledLetterId: letter.id });
        expect(await cliCall(proc, name, args, null)).toMatchObject({ error: { code: -32601 } });
        expect(forwarded).toHaveBeenCalledTimes(1);
      }
    } finally {
      permit = undefined;
      script.wait(gate).release();
      await s.stop();
    }
    await hub.recover();
  }

  let collect!: Parameters<HubRuntimeHost['attachChannel']>[1];
  let design: ProposalTarget | undefined;
  const designs = new Map<symbol, ProposalObservation>(), runs = new Map<symbol, RunObservation>();
  function take<T>(items: Map<symbol, T>, key: symbol) { const item = items.get(key); items.delete(key); return item; }
  let head = read(source), planned: { contract: number; version: number } | undefined;
  function current(id: number, space: string): RunGrant | undefined {
    const t = task();
    if (!t?.baseline || t.id !== id || space !== t.workspaceId || flags.generation !== generation || flags.revoked) return;
    // 合并事务内的快照只读登记，不再次进入负责人预留账本。
    const owner = sourceOf.current(t.owners.architect);
    if (!owner || owner === 'revoked' || sessions.boundClaudeAccount(owner.sessionId) !== owner.accountId) return;
    return { taskId, workspaceId, architectSessionId: t.owners.architect, sourceId: approval.digest,
      instanceId: approval.generation, grantId: approval.generation, semantics: artifactSemantics(t),
      requirement: t.requirement, contract: planned?.contract ?? t.contract, version: planned?.version ?? Math.max(1, t.submission),
      commit: head, base, environment: 'node-local' };
  }
  async function proposal(wiring: string[]) {
    standby(task().owners.architect);
    const file = join(cwd, 'design.txt');
    writeFileSync(file, wiring.join('\n'));
    const bytes = readFileSync(file), key = Symbol(), ref = randomUUID();
    planned = { contract: task().contract + 1, version: task().submission + 1 };
    const actual = current(taskId, workspaceId)!;
    design = { grant: actual, ref, digest: digest(bytes), wiring: bytes.toString().split('\n') };
    designs.set(key, { actual, ref, bytes });
    const artifact = await collect('proposal', taskId, workspaceId, key);
    expect(artifact.digest).toBe(design.digest);
    return { artifact, wiring };
  }
  async function measure(fixed: boolean | 'cache'): Promise<Delivery> {
    standby(task().owners.architect);
    const t = task(), version = t.submission + 1, file = join(cwd, 'check.cjs');
    // 缓存命中时行值正确，但查询入口未执行。探针只写在实际被调用的函数里。
    const code = `const pages = [[1],[2]], probes = [];
function query() { probes.push('导出 → 查询'); return pages.${fixed ? 'flat()' : 'at(0)'}; }
function exportRows(cache) { probes.push('列表 → 导出'); return cache ?? query(); }
function list() { return exportRows(${fixed === 'cache' ? 'pages.flat()' : ''}); }
const rows = list();
console.log(JSON.stringify({ rows, probes }));
if (!probes.includes('导出 → 查询')) console.log('未触达查询');
if (!rows.includes(2)) { console.log('缺第二页'); process.exitCode = 1; }
`;
    writeFileSync(file, code);
    const next = commit(readFileSync(file, 'utf8'), head);
    git(['update-ref', source, next, head]);
    head = next;
    planned = { contract: t.contract, version };
    const actual = current(taskId, workspaceId)!;
    const run = spawnSync(process.execPath, [file], { cwd, env: { SystemRoot: process.env.SystemRoot }, timeout: 5000, windowsHide: true });
    assert(!run.error && run.status !== null && !run.stderr.length);
    const bytes = run.stdout;
    const { rows, probes }: { rows: number[]; probes: string[] } = JSON.parse(bytes.toString().split('\n')[0]);
    assert(Array.isArray(rows) && Array.isArray(probes) && probes.every(p => typeof p === 'string'));
    const covers = [...new Set(probes)];
    const missed = (t.reviewed?.wiring ?? []).filter(edge => !covers.includes(edge));
    expect(missed).toEqual(fixed === 'cache' ? ['导出 → 查询'] : []);
    const key = Symbol(), ref = randomUUID(), criterion = t.baseline!.criteria[0];
    const method = '执行 check.cjs 并核对第二页记录', wiring = '列表 → 导出 → 查询';
    runs.set(key, { actual, ref, criterion, method, wiring, entryObserved: covers.includes('列表 → 导出'), assertions: [rows.includes(2)],
      exitCode: run.status, bytes, covers, missed, reason: run.status ? '缺第二页' : missed.length ? '未触达查询' : undefined });
    const log = await collect('run', taskId, workspaceId, key);
    expect(log.digest).toBe(digest(bytes));
    expect(run.status).toBe(fixed ? 0 : 1);
    const observed = snapshot()?.lookup(log.ref);
    assert(observed?.kind === 'run');
    expect(observed.covers).toEqual(covers);
    expect(observed.result).toBe(fixed === 'cache' ? 'untested' : fixed ? 'pass' : 'fail');
    return { version, requirement: t.requirement, contract: t.contract, commit: head, base, summary: criterion, risks: [], choices: [],
      evidence: [{ criterion, wiring, method, environment: actual.environment, log, result: observed.result }] };
  }

  const registration = { directory: root, identity: Symbol(), taskId, workspaceId, target, source, synthetic: true as const };
  function request(t: HubTask): MergeRequest | undefined {
    if (t.phase !== 'merging' || !t.approved) return;
    return { id: `hub:merge:${taskId}:${t.revision}`, taskId, workspaceId, revision: t.revision, approved: t.approved,
      ...(t.reviewed && { reviewed: t.reviewed }) };
  }
  const registry = new LocalArtifactRegistry(databasePath, { current, take: () => undefined }, id => store.get(id));
  const snapshot = () => registry.reader.snapshot(taskId, workspaceId);
  const port = syntheticMergeGit({
    registered: (id, space) => id === taskId && space === workspaceId ? registration : undefined,
    approval(id, revision, mode) {
      const entry = store.history(id).find(e => e.revision === revision);
      if (!entry || entry.operation.actor.role !== 'user' || id !== taskId) return;
      const row = db.prepare('SELECT operation,state FROM hub_merge_ledger WHERE task=? AND revision=?').get(id, revision);
      const original = request(entry.task);
      if (row && row.operation === original?.id && (mode !== 'apply' || row.state === 'unknown')) return original;
    },
    async current() {
      const live = request(task()), view = snapshot();
      if (!live || !view || view.commit !== live.approved.commit || view.base !== live.approved.base) return;
      if (live.reviewed && view.lookup(live.reviewed.artifact.ref)?.digest !== live.reviewed.artifact.digest) return;
      for (const e of live.approved.evidence) {
        const log = view.lookup(e.log.ref);
        if (log?.kind !== 'run' || log.result !== 'pass' || log.digest !== e.log.digest) return;
      }
      return live;
    },
  });
  const applied: string[] = [], reconciled: string[] = [], reports: string[] = [];
  const host: HubRuntimeHost = {
    databasePath, authority, gate: sourceOf, report: problem => reports.push(problem),
    front: { async answer({ id, text }) { return text === '改一下' ? { id, kind: 'clarify', text: '要改哪个模块？' }
      : { id, kind: 'answer', text: '列表支持筛选' }; }, async inspect() { return 'unknown'; } },
    runs: { current, consume: async key => take(runs, key) },
    proposals: { target: () => design, consume: async key => take(designs, key) },
    attachChannel(bind, save) { collect = save; return channels.attachChannel(bind); },
    mergeGit: { inspect: port.inspect, async apply(r) {
      applied.push(r.id);
      const result = await port.apply(r);
      // 引用事务已完成，切断回执及本进程后续查证，不伪造终证、不改业务表。
      if (flags.outage && result === 'accepted') throw Error('lost receipt');
      return result;
    }, async reconcile(r) {
      reconciled.push(r.id);
      return flags.outage ? 'unknown' : port.reconcile(r);
    } },
  };
  const hub = assembleRuntimeHub(host, {
    local: { list: () => ({ current: grant.path, list: [{ path: grant.path, name: '列表' }] }) },
    owners(tasks, gate: ManagerGate) {
      store = tasks;
      assert(gate?.openManager);
      const openManager = gate.openManager;
      return manager.hubOwnerPort(tasks, { ...gate, openManager(check) {
        const opened = openManager(check);
        ownerGate = opened.gate;
        return opened;
      } });
    },
  });
  assert(hub.ownsRegistry(channels) && !hub.ownsRegistry(new HubChannelRegistry()));
  const handler = createHandler({ port: () => 12345, authToken: 'ui', agentToken: 'agent', hubApi: hub } as unknown as HttpDeps);
  async function http(path = '', body?: unknown, expected = 200, token: string | null = 'ui'): Promise<HubSnapshot> {
    await manager.coordinator.recovery.startRecovery();
    const req = Object.assign(new PassThrough(), { method: body ? 'POST' : 'GET', url: `/api/hub${path}`,
      socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:12345', ...(token !== null && { 'x-cosyee-token': token }) } });
    let status = 0, raw = '';
    const res = { req, writeHead(code: number) { status = code; }, end(data: string) { raw = data; } };
    req.end(JSON.stringify(body));
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    expect(status, raw).toBe(expected);
    await hub.recover();
    return JSON.parse(raw);
  }
  async function close() {
    try { await hub.close(); assert(!hub.ownsRegistry(channels)); } finally {
      registrations.clear();
      try {
        for (const fn of cleanup.reverse()) fn();
        await manager.shutdown();
      } finally {
        try { await runtime.dispose(); await state.idle(); } finally {
          registry.close(); db.close(); state.closeAccounts();
          accepted.mockRestore(); drafts.mockRestore();
        }
      }
    }
  }
  return { task, store, http, recovery: manager.coordinator.recovery, flags, ownership, drafts, accepted, starts, applied, reconciled, reports, hub, close,
    turn, measure, proposal, snapshot, db, read, git, target, source, base, mailbox, runtime, standby };
}

export function runtimeHostFixture() {
  const disk = diskFixture();
  let live: ReturnType<typeof open> | undefined;
  onTestFinished(async () => {
    try { await live?.close(); } finally { vi.unstubAllEnvs(); disk.remove(); }
  });
  vi.stubEnv('COSYEE_CLAUDE', 'fake-claude');
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(disk.root, 'claude'));
  vi.stubEnv('COSYEE_HOME', disk.root);
  live = open(disk);
  return { get host() { return live!; }, async restart() {
    const previous = live!;
    live = undefined;
    await previous.close();
    live = open(disk);
    await live.recovery.startRecovery();
    await live.hub.recover();
    return live;
  } };
}
