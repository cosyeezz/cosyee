import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { normalizeDir } from '../paths.js';
import { Manager } from '../claude/manager.js';
import { SessionStore } from '../session/store.js';
import { StateStore } from '../workspaces.js';
import type { IncomingMessage } from '../session/types.js';
import type { Letter, Role } from './contract.js';
import { openManagerOwnerGate, type ManagerGate, type ManagerOwnerSource } from './managerOwner.js';
import { HubStore } from './store.js';

const ids = {
  analyst: '33333333-3333-4333-8333-333333333333',
  architect: '44444444-4444-4444-8444-444444444444',
};
const accountId = 'syntheticlocal';
// 只用作身份比对，不创建、读取或删除目录。
const cwd = normalizeDir(join(tmpdir(), 'cosyee-owner-manager-synthetic'));
const config: SessionConfig = { engine: 'claude', model: 'sonnet', effort: 'high' };
function fixture(restart?: { dir: string; taskId: number } | 'persistent', build = false) {
  const previous = typeof restart === 'object' ? restart : undefined;
  const dir = previous?.dir ?? mkdtempSync(join(tmpdir(), 'cosyee-manager-owner-'));
  const base = join(dir, 'default');
  const target = join(dir, 'target');
  const extra = join(dir, 'extra');
  if (!previous) {
    vi.stubEnv('CLAUDE_CONFIG_DIR', base);
    vi.stubEnv('COSYEE_HOME', dir);
    onTestFinished(() => { vi.unstubAllEnvs(); });
  }
  const file = join(dir, 'hub.sqlite');
  const store = new HubStore(file);
  const created = previous ? store.get(previous.taskId)! : store.create({ id: 'new', fingerprint: 'new', actor: { role: 'user' }, at: 1 }, 'synthetic', '需求');
  const task = build ? store.commit({ id: 'build', fingerprint: 'build', actor: { role: 'user' }, at: 2 }, 1, { type: 'fixture' },
    { task: { ...created, phase: 'build', revision: 2, requirement: 1, baseline: { goal: '修复', criteria: ['验证'],
      scope: ['模块'], rationale: '不改接口', simpleFix: true, singleModule: true, unchangedContract: true } }, notices: [] }) : created;
  const { owners } = task;
  function letter(to: Role): Letter {
    return { id: ids[to], taskId: task.id, revision: task.revision, to, sessionId: owners[to], state: 'unknown', text: `/compact ${to}` };
  }
  const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new sqlite.DatabaseSync(file);
  let opened: ReturnType<typeof openManagerOwnerGate> | undefined;
  const stateFile = join(dir, 'state.json');
  // 预置空旧状态，避免新装探测访问进程的默认账号目录。
  if (restart === 'persistent') writeFileSync(stateFile, '{}', { flag: 'wx' });
  const disk = restart && new StateStore(stateFile, { groupsFile: null,
    defaultDirs: { claude: join(dir, 'claude'), codex: join(dir, 'codex') } });
  const registered = disk?.state.accounts.list ?? [];
  registered.push({ id: 'extra', dir: extra, label: '', createdAt: 1 });
  function transcript(root: string, id: string, fault = false) {
    const projects = join(root, 'projects');
    mkdirSync(root);
    // 真实普通文件占据 projects，列目录必然失败（ENOTDIR），不是缺失根。
    if (fault) writeFileSync(projects, '');
    else {
      mkdirSync(projects);
      mkdirSync(join(projects, 'other'));
      writeFileSync(join(projects, 'other', `${id}.jsonl`), '{}\n');
    }
    let removed = false;
    function remove() {
      if (removed) return;
      if (fault) unlinkSync(projects);
      else {
        unlinkSync(join(projects, 'other', `${id}.jsonl`));
        rmdirSync(join(projects, 'other'));
        rmdirSync(projects);
      }
      rmdirSync(root);
      removed = true;
    }
    onTestFinished(remove);
    return remove;
  }
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try { await disk?.idle(); } finally {
      opened?.close();
      db.close();
      store.close();
      disk?.closeAccounts();
    }
  }
  onTestFinished(async () => {
    await close();
    if (!previous) {
      for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
      rmdirSync(dir);
    }
  });
  const state = (id: string) => db.prepare('SELECT state FROM hub_owner_ledger WHERE session=?').get(id)?.state;
  const bindings = new Map<string, string>();
  const configs = new Map<string, SessionConfig>();
  const drafts = new Set<string>();
  const cwdOf = new Map<string, string>();
  const tree = { taskId: task.id, workspaceId: task.workspaceId, workspace: Symbol(), path: cwd, identity: Symbol() };
  const replacement = { ...tree, identity: Symbol() };
  const generation = Symbol();
  const flags = { revoked: false, tree: true, changed: false, history: true, inflight: false, queued: false, generationId: 'generation-1' };
  const source: ManagerOwnerSource = {
    original(id) {
      if (!Object.values(owners).includes(id)) return;
      return { sessionId: id, taskId: task.id, workspaceId: task.workspaceId, revision: task.revision,
        role: id === owners.analyst ? 'analyst' : 'architect', kind: 'owner', authorizedMain: true, engine: 'claude',
        placement: 'local', generation, tree: tree.identity, cwd, accountId, generationId: 'generation-1', treeId: 'tree-1' };
    },
    current(id) {
      const original = this.original(id);
      if (flags.revoked) return 'revoked';
      if (original) return { ...original, generationId: flags.generationId, isolated: true, config };
    },
    provesAbsent: () => flags.history,
  };
  const gate: ManagerGate = {
    authorize: () => undefined, ready: () => true,
    letter(grant, id) {
      const original = letter(grant.role);
      if (id === original.id && grant.sessionId === original.sessionId) return original.text;
    },
    openManager(check) {
      opened = openManagerOwnerGate(file, store, {
        workspaceAllowed: () => true, registeredTree: () => !flags.tree ? undefined : flags.changed ? replacement : tree,
      }, source, check);
      return opened;
    },
  };
  const accounts = {
    activeId: vi.fn(() => accountId), validateTarget: vi.fn((): { ok: boolean; dir?: string } => ({ ok: true, dir: target })),
    boundAccount: (id: string) => bindings.get(id) ?? null,
    resolve: (id: string) => ({ id: bindings.get(id), dir: null }), setDefaultAccount: vi.fn(),
  };
  const sessionStore = {
    isUnreadable: () => false, hasEngineBinding: () => false,
    configOf: (id: string) => configs.get(id), setConfig: (id: string, value: SessionConfig) => configs.set(id, value),
    resolveExistingBinding: (id: string) => ({ engine: 'claude', accountId: bindings.get(id) }),
    bind: vi.fn((id: string, binding: { engine: string; accountId?: string }) => {
      if (binding.accountId) bindings.set(id, binding.accountId);
    }),
  };
  const inbox = new Map<string, IncomingMessage>();
  const openings = new Map<string, NonNullable<IncomingMessage['opening']>>();
  const managed = new Set<string>();
  const engine = { hasManagedSession: (id: string) => managed.has(id), markManagedSession: vi.fn((id: string) => managed.add(id)) };
  const mailbox = {
    takeOwner: vi.fn(() => true),
    acceptOwner(message: IncomingMessage) { return this.accept(message, 'message'); },
    hasOutstanding: () => flags.queued, hasBlockedDelivery: () => false,
    isIsolated: () => false, opening: (id: string) => openings.get(id),
    messageState: vi.fn((id: string, msg: string) => inbox.has(`${id}:${msg}`) ? 'pending' : 'absent'),
    accept: vi.fn(async (message: IncomingMessage, _purpose: string) => {
      const key = `${message.sessionId}:${message.messageId}`;
      const duplicate = inbox.has(key);
      if (!duplicate) {
        inbox.set(key, message);
        if (message.opening) openings.set(message.sessionId, message.opening);
      }
      return { messageId: message.messageId, duplicate };
    }),
  };
  const coordinator = { occupants: () => [], recovery: { busy: () => false, recoveryStarted: true }, admit: () => ({ action: 'allow' }), syncFlowHolds: vi.fn(), run: vi.fn() };
  const onNewSessionStart = vi.fn();
  const flushPending = vi.fn(async () => {});
  const idle = vi.fn(async () => {});
  const persistent = disk && new SessionStore({ state: disk, enginesFile: join(dir, 'session-engines.json') });
  const locateSync = vi.fn((_id: string): { dir: string; file: string } | null => null);
  const dual = { connectMailbox: vi.fn(), local: { mailbox, store: engine }, record: () => undefined, hasOwner: () => false, hasAnyTurn: () => false };
  const dots = { isRunning: () => false, getInflight: () => flags.inflight };
  const sessions = { locateSync };
  // 冷启动组使用真实构造器和磁盘状态，关闭自动恢复；信箱、转录定位和引擎仍是隔离端口。
  const manager: Manager = persistent ? new Manager({ store: disk, sessionStore: persistent, deferRecover: true,
    dual, dots, sessions } as unknown as ConstructorParameters<typeof Manager>[0]) : Object.create(Manager.prototype);
  if (persistent) {
    accounts.boundAccount = id => persistent.boundClaudeAccount(id);
    accounts.resolve = id => ({ id: persistent.boundClaudeAccount(id) ?? undefined, dir: null });
  }
  Object.assign(manager, {
    accounts, sessionStore: persistent ?? sessionStore, coordinator, onNewSessionStart, flushPending,
    ...(!persistent && { drafts, cwdOf }),
    store: disk ?? { idle, state: { accounts: { list: registered } } },
    replacingRunner: new Map(), sessionWork: new Map(), retrying: new Set(),
    dots, dual, sessions, hasPendingPrompt: () => false,
    profiles: { isBound: () => false, resolve: () => 'synthetic', bind: vi.fn() },
    runners: new Map(), activeAccountSwitches: new Map(), switchLoading: new Set(), activeHandoffs: new Map(),
    quotaCompacts: new Map(), purging: new Set(), revertedDrafts: new Set(), sendOrigins: new Map(), unstarted: new Map(),
    switches: { notePicked: vi.fn() }, changes: { structure: vi.fn() }, compression: { dismiss: vi.fn() },
    alignConfigToAccount: (_id: string, _account: string, options: { base: SessionConfig }) => options.base,
  });
  const createDraft = vi.spyOn(manager, 'createDraft');
  const port = manager.hubOwnerPort(store, gate);
  function reopen() {
    opened!.close();
    opened = undefined;
    return manager.hubOwnerPort(store, gate);
  }
  return { source, tree, file, dir, base, target, extra, transcript, close, persistent, engine, manager, task, port, letter, flags, state, db, idle, reopen, accounts, sessionStore,
    bindings, configs, drafts: manager['drafts'], cwdOf: manager['cwdOf'], mailbox, openings, inbox,
    coordinator, onNewSessionStart, flushPending, createDraft };
}

it('两位负责人分别首次建稿并绑定；系统原文按原号受理，续接重试不重建、不压缩、不记默认偏好', async () => {
  const f = fixture();
  for (const role of ['analyst', 'architect'] as const) {
    const msg = f.letter(role);
    const id = f.task.owners[role];
    expect(await f.port.inspectLetter(id, msg.id)).toBe('unknown');
    expect(await f.port.deliverLetter(msg)).toBe('unknown');
    expect(f.state(id)).toBeUndefined();
    expect(f.engine.hasManagedSession(id)).toBe(false);
    await f.port.ensureOwner(f.task, role);
    expect(f.state(id)).toBe('created');
    expect(f.engine.hasManagedSession(id)).toBe(true);
    expect(await f.port.deliverLetter({ ...msg, text: '不是原信' })).toBe('unknown');
    expect(f.db.prepare(`SELECT d.generation,d.tree,d.account,d.cwd FROM hub_manager_drafts d
      JOIN hub_owner_ledger l ON l.session=d.session AND l.reservation=d.reservation WHERE d.session=?`).get(id))
      .toMatchObject({ generation: 'generation-1', tree: 'tree-1', account: accountId, cwd });
    expect(f.createDraft).toHaveBeenCalledWith(id, cwd, config, accountId);
    expect(f.drafts.has(id)).toBe(true);
    expect(f.cwdOf.get(id)).toBe(cwd);
    expect(f.configs.get(id)).toEqual(config);
    expect(f.sessionStore.bind).toHaveBeenCalledWith(id, { engine: 'claude', accountId });
    expect(f.bindings.get(id)).toBe(accountId);
    if (role === 'analyst') expect(f.bindings.has(f.task.owners.architect)).toBe(false);
    expect(await f.port.deliverLetter(msg)).toBe('accepted');
    expect(f.drafts.has(id)).toBe(false);
    expect(f.flushPending).toHaveBeenCalledWith(id, { allowSpawn: false });
    expect(f.inbox.get(`${id}:${msg.id}`)).toMatchObject({ sessionId: id, messageId: msg.id, source: 'system', text: msg.text,
      opening: { cwd, accountId, engine: 'claude', machine: 'local', isNew: true } });
    await f.port.ensureOwner(f.task, role);
    expect(await f.port.deliverLetter(msg)).toBe('accepted');
    expect(await f.port.inspectLetter(id, msg.id)).toBe('accepted');
    expect(f.mailbox.messageState).toHaveBeenCalledWith(id, msg.id);
  }
  expect(f.mailbox.accept.mock.calls.map(([msg, purpose]) => [msg.sessionId, msg.messageId, purpose])).toEqual(
    (['analyst', 'analyst', 'architect', 'architect'] as const).map(role => [f.task.owners[role], ids[role], 'message']));
  expect(f.inbox.size).toBe(2);
  expect(f.engine.markManagedSession).toHaveBeenCalledTimes(2);
  expect(f.mailbox.takeOwner).toHaveBeenCalledTimes(4);
  expect(f.createDraft).toHaveBeenCalledTimes(2);
  expect(f.coordinator.run).not.toHaveBeenCalled();
  expect(f.accounts.setDefaultAccount).not.toHaveBeenCalled();
  expect(f.onNewSessionStart).not.toHaveBeenCalled();
});

it('受理前异常保留草稿，核实未入箱后仅用原会话原信号重试', async () => {
  const f = fixture();
  const msg = f.letter('analyst');
  await f.port.ensureOwner(f.task, msg.to);
  f.mailbox.accept.mockRejectedValueOnce(new Error('synthetic failure'));
  expect(await f.port.deliverLetter(msg)).toBe('unknown');
  expect(f.drafts.has(msg.sessionId)).toBe(true);
  expect(await f.port.inspectLetter(msg.sessionId, msg.id)).toBe('absent');
  await f.port.ensureOwner(f.task, msg.to);
  expect(await f.port.deliverLetter(msg)).toBe('accepted');
  expect(f.createDraft).toHaveBeenCalledTimes(1);
  expect(f.mailbox.accept.mock.calls.map(([m]) => [m.sessionId, m.messageId])).toEqual([
    [msg.sessionId, msg.id], [msg.sessionId, msg.id],
  ]);
});

it.each(['cwd', 'opening', 'binding', 'active', 'revoked'])('建稿后 %s 错位或撤销，发送和续接都重新核验', async mismatch => {
  const f = fixture();
  const msg = f.letter('architect');
  await f.port.ensureOwner(f.task, msg.to);
  switch (mismatch) {
    case 'cwd': f.cwdOf.set(msg.sessionId, join(cwd, 'other')); break;
    case 'opening': f.openings.set(msg.sessionId, { cwd, engine: 'claude', accountId, machine: 'remote', isNew: false }); break;
    case 'binding': f.bindings.set(msg.sessionId, 'other'); break;
    case 'active': f.accounts.activeId.mockReturnValue('other'); break;
    case 'revoked': f.accounts.validateTarget.mockReturnValue({ ok: false }); break;
  }
  expect(await f.port.deliverLetter(msg)).toBe('unknown');
  await expect(f.port.ensureOwner(f.task, msg.to)).rejects.toThrow();
  expect(f.createDraft).toHaveBeenCalledTimes(1);
  expect(f.mailbox.accept).not.toHaveBeenCalled();
  expect(f.accounts.setDefaultAccount).not.toHaveBeenCalled();
  expect(f.onNewSessionStart).not.toHaveBeenCalled();
});

it('未选中授权账号时不建稿、不绑定，双主信件不能错投', async () => {
  const f = fixture();
  f.accounts.activeId.mockReturnValueOnce('other');
  await expect(f.port.ensureOwner(f.task, 'analyst')).rejects.toThrow();
  expect(f.createDraft).not.toHaveBeenCalled();
  expect(f.sessionStore.bind).not.toHaveBeenCalled();
  await f.port.ensureOwner(f.task, 'architect');
  expect(await f.port.deliverLetter({ ...f.letter('analyst'), sessionId: f.task.owners.architect })).toBe('unknown');
  expect(f.mailbox.accept).not.toHaveBeenCalled();
});

it('等待建稿写入期间只有占号；保存失败重开后即使清空内存也不能二次创建', async () => {
  const f = fixture();
  const msg = f.letter('analyst');
  let fail!: () => void;
  f.idle.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = () => reject(new Error('写入失败')); }));
  const saving = f.port.ensureOwner(f.task, msg.to);
  expect(f.state(msg.sessionId)).toBe('reserved');
  expect(await f.port.inspectLetter(msg.sessionId, msg.id)).toBe('unknown');
  fail();
  await expect(saving).rejects.toThrow();
  f.drafts.clear(); f.bindings.clear(); f.cwdOf.clear(); f.configs.clear();
  const next = f.reopen();
  await expect(next.ensureOwner(f.task, msg.to)).rejects.toThrow();
  expect(await next.deliverLetter(msg)).toBe('unknown');
  expect(f.state(msg.sessionId)).toBe('reserved');
  expect(f.createDraft).toHaveBeenCalledTimes(1);
  expect(f.mailbox.accept).not.toHaveBeenCalled();
});

it.each(['revoked', 'tree', 'generationId'] as const)('确认后 %s 失效，恢复原值也不能再投递', async reason => {
  const f = fixture();
  const msg = f.letter('architect');
  await f.port.ensureOwner(f.task, msg.to);
  const next = f.reopen();
  expect(await next.inspectLetter(msg.sessionId, msg.id)).toBe('absent');
  if (reason === 'tree') f.flags.changed = true;
  else if (reason === 'generationId') f.flags.generationId = 'generation-2';
  else f.flags.revoked = true;
  expect(await next.deliverLetter(msg)).toBe('unknown');
  expect(f.state(msg.sessionId)).toBe('revoked');
  Object.assign(f.flags, { revoked: false, changed: false, generationId: 'generation-1' });
  expect(await next.inspectLetter(msg.sessionId, msg.id)).toBe('unknown');
  await expect(next.ensureOwner(f.task, msg.to)).rejects.toThrow();
  expect(await next.deliverLetter(msg)).toBe('unknown');
  expect(f.mailbox.accept).not.toHaveBeenCalled();
});

it.each(['unknown', 'changed'] as const)('等待建稿落盘时树状态变为 %s，不能确认或重建', async reason => {
  const f = fixture();
  f.idle.mockImplementationOnce(async () => {
    if (reason === 'unknown') f.flags.tree = false;
    else f.flags.changed = true;
  });
  await expect(f.port.ensureOwner(f.task, 'analyst')).rejects.toThrow();
  expect(f.state(f.task.owners.analyst)).toBe(reason === 'unknown' ? 'reserved' : 'revoked');
  Object.assign(f.flags, { tree: true, changed: false });
  await expect(f.port.ensureOwner(f.task, 'analyst')).rejects.toThrow();
  expect(f.createDraft).toHaveBeenCalledTimes(1);
});

it('树暂不可查不封号，恢复后可重投；暂不可查时明确撤权仍封号', async () => {
  const f = fixture();
  const msg = f.letter('analyst');
  await f.port.ensureOwner(f.task, msg.to);
  f.flags.tree = false;
  expect(await f.port.deliverLetter(msg)).toBe('unknown');
  expect(f.state(msg.sessionId)).toBe('created');
  f.flags.tree = true;
  expect(await f.port.deliverLetter(msg)).toBe('accepted');
  f.flags.tree = false;
  f.flags.revoked = true;
  expect(await f.port.inspectLetter(msg.sessionId, msg.id)).toBe('unknown');
  expect(f.state(msg.sessionId)).toBe('revoked');
});

it.each(['base', 'target', 'extra', 'unreadable'] as const)('首次占号前核查全部转录根：%s', async reason => {
  const f = fixture();
  const id = f.task.owners.analyst;
  const remove = f.transcript(reason === 'unreadable' ? f.extra : f[reason], id, reason === 'unreadable');
  await expect(f.port.ensureOwner(f.task, 'analyst')).rejects.toThrow();
  expect(f.state(id)).toBeUndefined();
  expect(f.createDraft).not.toHaveBeenCalled();
  remove();
  await f.port.ensureOwner(f.task, 'analyst');
  expect(f.state(id)).toBe('created');
});

it('占号后才出现额外账号同号转录，建稿前复核仍拒绝', async () => {
  const f = fixture();
  const id = f.task.owners.analyst;
  f.accounts.validateTarget.mockImplementation(() => {
    if (f.state(id) === 'reserved') f.transcript(f.extra, id);
    return { ok: true, dir: f.target };
  });
  await expect(f.port.ensureOwner(f.task, 'analyst')).rejects.toThrow();
  expect(f.state(id)).toBe('reserved');
  expect(f.createDraft).not.toHaveBeenCalled();
  expect(f.sessionStore.bind).not.toHaveBeenCalled();
});

it('确认后重启，额外账号转录根不可读时不恢复也不撤销，修复后原号续投', async () => {
  const first = fixture('persistent');
  const msg = first.letter('analyst'), id = msg.sessionId;
  await first.port.ensureOwner(first.task, msg.to);
  await first.close();
  const next = fixture({ dir: first.dir, taskId: first.task.id });
  const remove = next.transcript(next.extra, id, true);
  await expect(next.port.ensureOwner(next.task, msg.to)).rejects.toThrow();
  expect(await next.port.deliverLetter(msg)).toBe('unknown');
  expect(next.drafts.size + next.cwdOf.size).toBe(0);
  expect(next.state(id)).toBe('created');
  expect(next.mailbox.accept).not.toHaveBeenCalled();
  remove();
  expect(await next.port.deliverLetter(msg)).toBe('accepted');
  expect(next.createDraft).not.toHaveBeenCalled();
});

it.each(['ok', 'account', 'engine', 'disk', 'missing', 'reservation', 'reserved'] as const)(
  '确认后未投首信即关闭，独立 Manager 从两份持久记录冷启动：%s', async reason => {
    const first = fixture('persistent');
    const msg = first.letter('analyst'), id = msg.sessionId;
    await first.port.ensureOwner(first.task, msg.to);
    expect(first.state(id)).toBe('created');
    expect(first.mailbox.accept).not.toHaveBeenCalled();
    if (reason === 'account') first.persistent!.bind(id, { engine: 'claude', accountId: 'other' });
    if (reason === 'engine') first.persistent!.bind(id, { engine: 'codex', accountId: 'other' });
    if (reason === 'missing') first.db.prepare('DELETE FROM hub_manager_drafts WHERE session=?').run(id);
    if (reason === 'reservation') first.db.prepare("UPDATE hub_manager_drafts SET reservation='other' WHERE session=?").run(id);
    if (reason === 'reserved') first.db.prepare("UPDATE hub_owner_ledger SET state='reserved' WHERE session=?").run(id);
    await first.close();
    const next = fixture({ dir: first.dir, taskId: first.task.id });
    expect(next.manager).not.toBe(first.manager);
    expect(next.persistent).not.toBe(first.persistent);
    expect(next.drafts.size + next.cwdOf.size).toBe(0);
    const bind = vi.spyOn(next.persistent!, 'bind');
    if (reason === 'disk') next.transcript(next.extra, id);
    if (reason === 'ok') {
      await next.port.ensureOwner(next.task, msg.to);
      expect(next.drafts.has(id)).toBe(true);
      expect(next.cwdOf.get(id)).toBe(cwd);
      expect(await next.port.deliverLetter(msg)).toBe('accepted');
      expect(next.openings.get(id)).toMatchObject({ isNew: true, cwd, engine: 'claude', accountId });
      expect(next.state(id)).toBe('created');
    } else {
      expect(await next.port.deliverLetter(msg)).toBe('unknown');
      await expect(next.port.ensureOwner(next.task, msg.to)).rejects.toThrow();
      if (['account', 'engine', 'disk'].includes(reason)) expect(next.state(id)).toBe('revoked');
      expect(next.drafts.size + next.cwdOf.size).toBe(0);
      expect(next.mailbox.accept).not.toHaveBeenCalled();
    }
    expect(next.createDraft).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
  });

it('无历史证明、排队、在途均不能据空信箱判定未受理；账号漂移也不查信箱', async () => {
  const f = fixture();
  const msg = f.letter('analyst');
  await f.port.ensureOwner(f.task, msg.to);
  for (const flags of [{ history: false }, { queued: true }, { inflight: true }]) {
    Object.assign(f.flags, { history: true, queued: false, inflight: false }, flags);
    expect(await f.port.inspectLetter(msg.sessionId, msg.id)).toBe('unknown');
  }
  f.flags.inflight = false;
  expect(await f.port.inspectLetter(msg.sessionId, msg.id)).toBe('absent');
  f.bindings.set(msg.sessionId, 'other');
  f.mailbox.messageState.mockClear();
  expect(await f.port.inspectLetter(msg.sessionId, msg.id)).toBe('unknown');
  expect(f.mailbox.messageState).not.toHaveBeenCalled();
});

it('旧进程退出后，真实 Manager 和原负责人账本接管已确认的只读委派；新租约可读结果、按原后端号恢复', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { pathToFileURL } = await import('node:url');
  const { assembleRuntimeHub } = await import('./assembly.js');
  const { HubChannelRegistry } = await import('./channelRegistry.js');
  const { createRuntimeLease } = await import('./runtimeLease.js');
  const { DelegateJobs } = await import('../delegate/jobs.js');
  const first = fixture('persistent', true);
  const task = first.task, owner = task.owners.architect, conversationId = 'dlg_' + 'a'.repeat(24), result = 'res_' + 'a'.repeat(32);
  await first.port.ensureOwner(task, 'architect');
  await first.close();
  // 让独立 Node 进程通过真实账本登记；不改数据库中的 PID，也不模拟进程死亡。
  const req = createRequire(import.meta.url);
  await promisify(execFile)(process.execPath, ['--import', pathToFileURL(req.resolve('tsx')).href, '--input-type=module', '-e', `
    import { HubAssignments } from ${JSON.stringify(new URL('./assignments.ts', import.meta.url).href)};
    import { HubStore } from ${JSON.stringify(new URL('./store.ts', import.meta.url).href)};
    const { file, ownerId, conversationId, result, taskId } = JSON.parse(process.argv[1]);
    const store = new HubStore(file), jobs = { list: () => [] };
    const ledger = new HubAssignments(file, store, { lookup: () => ({ sessionId: ownerId, jobs }), permits: () => true });
    const grant = { taskId, revision: 2, requirement: 1, contract: 0, scope: ['r'], ownerId, conversationId,
      instanceId: 'retired', readOnly: true, requestId: 'original' };
    ledger.bind(grant);
    ledger.claimLaunch(conversationId);
    ledger.recordStart(conversationId, 'confirmed');
    ledger.recordResult(conversationId, result);
    const pending = 'dlg_' + 'b'.repeat(24);
    ledger.bind({ ...grant, conversationId: pending, requestId: 'unconfirmed' });
    ledger.claimLaunch(pending);
    ledger.close(); store.close();
  `, JSON.stringify({ file: first.file, ownerId: owner, conversationId, result, taskId: task.id })],
  { timeout: 10000, env: { ...process.env, TSX_DISABLE_CACHE: '1' } });
  const next = fixture({ dir: first.dir, taskId: task.id });
  const registry = new HubChannelRegistry();
  const workspace = { id: task.workspaceId, path: normalizeDir(join(next.dir, 'root')), identity: next.tree.workspace };
  const run = vi.fn(async (o: import('../delegate/backend.js').BackendRunOptions) => ({
    stopReason: 'end_turn', response: 'ok', sessionId: o.sessionId!, accountId: o.accountId!, toolCalls: 0,
  }));
  const backend: import('../delegate/backend.js').DelegateBackend = {
    id: 'claude', label: 'test', available: () => true, models: vi.fn(), run, accountAvailability: () => ({ ok: true }),
  };
  const ctx: import('../delegate/jobTypes.js').DelegateCtx = { cwd, backend, agents: { cwd, configDir: cwd, disabled: [] },
    routeDeps: { backendFor: () => backend, accountsForGroup: () => [accountId] } };
  const resolveResumeCtx = vi.fn(async () => ctx), readResult = vi.fn(async () => '冷启动正文');
  const pending = 'dlg_' + 'b'.repeat(24);
  const jobs = new DelegateJobs({ sessionId: owner, results: { readResult }, resolveResumeCtx,
    git: async () => { throw new Error('no git'); },
    ids: { saveId: async () => {}, readId: async id => id === pending ? null : ({ cwd, sessionId: 'confirmed', backend: 'claude', accountId,
      agent: 'Explore', createdAt: 1 }) },
    persist: { load: () => ({ controlled: true, jobs: [{ conversationId, taskId: `task_${'a'.repeat(32)}`, cwd, toolUseId: 'started', agent: 'Explore',
      description: '恢复', background: true, startedAt: 1, state: 'running' }, { conversationId: pending, taskId: `task_${'b'.repeat(32)}`, cwd, toolUseId: 'unconfirmed',
      agent: 'Explore', prompt: '不可重发', description: '不确定', background: true, startedAt: 2, state: 'running' }],
      pendingNotifications: [] }), save: async () => {} },
  });
  next.manager['delegateJobs'].set(owner, jobs);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(jobs.list().map(j => j.state)).toEqual(['paused', 'paused']);
  expect(resolveResumeCtx).not.toHaveBeenCalled();
  const binding = { taskId: task.id, ownerId: owner, revision: 2, tree: next.tree.identity };
  const proof = { ...binding, runner: 'owner' as const, sessionId: owner };
  const scope = Symbol(), resource = { handle: Symbol(), effect: 'read' as const }, resources = new Set([resource]);
  const entry = assembleRuntimeHub({ databasePath: next.file, attachChannel: bind => registry.attachChannel(bind), report: vi.fn(),
    gate: next.source, runs: { current: () => undefined, consume: async () => undefined },
    proposals: { target: () => undefined, consume: async () => undefined }, front: { answer: async () => 'unknown', inspect: async () => 'unknown' },
    authority: { grants: () => [workspace], registered: () => next.tree, isolatedFrom: () => true,
      inspect: path => path === cwd ? next.tree : path === workspace.path ? workspace : undefined },
    assignments: { permits: () => true, inspect: () => 'unknown', submit: async () => {},
      invocation: () => ({ enforced: true, key: Symbol(), resources: new Map([['r', resource]]) }),
      execution: { original: () => ({ ...proof, scope, request: { kind: 'resume', childId: conversationId } }),
        current: () => ({ ...proof, allowed: true, readOnly: false }),
        grant: () => ({ ...binding, kind: 'isolated', workspaceId: task.workspaceId, resources }),
        child: () => ({ ...binding, scope, childId: conversationId, readOnly: true, resources }),
        resource: () => resource, perform: vi.fn() } },
  }, { assignmentJobs: id => next.manager.assignmentJobs(id), owners: (store, gate) => next.manager.hubOwnerPort(store, gate),
    local: { list: () => ({ current: workspace.path, list: [{ name: '测试', path: workspace.path }] }) } });
  const ref = { sessionId: owner, accountId, turnId: 'turn', toolUseId: 'use', name: 'AgentResult' };
  function attempt() {
    const original = { ...next.source.original(owner)!, generation: Symbol(), authorizedMain: true as const };
    const state: NonNullable<ReturnType<import('./runtimeLease.js').RuntimeLeaseDeps['current']>> = {
      runner: {}, session: {}, driverGeneration: 1, owner: { ...original, turnId: ref.turnId } };
    const callGeneration = Symbol();
    const lease = createRuntimeLease({ ...state, registry, signal: new AbortController().signal, original, current: () => state,
      registration: () => ({ ...original, ...ref, callGeneration, operationId: 'read', letterId: null }) });
    expect(lease.commit(state.driver = {})).toBe(true);
    return lease;
  }
  try {
    const lease = attempt();
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(run.mock.calls[0][0]).toMatchObject({ sessionId: 'confirmed', readOnly: true });
    expect(resolveResumeCtx).toHaveBeenCalledOnce();
    expect(jobs.list().find(j => j.conversationId === pending)?.state).toBe('paused');
    expect(entry.assignmentPage(owner)?.[1]).toMatchObject({ start: 'launching', assignment: { instanceId: 'retired' } });
    expect(jobs.assignment!.check({ step: 'resume', cwd, conversationId, session: 'confirmed', readOnly: false })).toBe(false);
    const read = (l: typeof lease) => l.tools.authorize(ref)!.execute({ result_id: result }, new AbortController().signal, { jobs, ctx });
    const page = (await read(lease)).content[0];
    expect(page.type === 'text' && JSON.parse(page.text)).toMatchObject({ result_id: result, body: '冷启动正文', eof: true, offset: null });
    expect(entry.assignmentPage(owner)?.[0].assignment).toMatchObject({ instanceId: lease.instanceId, readOnly: true });
    lease.close();
    const replacement = attempt();
    expect(await read(replacement)).toMatchObject({ isError: true });
    expect(readResult).toHaveBeenCalledOnce();
    replacement.close();
  } finally { jobs.forget(); await entry.close(); }
}, 20000);
