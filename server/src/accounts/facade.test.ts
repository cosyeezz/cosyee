import { withNetworkBindingRollback } from './loginFlow.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_KINDS,
  ACCOUNT_KIND_ENGINE,
  MAIN_ENGINE_IDS,
  supportsVm,
  ACCOUNT_KIND_FAMILY,
  type AccountFamily,
  type AccountKind,
  type AccountPlace,
  type AccountRef,
  type AccountUsage,
  type LoginFlowEvent,
  type Route,
} from '@cosyee/shared';
import { EngineFault, fault, type VmHost, type VmStatus } from '../engine/contract.js';
import { sanitize } from '../workspaces.js';
import { createVmLifecycle, type VmLease, type VmLifecycle } from '../vm/lifecycle.js';
import { createDefaultAdapters, type DefaultAdaptersDeps } from './adapters/index.js';
import {
  createAccountFacade,
  getLoginInProgressInfo,
  LoginInProgressFault,
  type AccountFacade,
  type AccountFacadeBaseDeps,
  type RawNetworkBinding,
} from './facade.js';
import { AccountDatabase, type AccountChange } from './database.js';
import { Accounts } from './index.js';
import { guestEngines } from './guestEngines.js';
import { createGuestDriver } from './guestTestDriver.js';
import { DshAccounts } from './dsh.js';
import { createAccountPurge } from './account-purge.js';
import { createManagementSources, createManagerAdapterDeps } from './adapters/managers.js';
import { DEFAULT_CODEBUDDY_MODEL_MAP } from '../codebuddy/anthropic.js';
import { StateStore } from '../workspaces.js';
import { setActiveConfigDir } from '../paths.js';
import { createServer } from 'node:http';
import { createManageRoutes, loginPush } from './manageRoutes.js';
import { API_FILE } from './api-config.js';
import { replaceAuthFiles } from './fs.js';
import { sanitizeLoginMessage } from './loginFlow.js';
import { cleanupStagingDirs, commitStagedAccount, hasStagingMarker, LOGIN_STAGING_MARKER } from './loginStaging.js';
import { createRouteResolver } from './route.js';
import type {
  AdapterLoginContext,
  AdapterLoginHandle,
  AdapterLoginOutcome,
} from './types.js';

const SYNTH_EMAIL = 'synth-user@example.invalid';
const SYNTH_CODE = 'SYNTH_AUTH_CODE_98765';
const vmMethods = [ ['claude', 'oauth'], ['agy', 'oauth'], ['kiro', 'builderId'], ['pi', 'oauth'],
  ['codebuddy', 'browser'], ['codex', 'deviceAuth'], ['dsh', 'apiKey'] ] as const;
const SYNTH_API_KEY = 'sk-synth-secret-key-12345';
const SYNTH_URL = 'https://auth.example.invalid/oauth?state=xyz&code=SYNTH_AUTH_CODE_98765';

function sha(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}


function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-facade-'));
}

function createMemoryDb(): AccountDatabase {
  return new AccountDatabase({ file: ':memory:' });
}

function createFileDb(file: string): AccountDatabase {
  const sanitized = sanitize({});
  return new AccountDatabase({
    file,
    legacy: { raw: {}, sanitized, groupsFile: path.join(path.dirname(file), 'cosyee-api-groups.json') },
  });
}

interface FakeVmController {
  host: VmHost;
  setStatus(next: VmStatus): void;
  setNeedInstall(need: boolean): void;
  setInstallFail(fail: boolean): void;
  setNeedRestartAfterInstall(restart: boolean): void;
  ensureCalls: number;
  stopCalls: number;
}

function createFakeVmHost(initialState: VmStatus['state'] = 'stopped'): FakeVmController {
  let status: VmStatus = { kind: 'wsl2', state: initialState };
  let needInstall = initialState === 'missing';
  let installFail = false;
  let needRestartAfterInstall = false;
  const listeners = new Set<(s: VmStatus) => void>();
  const ctrl: FakeVmController = {
    ensureCalls: 0,
    stopCalls: 0,
    setStatus(next) {
      status = { ...next };
      for (const cb of listeners) cb(status);
    },
    setNeedInstall(v) {
      needInstall = v;
      if (v) ctrl.setStatus({ kind: 'wsl2', state: 'missing', needs: 'wsl' });
    },
    setInstallFail(v) {
      installFail = v;
    },
    setNeedRestartAfterInstall(v) {
      needRestartAfterInstall = v;
    },
    host: {
      async status() {
        return { ...status };
      },
      async ensure(o) {
        ctrl.ensureCalls += 1;
        if (needInstall) {
          if (!o?.install) {
            throw fault('ENGINE_UNAVAILABLE', '需要先安装 WSL', { detail: { installRequired: true } });
          }
          ctrl.setStatus({ kind: 'wsl2', state: 'installing' });
          if (installFail) {
            ctrl.setStatus({ kind: 'wsl2', state: 'missing', needs: 'wsl' });
            throw new Error('模拟安装失败');
          }
          needInstall = false;
          if (needRestartAfterInstall) {
            ctrl.setStatus({ kind: 'wsl2', state: 'missing', needs: 'restart' });
            return;
          }
        }
        ctrl.setStatus({ kind: 'wsl2', state: 'running' });
      },
      async stop() {
        ctrl.stopCalls += 1;
        ctrl.setStatus({ kind: 'wsl2', state: 'stopped' });
      },
      onState(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      async exec() {
        throw new Error('unused in synthetic test');
      },
      spawn() {
        throw new Error('unused in synthetic test');
      },
      paths: {
        toGuest: p => p,
        toHost: p => p,
      },
      async drain() {},
    },
  };
  return ctrl;
}

interface DeferredLogin {
  ctx: AdapterLoginContext;
  resolve(outcome: Omit<AdapterLoginOutcome, 'canCompareIdentity' | 'sameIdentity'>): void;
  reject(err: unknown): void;
  submittedCodes: string[];
  cancelled: boolean;
  cleanedUp: boolean;
}

function createDeferredDriver(db: AccountDatabase, opts?: { hangCancel?: boolean; hangCleanup?: boolean }) {
  const logins: DeferredLogin[] = [];
  const beginLogin = async (ctx: AdapterLoginContext): Promise<AdapterLoginHandle> => {
    let res!: (v: AdapterLoginOutcome) => void;
    let rej!: (e: unknown) => void;
    const done = new Promise<AdapterLoginOutcome>((resolve, reject) => {
      res = resolve;
      rej = reject;
    });
    const entry: DeferredLogin = {
      ctx,
      resolve: outcome => res(Object.assign(outcome, {
        canCompareIdentity: ctx.kind !== 'api',
        sameIdentity: (id: string) => !!outcome.identityHash && db.get({ family: ACCOUNT_KIND_FAMILY[ctx.kind], id })?.identityHash === outcome.identityHash,
      })),
      reject: rej,
      submittedCodes: [],
      cancelled: false,
      cleanedUp: false,
    };
    logins.push(entry);
    ctx.onWaiting({
      url: SYNTH_URL,
      userCode: 'USER-1234',
      authCode: ctx.kind === 'agy' ? 'required' : ctx.kind === 'claude' ? 'optional' : 'none',
    });
    return {
      done,
      submitCode(code: string) {
        entry.submittedCodes.push(code);
      },
      cancel(reason?: string) {
        entry.cancelled = true;
        if (opts?.hangCancel) {
          return new Promise<void>(() => {});
        }
        rej(new Error(reason ?? 'cancelled'));
      },
      cleanup() {
        entry.cleanedUp = true;
        if (opts?.hangCleanup) {
          return new Promise<void>(() => {});
        }
      },
    };
  };
  return { logins, beginLogin };
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 3000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error('waitFor timed out');
}

function makeCommitAccount(
  db: AccountDatabase,
  kind: AccountKind,
  opts?: {
    overrideReturnId?: string;
    onBeforeWrite?: (ctx: { id: string; dir: string }) => void;
    onAfterWrite?: (ctx: { id: string; dir: string }) => void;
  },
) {
  const family = ACCOUNT_KIND_FAMILY[kind];
  return (params: {
    id: string;
    dir: string;
    place: AccountPlace;
    vmId?: string;
    label: string;
    identityHash: string | null;
    replaces: Array<{ key: { family: typeof family; id: string }; hideIdentity?: string }>;
  }) => {
    opts?.onBeforeWrite?.({ id: params.id, dir: params.dir });
    const now = Date.now();
    const api = kind === 'api'
      ? { kind: 'api' as const, authType: 'apiKey' as const }
      : kind === 'kiro'
        ? { kind: 'kiro' as const, kiroMethod: 'builderId' as const }
        : undefined;
    const changes: AccountChange[] = [
      {
        op: 'add',
        family,
        place: params.place, vmId: params.vmId,
        ...(api ? { api } : {}),
        account: {
          id: params.id,
          dir: params.dir,
          label: params.label,
          createdAt: now,
          ...(params.identityHash ? { identityHash: params.identityHash } : {}),
          ...(family === 'pi' ? { provider: 'openai', authType: 'oauth' as const } : {}),
        },
      },
    ];
    for (let i = 0; i < params.replaces.length; i += 1) {
      const entry = params.replaces[i]!;
      changes.push({
        op: 'replaceMoved',
        from: entry.key,
        to: { family, id: params.id },
        at: now,
        ...(entry.hideIdentity ? { hideIdentity: entry.hideIdentity } : {}),
        ...(i > 0 ? { preserveTargetAttributes: true } : {}),
      });
    }
    db.write(changes);
    opts?.onAfterWrite?.({ id: params.id, dir: params.dir });
    return opts?.overrideReturnId;
  };
}

function makeDefaultUsage(): AccountUsage {
  return { running: 0, boundSessions: 0, isDefault: false, delegateDefault: [] };
}

function createTrackedVmLifecycle(
  vm: VmHost,
  initialStatus?: VmStatus,
): VmLifecycle & { activeLeases(): number } {
  const inner = createVmLifecycle({ vm, ...(initialStatus ? { initialStatus } : {}) });
  const live = new Set<VmLease>();
  return {
    async acquire(use, opts) {
      const lease = await inner.acquire(use, opts);
      let released = false;
      const wrapped: VmLease = {
        release() {
          if (released) return;
          released = true;
          live.delete(wrapped);
          lease.release();
        },
      };
      live.add(wrapped);
      return wrapped;
    },
    status: () => inner.status(),
    onStatus: cb => inner.onStatus(cb),
    policy: () => inner.policy(),
    refreshPolicy: () => inner.refreshPolicy(),
    setPolicy: p => inner.setPolicy(p),
    start: () => inner.start(),
    stop: () => inner.stop(),
    beginShutdown: () => inner.beginShutdown(),
    shutdown: () => inner.shutdown(),
    activeUses: () => inner.activeUses(),
    activeLeases: () => live.size,
  };
}

function mergeDefined<T extends object>(base: T, patch?: Partial<T>): T {
  if (!patch) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

function createDefaultRouteResolver(db: AccountDatabase, bindingsMap?: Map<string, Route>) {
  return createRouteResolver({
    placeOf: ref => {
      const fam = (ref.type === 'kirocli' ? 'claude' : ref.type) as AccountFamily;
      return db.placeOf({ family: fam, id: ref.accountId });
    },
    bindings: bindingsMap
      ? {
          namespaceOf: ref => {
            const r = bindingsMap.get(`${ref.type}:${ref.accountId}`);
            if (!r || r.place !== 'vm' || r.via === 'unset') return null;
            return r.via === 'direct' ? 'direct' : `ns:${r.nodeId}`;
          },
          onChange: () => () => {},
        }
      : undefined,
    nodeIdOfNamespace: nsId => (nsId.startsWith('ns:') ? nsId.slice(3) : null),
  });
}

function rawBindingReader(bindingsMap: Map<string, Route>): (ref: AccountRef) => RawNetworkBinding {
  return ref => {
    const r = bindingsMap.get(`${ref.type}:${ref.accountId}`);
    if (!r || r.place !== 'vm' || r.via === 'unset') return { status: 'none' };
    return { status: 'bound', route: r };
  };
}

import { LoginTargets } from './loginTargets.js';

function createBaseFacadeDeps(
  db: AccountDatabase,
  overrides: Partial<AccountFacadeBaseDeps> = {},
): AccountFacadeBaseDeps {
  const vmCtrl = createFakeVmHost('stopped');
  const defaultVm = createTrackedVmLifecycle(vmCtrl.host);
  return {
    db,
    loginTargets: overrides.loginTargets ?? new LoginTargets(() => {}),
    management: {
      dedupe: async () => ({ removed: 0, skipped: 0 }),
      modelMapOptions: async () => ({ source: { label: 'test', autoUpdates: false }, models: [] }),
      previewApiModels: async () => ({ url: '', models: [] }),
      localImports: () => [],
    },
    updateLimit: () => {},
    routeResolver: overrides.routeResolver ?? createDefaultRouteResolver(db),
    vmLifecycle: overrides.vmLifecycle ?? defaultVm,
    checkUsage: overrides.checkUsage ?? makeDefaultUsage,
    onDelegateDefaultChanged: overrides.onDelegateDefaultChanged ?? (() => {}),
    purgeAccount: overrides.purgeAccount ?? (async () => {}),
    checkRoute: overrides.checkRoute ?? (route => {
      if (route.place === 'vm' && route.via === 'unset') {
        return { ok: false, code: 'unset', reason: '尚未选择虚拟机网络出口' };
      }
      return { ok: true };
    }),
    readNetworkBinding: overrides.readNetworkBinding ?? (() => ({ status: 'none' })),
    setNetworkBinding: overrides.setNetworkBinding ?? (() => {}),
    clearNetworkBinding: overrides.clearNetworkBinding ?? (() => {}),
    ...overrides,
  };
}

function createFullAdapterDeps(
  root: string,
  db: AccountDatabase,
  overrides: {
    [K in keyof DefaultAdaptersDeps]?: Partial<DefaultAdaptersDeps[K]>;
  } = {},
): DefaultAdaptersDeps {
  const baseFor = (kind: AccountKind) => {
    const family = ACCOUNT_KIND_FAMILY[kind];
    return {
      rootDir: (place: AccountPlace) => path.join(root, kind, place),
      isDirProtected: () => false,
      reloginProblem: () => null,
      inspectDir: async () => ({ loggedIn: false, identityHash: null }),
      beginLogin: async () => {
        throw new Error(`unexpected beginLogin for ${kind}`);
      },
      remove: (accountId: string) => {
        db.write([{ op: 'remove', key: { family, id: accountId }, at: Date.now() }]);
      },
      setActive: (accountId: string | null) => {
        db.write([{ op: 'active', family, id: accountId }]);
      },
      setLabel: (accountId: string, label: string) => {
        db.write([{ op: 'patch', key: { family, id: accountId }, patch: { label } }]);
      },
      test: async () => ({ ok: true, model: 'test-model', ms: 10 }),
      models: async () => [],
      setResetProbe: () => {},
    };
  };

  return {
    claude: mergeDefined(
      {
        ...baseFor('claude'),
        defaultAccountDir: () => path.join(root, 'claude', 'default-home'),
        resetProbe: () => ({ ok: true }),
      },
      overrides.claude,
    ),
    api: mergeDefined(
      {
        ...baseFor('api'),
        setApiTag: () => {},
        updateModelMap: () => ({ ok: true }),
      },
      overrides.api,
    ),
    kiro: mergeDefined(
      {
        ...baseFor('kiro'),
        updateModelMap: async () => {},
        serviceStatus: () => ({ running: false }),
        serviceStart: () => ({ running: true }),
        serviceStop: () => ({ running: false }),
      },
      overrides.kiro,
    ),
    agy: mergeDefined(
      {
        ...baseFor('agy'),
        resetProbe: () => ({ ok: true }),
      },
      overrides.agy,
    ),
    codex: mergeDefined(
      {
        ...baseFor('codex'),
        defaultAccountDir: () => path.join(root, 'codex', 'default-home'),
        resetProbe: () => ({ ok: true }),
      },
      overrides.codex,
    ),
    pi: mergeDefined(
      {
        ...baseFor('pi'),
        modelsView: async () => ({ range: 'auto', models: [] }),
        manageModels: () => ({ ok: true }),
      },
      overrides.pi,
    ),
    codebuddy: mergeDefined(
      {
        ...baseFor('codebuddy'),
        createMain: () => ({ ok: true }),
      },
      overrides.codebuddy,
    ),
    dsh: mergeDefined(
      {
        ...baseFor('dsh'),
      },
      overrides.dsh,
    ),
  };
}

const tempRoots: string[] = [];
const openDbs: AccountDatabase[] = [];
const activeFacades: AccountFacade[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (activeFacades.length) {
    await activeFacades.pop()!.dispose();
  }
  while (openDbs.length) {
    openDbs.pop()!.close();
  }
  while (tempRoots.length) {
    const dir = tempRoots.pop()!;
    if (dir.startsWith(os.tmpdir()) && path.basename(dir).startsWith('cosyee-')) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

it('七类引擎均声明登录环境，能否启动只由登记表决定', () => {
  const root = createTempDir(), db = createMemoryDb();
  tempRoots.push(root); openDbs.push(db);
  const adapters = createDefaultAdapters(createFullAdapterDeps(root, db));
  const types = new Set<string>();
  for (const kind of ACCOUNT_KINDS) {
    const adapter = adapters[kind];
    const type = ACCOUNT_KIND_ENGINE[kind];
    expect(adapter.capabilities().places.includes('vm')).toBe(supportsVm(type));
    if (kind === 'api') { expect(adapter.vmLogin('apiKey')).toBeNull(); continue; }
    types.add(type);
    for (const method of adapter.capabilities().loginMethods) {
      if (!method.places.includes('vm')) continue;
      const spec = adapter.vmLogin(method.id)!;
      expect(spec.command).toBeTruthy();
      expect(spec.site).toBeTypeOf('function');
      expect(spec.args).toBeTypeOf('function');
      expect(['vm', 'none']).toContain(spec.browser);
      expect(spec.port).toBeNull();
      if (kind === 'pi') expect(spec).toMatchObject({ browser: method.id === 'oauth' ? 'vm' : 'none', port: null });
      else if (kind === 'dsh') expect(spec).toMatchObject({ browser: 'none', port: null });
      else if (supportsVm(type) && kind !== 'codex') expect(spec).toMatchObject({ browser: 'vm', port: null });
    }
  }
  expect(types).toEqual(new Set(MAIN_ENGINE_IDS));
  expect(() => adapters.codex.vmLogin('chatgpt')).toThrow(/本机浏览器/);
  expect(() => adapters.dsh.vmLogin('account')).toThrow(/本机浏览器/);
  expect(adapters.codex.vmLogin('deviceAuth')).toMatchObject({ browser: 'vm', port: null });
  expect(adapters.codex.vmLogin('apiKey')).toMatchObject({ browser: 'none', port: null });
});

it('管理列表只展示实际登录的本机身份，保留登录失效的手动账号', () => {
  const root = createTempDir(), db = createMemoryDb();
  tempRoots.push(root); openDbs.push(db);
  const facade = createAccountFacade({ ...createBaseFacadeDeps(db), adapterDeps: createFullAdapterDeps(root, db) });
  activeFacades.push(facade);
  expect(facade.list()).toEqual([]);
  for (const family of ['claude', 'codex', 'agy'] as const) {
    const key = { family, id: 'default' };
    db.write([{ op: 'observe', key, generation: db.get(key)!.generation, value: { at: 1, login: { status: 'loggedIn' } } }]);
  }
  expect(facade.list().map(a => a.kind).sort()).toEqual(['claude', 'codex']);
  expect(facade.list('agy')).toEqual([]);
  const key = { family: 'agy', id: 'manual01' } as const;
  db.write([
    { op: 'add', family: key.family, place: 'host', account: { id: key.id, dir: path.join(root, key.id), createdAt: 1, label: '' } },
    { op: 'active', family: key.family, id: key.id },
    { op: 'observe', key, generation: 1, value: { at: 2, login: { status: 'invalid' } } },
  ]);
  expect(facade.list('agy')).toMatchObject([{ id: key.id, loggedIn: false, isDefault: true }]);
  db.write([{ op: 'remove', key, at: 3 }]);
  expect(facade.list('agy')).toEqual([]);
});

it('跨族同 ID 不共享委派默认和当前账号', () => {
  const root = createTempDir(), db = createMemoryDb();
  tempRoots.push(root); openDbs.push(db);
  const id = 'same0001';
  for (const family of ['claude', 'dsh'] as const) db.write([{ op: 'add', family, place: 'host',
    account: { id, dir: path.join(root, family), createdAt: 1, label: '' } }]);
  db.write([{ op: 'delegate', group: 'dsh', id }, { op: 'active', family: 'dsh', id }]);
  const facade = createAccountFacade({ ...createBaseFacadeDeps(db), adapterDeps: createFullAdapterDeps(root, db) });
  activeFacades.push(facade);
  expect(facade.list('dsh').find(a => a.id === id)).toMatchObject({ isDefault: true, delegateDefaults: ['dsh'] });
  expect(facade.list('claude').find(a => a.id === id)).toMatchObject({ isDefault: false, delegateDefaults: [] });
});

it('管理 HTTP：真实桥接主账号的生命周期与 Claude、DSH 去重', async () => {
  const root = createTempDir(), dirs = path.join(root, 'accounts');
  tempRoots.push(root);
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', dirs);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'base'));
  fs.mkdirSync(path.join(root, 'base'));
  fs.writeFileSync(path.join(root, 'base', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'mock', refreshToken: 'mock' } }));
  fs.writeFileSync(path.join(root, 'base', '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'local' } }));
  const file = path.join(root, 'state.json');
  fs.writeFileSync(file, JSON.stringify({ accounts: { list: [], active: null, sessions: {} } }));
  const store = new StateStore(file, { file: file + '.sqlite' });
  const db = store.accountDb;
  const accounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {},
    codebuddyBaseUrl: () => 'http://127.0.0.1:1/codebuddy', codebuddyInfo: () => ({ name: 'source', loggedIn: true }),
    resolveClaude: () => 'fake', runTest: async () => ({ ok: true, ms: 1, model: 'm' }), fetchCliModels: async () => null });
  const dsh = new DshAccounts({ store, running: () => 0 });
  const sources = { accounts, dsh, accountDb: db } as unknown as Parameters<typeof createManagementSources>[0];
  const { api, claude } = createManagerAdapterDeps(sources);
  const facade = createAccountFacade({ ...createBaseFacadeDeps(db), management: createManagementSources(sources),
    adapterDeps: createFullAdapterDeps(root, db, { api, claude }), purgeAccount: createAccountPurge(db, { inspect: () => ({
      root: dirs, protectedDirs: [], running: false, loggingIn: false, shared: false, sourceBound: false,
      ownsDirectory: true, external: 'localOnly',
    }) }) });
  const handle = createManageRoutes({ facade, beginAccountMutation: () => (res, { value }) => res.end(JSON.stringify({ value })) });
  const server = createServer((req, res) => { void handle(req, res, new URL(req.url!, 'http://localhost'), 'session'); });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('未监听');
    const call = async (url: string, body?: object, status = 200) => {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/manage/${url}`, {
        method: body ? 'POST' : 'GET', body: JSON.stringify(body), headers: { 'x-cosyee-ui-client': sha('owner') },
      });
      expect(res.status, url).toBe(status);
      return res.json();
    };
    const source = 'buddy001';
    db.write([{ op: 'add', family: 'codebuddy', place: 'host', account: {
      id: source, label: '', dir: path.join(root, source), createdAt: 1, source: 'browser',
    } }]);
    accounts.registerModelMapSource({ id: 'codebuddy', label: 'CodeBuddy', autoUpdates: false,
      match: c => !!c.codebuddy, list: async () => ['m'], restore: id => accounts.replaceModelMap(id, DEFAULT_CODEBUDDY_MODEL_MAP) });
    const id = await accounts.addCodeBuddyMain(source, '', SYNTH_API_KEY, DEFAULT_CODEBUDDY_MODEL_MAP);
    const key = { family: 'claude', id } as const, prefix = `accounts/api/${id}/`;
    expect(await call('accounts')).toContainEqual(expect.objectContaining({ id, kind: 'api', reloginProblem: '由 CodeBuddy 账号生成，请到来源账号重新登录' }));
    expect(await call('api-models', { id }, 400)).toEqual({ error: 'CodeBuddy 主代理账号不能通过 API 账号接口修改' });
    expect(await call('logins', { kind: 'api', accountId: id, route: { place: 'host' }, method: 'apiKey' }, 400))
      .toEqual({ error: '由 CodeBuddy 账号生成，请到来源账号重新登录' });
    expect(await call('logins', { kind: 'api', accountId: 'default', route: { place: 'host' }, method: 'apiKey' }, 400)).toEqual({ error: '账号请求参数不合法' });
    expect(await call(`model-map?kind=api&id=${id}`)).toMatchObject({ models: ['m'] });
    await call(prefix + 'actions/model-map', { models: { fallback: 'm' } });
    for (const models of [
      { fallback: 'm', alias: { sonnet: { id: 'bad id' } } },
      { fallback: 'bad id', extra: [{ id: 'ok' }] },
      { fallback: 'm', extra: [{ id: 'ok' }, { id: 'bad id' }] },
      { extra: [{ id: 'ok' }, { id: 'ok' }] },
      { extra: Array.from({ length: 31 }, (_, i) => ({ id: `m-${i}` })) },
    ]) {
      const result = await call(prefix + 'actions/model-map', { models }, 400);
      expect(result).toMatchObject({ error: expect.stringContaining('模型 ID') });
    }
    await call(prefix + 'actions/api-tag', { tag: 'team' });
    await call(prefix + 'label', { label: 'bridge' });
    await call(prefix + 'max-runs', { maxRuns: 3 });
    await call(prefix + 'shown', { shown: false });
    expect(db.get(key)?.shown).toBe(false);
    await call(prefix + 'shown', { shown: true });
    await call('active', { kind: 'api', accountId: id });
    await call('delegate-default', { group: 'api', accountId: id });
    expect(await call('accounts?kind=api')).toContainEqual(expect.objectContaining({ id, isDefault: true, delegateDefaults: ['api'] }));
    await call('delegate-default', { group: 'api', accountId: null });
    await call('active', { kind: 'api', accountId: null });
    await call(prefix + 'disabled', { disabled: true });
    expect(await call(prefix + 'test', {})).toMatchObject({ ok: true });
    expect(db.get(key)).toMatchObject({ label: 'bridge', disabled: true, maxRuns: 3, api: { tag: 'team', models: { fallback: 'm' } } });
    await call(prefix + 'remove', {});
    expect(db.get(key)?.removedAt).toEqual(expect.any(Number));
    await call(prefix + 'purge', { confirm: 'purge' });
    expect(db.hasReservedId(key)).toBe(true);
    expect(db.get({ family: 'codebuddy', id: source })?.removedAt).toBeNull();
    for (const family of ['claude', 'dsh'] as const) {
      const add = (id: string, createdAt: number) => {
        const dir = path.join(root, family, id);
        fs.mkdirSync(dir, { recursive: true });
        if (family === 'claude') {
          fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'mock', refreshToken: 'mock' } }));
          fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'same' } }));
        }
        db.write([{ op: 'add', directoryPlace: 'host', family, place: 'host', account: { id, dir, label: '', createdAt, identityHash: sha('same') } }]);
      };
      add('keep0001', 1); add('old00001', 2);
      const old = await (family === 'claude' ? accounts : dsh).dedupe();
      expect(old).toEqual({ removed: 1, skipped: 0 });
      expect(db.get({ family, id: 'old00001' })?.removedAt).toEqual(expect.any(Number));
      add('new00001', 3);
      expect((await call('dedupe', { family })).value).toEqual(old);
      expect(db.get({ family, id: 'new00001' })?.removedAt).toEqual(expect.any(Number));
      expect(db.get({ family, id: 'keep0001' })?.removedAt).toBeNull();
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await facade.dispose(); accounts.dispose(); dsh.dispose(); await store.idle(); store.closeAccounts();
    setActiveConfigDir(null); vi.unstubAllEnvs();
  }
});

it('登录广播不带错误和提示正文', () => {
  const event = { flowId: 'flow', error: SYNTH_EMAIL, warning: SYNTH_URL } as unknown as Parameters<typeof loginPush>[0];
  expect(loginPush(event)).toEqual({ t: 'accounts.login', event: { flowId: 'flow' } });
});

it('管理 HTTP：文件库、回执、权限、所有路由的参数边界及登录发起者', async () => {
  const root = createTempDir();
  tempRoots.push(root);
  const db = createFileDb(path.join(root, 'accounts.sqlite'));
  openDbs.push(db);
  const key = { family: 'claude' as const, id: 'acc1' };
  const dir = path.join(root, 'account');
  fs.mkdirSync(dir);
  db.setNodeBindingCheck(() => 'unreadable');
  db.write([{ op: 'add', family: 'claude', account: { id: key.id, dir, label: 'test', createdAt: 1 } }]);
  const driver = createDeferredDriver(db), updateLimit = vi.fn(), notify = vi.fn(), purge = vi.fn();
  const seen: string[] = [];
  let busy = false, unknown = false;
  const facade = createAccountFacade({
    ...createBaseFacadeDeps(db, {
      updateLimit, purgeAccount: purge, onDelegateDefaultChanged: notify,
      checkUsage: () => { if (unknown) throw new Error(SYNTH_EMAIL); return { ...makeDefaultUsage(), running: +busy }; },
      onLoginEvent: e => seen.push(JSON.stringify(loginPush(e))), log: s => seen.push(s),
    }),
    adapterDeps: createFullAdapterDeps(root, db, { claude: { beginLogin: driver.beginLogin } }),
  });
  activeFacades.push(facade);
  const handle = createManageRoutes({ facade, beginAccountMutation: () => (res, { value }) => {
    res.end(JSON.stringify({ value, delta: null, revision: db.revision }));
  } });
  const server = createServer((req, res) => { void handle(req, res, new URL(req.url!, 'http://localhost'), 'session'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('未监听');
  const owner = sha('owner'), other = sha('other');
  const base = `http://127.0.0.1:${addr.port}/api/manage/`;
  async function call(url: string, body?: object, status = 200, ui = owner, agent = false) {
    const res = await fetch(base + url, { method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { ...(ui && { 'x-cosyee-ui-client': ui }), ...(agent && { 'x-cosyee-agent-token': 'test' }) } });
    const raw = await res.text();
    expect(res.status, url).toBe(status);
    const result = JSON.parse(raw);
    if (!(ui === owner && status === 200 && result?.flowId)) seen.push(raw);
    return result;
  }
  async function check(url: string, body?: object, status = 200) {
    await call(url, body, 403, owner, true);
    await call(body ? url : url + (url.includes('?') ? '&' : '?') + 'unexpected=1', body && { ...body, unexpected: 1 }, 400);
    return call(url, body, status);
  }
  const prefix = 'accounts/claude/acc1/';
  try {
    expect(await check('capabilities')).toHaveLength(8);
    await check('accounts?kind=claude'); await call('accounts?kind=invalid', undefined, 400);
    await call('accounts/claude/missing/removal', undefined, 404);
    await check('imports?kind=kiro');
    await call(prefix + 'place', { place: 'vm' }, 400);
    await check(prefix + 'place', { place: 'host' });
    await call(prefix + 'place', { place: 'host' }, 409);
    expect(await check(prefix + 'route', { route: { place: 'host' } }, 409)).toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
    await call(prefix + 'route', { route: { place: 'vm', vmId: 'legacy', via: 'direct' } }, 409, '');
    await call(prefix + 'route', { route: { place: 'vm', via: 'direct' } }, 400);
    await call(prefix + 'route', { route: { place: 'vm', vmId: 'legacy', via: 'unset' } }, 400);
    await call(prefix + 'route', { route: { place: 'host', vmId: 'legacy' } }, 400);
    await check(prefix + 'label', { label: 'new' });
    await call(prefix + 'label', { label: 'x'.repeat(4096) }, 413);
    await check(prefix + 'shown', { shown: false });
    await call(prefix + 'max-runs', { maxRuns: 65 }, 400);
    expect(await check(prefix + 'max-runs', { maxRuns: 64 })).toMatchObject({ revision: db.revision, delta: null });
    expect(updateLimit).toHaveBeenCalledWith(key, 64);
    await call('groups', { op: 'create', family: key.family, name: 'A' }, 400);
    await call('groups', undefined, 400);
    await call(prefix + 'group', { groupId: null }, 400);
    await check('active', { kind: key.family, accountId: null });
    busy = true; await call(prefix + 'disabled', { disabled: true }, 409); busy = false;
    unknown = true; await call(prefix + 'disabled', { disabled: true }, 409); unknown = false;
    await check(prefix + 'disabled', { disabled: true });
    const delegate = { group: key.family, accountId: key.id };
    await call('delegate-default', delegate, 400);
    await check(prefix + 'disabled', { disabled: false });
    await call('delegate-default', { ...delegate, group: 'api' }, 404);
    notify.mockClear(); await check('delegate-default', delegate); expect(notify).toHaveBeenCalledWith('claude');
    await check('delegate-default', { ...delegate, accountId: null });
    for (const family of new Set(Object.values(ACCOUNT_KIND_FAMILY))) await check('dedupe', { family });
    await check(prefix + 'test', {}); await check(prefix + 'models?refresh=1');
    for (const op of ['test', 'models'] as const) {
      let pending: AbortSignal | undefined;
      const waitForAbort = (_id: string, opts?: { signal?: AbortSignal }) => new Promise<never>((_, reject) => {
        pending = opts?.signal;
        pending?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      const spy = op === 'test' ? vi.spyOn(facade, 'test').mockImplementation(waitForAbort)
        : vi.spyOn(facade, 'models').mockImplementation(waitForAbort);
      const ac = new AbortController();
      const request = fetch(base + prefix + op, { signal: ac.signal, method: op === 'test' ? 'POST' : 'GET' }).catch(() => null);
      await waitFor(() => pending);
      ac.abort(); await request; await waitFor(() => pending?.aborted);
      spy.mockRestore();
    }
    await check(prefix + 'actions/reset-probe-enabled', { enabled: true });
    await call(prefix + 'actions/service-stop', {}, 400);
    await call('model-map?tag=team', undefined, 400);
    await call('model-map', { tag: 'team', models: { fallback: 'm' } }, 400);
    await call('api-models', { baseUrl: '', apiKey: SYNTH_API_KEY }, 409);
    await check('api-models', { baseUrl: '', apiKey: SYNTH_API_KEY, place: 'host' });
    await call('api-models', { apiKey: 'x'.repeat(1024 * 1024) }, 413);
    const login = { kind: 'claude', route: { place: 'host' } };
    await call('logins', login, 400, '');
    const { flowId } = await check('logins', login);
    const path = `logins/${flowId}`;
    await waitFor(() => driver.logins[0]);
    expect((await check(path)).waiting.url === SYNTH_URL).toBe(true);
    expect((await check('logins'))[0].mine).toBe(true);
    expect((await call('logins', undefined, 200, other))[0].mine).toBe(false);
    expect((await call(path, undefined, 403, other)).code).toBe('login-owned-elsewhere');
    await call(path + '/code', { code: SYNTH_CODE }, 403, other);
    await check(path + '/code', { code: SYNTH_CODE });
    expect(driver.logins[0].submittedCodes).toHaveLength(1);
    await call(path + '/answer', { promptId: 'old', value: SYNTH_CODE }, 409);
    // 登录状态机各分支由下方门面用例覆盖，这里隔离 HTTP 分派与字段校验。
    const view = facade.getLogin(flowId)!;
    vi.spyOn(facade, 'getLogin').mockReturnValue({ ...view, waiting: { ...view.waiting!, prompt: { id: 'p', kind: 'text', message: '?' } } });
    for (const method of ['submitLoginAnswer', 'retryLogin', 'confirmInstallVm', 'updateLoginRoute'] as const) {
      vi.spyOn(facade, method).mockResolvedValue(view);
    }
    await check(path + '/answer', { promptId: 'p', value: SYNTH_CODE });
    await check(path + '/install', {}); await check(path + '/retry', {});
    await check(path + '/route', { route: { place: 'host' } });
    vi.restoreAllMocks();
    await call(path + '/cancel', { unknown: true }, 400); await call(path + '/cancel', {}, 200, other);
    expect(driver.logins[0].cancelled).toBe(true);
    await check(prefix + 'removal');
    await call(prefix + 'remove', { force: 'true' }, 400);
    const remove = vi.spyOn(facade, 'remove').mockResolvedValueOnce().mockResolvedValueOnce();
    await check(prefix + 'remove', { force: true });
    expect(remove).toHaveBeenLastCalledWith(key.id, 'claude', true);
    await check(prefix + 'remove', { force: false });
    expect(remove).toHaveBeenLastCalledWith(key.id, 'claude');
    await check(prefix + 'remove', {});
    expect(remove).toHaveBeenLastCalledWith(key.id, 'claude');
    await check(prefix + 'purge', { confirm: 'purge' }); expect(purge).toHaveBeenCalledTimes(1);
    for (const secret of [SYNTH_URL, SYNTH_EMAIL, SYNTH_CODE, SYNTH_API_KEY, owner, other]) expect(seen.some(s => s.includes(secret))).toBe(false);
  } finally {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

describe('真实管理器延迟提交', () => {
  it('API 在提交前不登记，重登在提交前不覆盖旧文件，失败时回滚', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createMemoryDb();
    const store = Object.create(StateStore.prototype, { accountDb: { value: db } }) as StateStore;
    const onChanged = vi.fn();
    let processes = 0;
    const manager = new Accounts({ store, running: () => 0, processes: () => processes, stop: async () => {}, onChanged });
    let prepared: AdapterLoginOutcome | undefined;
    let gate = createManualDeferred();
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        api: {
          reloginProblem: id => db.get({ family: 'claude', id })?.disabled ? '该账号已停用' : null,
          inspectDir: dir => manager.inspectApiDir(dir),
          beginLogin: async ctx => {
            const handle = await manager.beginApiLogin(ctx);
            return { ...handle, done: handle.done.then(async result => {
              prepared = result;
              await gate.promise;
              return result;
            }) };
          },
        },
      }),
    });
    try {
      const start = (accountId?: string) => facade.startLogin({
        kind: 'api', route: { place: 'host' }, method: 'apiKey', accountId,
        apiKey: accountId ? 'synthetic-next' : 'synthetic-first', extra: { authType: 'authToken', tag: 'group' },
      });
      const before = db.snapshot().accounts.length;
      const add = start();
      const staged = await waitFor(() => prepared);
      expect(db.snapshot().accounts).toHaveLength(before);
      expect(hasStagingMarker(staged.dir)).toBe(true);
      expect(onChanged).not.toHaveBeenCalled();
      gate.resolve();
      const id = await waitFor(() => facade.getLogin(add.flowId)?.accountId);
      expect(db.get({ family: 'claude', id })?.api).toMatchObject({ authType: 'authToken', tag: 'group' });
      expect(hasStagingMarker(staged.dir)).toBe(false);
      expect(onChanged).toHaveBeenCalledTimes(1);
      expect(facade.list('api')[0]?.reloginProblem).toBeNull();
      const key = { family: 'claude' as const, id };
      db.write([{ op: 'patch', key, patch: { disabled: true } }]);
      expect(facade.list('api')[0]?.reloginProblem).toBe('该账号已停用');
      db.write([{ op: 'patch', key, patch: { disabled: false } }]);
      const file = path.join(staged.dir, API_FILE);
      const original = fs.readFileSync(file);
      prepared = undefined;
      gate = createManualDeferred();
      const retry = start(id);
      await waitFor(() => prepared);
      expect(original.equals(fs.readFileSync(file))).toBe(true);
      const fail = vi.spyOn(db, 'write').mockImplementationOnce(() => { throw new Error('写入失败'); });
      gate.resolve();
      await waitFor(() => facade.getLogin(retry.flowId)?.status === 'failed');
      fail.mockRestore();
      expect(original.equals(fs.readFileSync(file))).toBe(true);
      expect(onChanged).toHaveBeenCalledTimes(1);
      prepared = undefined;
      gate = createManualDeferred();
      const restarted = start(id);
      await waitFor(() => prepared);
      processes = 1;
      gate.resolve();
      await waitFor(() => facade.getLogin(restarted.flowId)?.status === 'failed');
      expect(original.equals(fs.readFileSync(file))).toBe(true);
      expect(onChanged).toHaveBeenCalledTimes(1);
      processes = 0;
      const success = start(id);
      await waitFor(() => facade.getLogin(success.flowId)?.status === 'done');
      expect(original.equals(fs.readFileSync(file))).toBe(false);
      expect(onChanged).toHaveBeenCalledTimes(2);
      const edit = async (patch: { baseUrl?: string; apiKey?: string }) => {
        const flow = facade.startLogin({ kind: 'api', route: { place: 'host' }, accountId: id, ...patch });
        await waitFor(() => facade.getLogin(flow.flowId)?.status === 'done');
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      };
      const custom = { baseUrl: 'https://api.example.invalid', apiKey: 'synthetic-custom' };
      expect(await edit(custom)).toMatchObject(custom);
      expect(await edit({})).toMatchObject(custom);
      expect(await edit({ baseUrl: '', apiKey: 'synthetic-official' })).toMatchObject({ baseUrl: '' });
      expect(() => facade.startLogin({ kind: 'api', route: { place: 'host' }, accountId: 'default' })).toThrow();
    } finally {
      gate.resolve();
      await facade.dispose();
      manager.dispose();
      db.close();
    }
  });

  it('第二次迁移失败整批回滚，再提交以第一项属性为准', () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);
    const family = 'claude' as const;
    const add = (id: string) => ({ op: 'add' as const, family,
      account: { id, label: id, dir: path.join(root, id), createdAt: 1 } });
    db.write([add('source01'), add('target01'),
      { op: 'patch', key: { family, id: 'source01' }, patch: { maxRuns: 3 } },
      { op: 'patch', key: { family, id: 'target01' }, patch: { maxRuns: 5 } }]);
    const fresh = add('fresh001');
    const commit = (second: string) => commitStagedAccount(db, fresh, [], {
      ...fresh.account, place: 'vm', vmId: 'legacy', identityHash: null,
      replaces: ['source01', second].map(id => ({ key: { family, id } })),
    });
    const before = db.snapshot();
    expect(() => commit('missing1')).toThrow();
    expect(db.snapshot()).toEqual(before);
    commit('target01');
    expect(db.get({ family, id: 'fresh001' })?.maxRuns).toBe(3);
    for (const id of ['source01', 'target01']) expect(db.get({ family, id })?.movedTo).toBe('fresh001');
  });
});

describe('AccountFacade 能力契约、必填依赖与委托语义（A2/A3/A11/B1/B5）', () => {
  it('B1/B5：capabilities 完整暴露各类型登录方式与字段、canMoveLocalDefault、引擎位置与强类型 runAction', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const resetSpy = vi.fn().mockReturnValue({ cleared: true });
    const modelMapSpy = vi.fn().mockReturnValue({ updated: true });

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { resetProbe: resetSpy },
        api: { updateModelMap: modelMapSpy },
      }),
    });
    activeFacades.push(facade);

    const caps = facade.capabilities();
    expect(Object.keys(caps).sort()).toEqual([...ACCOUNT_KINDS].sort());
    for (const hostOnlyKind of ACCOUNT_KINDS.filter(k => !supportsVm(ACCOUNT_KIND_ENGINE[k]))) {
      expect(caps[hostOnlyKind].places).toEqual(['host']);
      expect(caps[hostOnlyKind].vmUnavailableReason).toBeTruthy();
    }
    for (const dualKind of ACCOUNT_KINDS.filter(k => supportsVm(ACCOUNT_KIND_ENGINE[k]))) {
      expect(caps[dualKind].places).toEqual(['host', 'vm']);
      expect(caps[dualKind].vmUnavailableReason).toBeUndefined();
    }
    // B1：各类型登录方式与结构化字段与七个管理器代码一致
    expect(caps.claude.loginMethods.map(m => m.id)).toEqual(['oauth']);
    expect(caps.api.loginMethods.map(m => m.id)).toEqual(['apiKey']);
    expect(caps.api.loginMethods[0]!.fields.map(f => f.name)).toContain('apiKey');
    expect(caps.kiro.loginMethods.map(m => m.id)).toEqual([
      'google', 'github', 'builderId', 'idc', 'kiroIde', 'kiroCli', 'apiKey',
    ]);
    expect(caps.kiro.loginMethods.find(m => m.id === 'idc')!.fields.filter(f => f.required).map(f => f.name)).toEqual([
      'startUrl',
    ]);
    expect(caps.kiro.loginMethods.find(m => m.id === 'kiroIde')!.places).toEqual(['host']);
    expect(caps.agy.loginMethods.map(m => m.id)).toEqual(['oauth']);
    expect(caps.agy.loginMethods[0]?.authCode).toBe('required');
    expect(caps.codex.loginMethods.map(m => m.id)).toEqual(['chatgpt', 'deviceAuth', 'apiKey']);
    expect(caps.pi.loginMethods.map(m => m.id)).toEqual(['oauth', 'apiKey', 'custom']);
    expect(caps.codebuddy.loginMethods.map(m => m.id)).toEqual(['browser', 'importLocal']);
    expect(caps.dsh.loginMethods.map(m => m.id)).toEqual(['account', 'apiKey']);

    // A4：仅 claude 与 codex 支持本机默认账号换位置
    expect(caps.claude.canMoveLocalDefault).toBe(true);
    expect(caps.codex.canMoveLocalDefault).toBe(true);
    for (const k of ['api', 'kiro', 'agy', 'pi', 'codebuddy', 'dsh'] as const) {
      expect(caps[k].canMoveLocalDefault).toBe(false);
    }

    const accDir = path.join(root, 'claude', 'host', 'acc1');
    const apiDir = path.join(root, 'api', 'host', 'api1');
    fs.mkdirSync(accDir, { recursive: true });
    fs.mkdirSync(apiDir, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'acc1', dir: accDir, label: 'Test1', createdAt: 1 } },
      { op: 'add', family: 'claude', place: 'host', api: { kind: 'api', authType: 'apiKey' }, account: { id: 'api1', dir: apiDir, label: 'API1', createdAt: 2 } },
    ]);

    await expect(facade.runAction('acc1', 'reset-probe', { kind: 'claude' })).resolves.toEqual({ cleared: true });
    expect(resetSpy).toHaveBeenCalledWith('acc1');
    await expect(
      facade.runAction('api1', 'model-map', { kind: 'api', payload: { models: { fallback: 'm1' } } }),
    ).resolves.toEqual({ updated: true });
    expect(modelMapSpy).toHaveBeenCalledWith('api1', { models: { fallback: 'm1' } });
    await expect(
      facade.runAction('acc1', 'service-status', { kind: 'claude' }),
    ).rejects.toThrow(/未声明动作/);
  });

  it('A2：boundSessions > 0 不阻止移除与换位置（仍在 usage 返回），running > 0 才阻止', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    let running = 0;
    const boundSessions = 3;
    const forceRemove = vi.fn(async (_ref: AccountRef) => {});
    const removeSpy = vi.fn((id: string) => {
      db.write([{ op: 'remove', key: { family: 'claude', id }, at: Date.now() }]);
    });

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        forceRemove, checkUsage: () => ({ running, boundSessions, isDefault: false, delegateDefault: [] }),
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { remove: removeSpy },
      }),
    });
    activeFacades.push(facade);

    const accDir = path.join(root, 'claude', 'host', 'acc1');
    fs.mkdirSync(accDir, { recursive: true });
    db.write([{ op: 'add', family: 'claude', place: 'host', account: { id: 'acc1', dir: accDir, label: 'Bound', createdAt: 1 } }]);

    // boundSessions = 3 且 running = 0 → 允许移除，usage 保留 boundSessions
    const previewOk = facade.previewRemove('acc1', 'claude');
    expect(previewOk.canRemove).toBe(true);
    expect(previewOk.reasons).toEqual([]);
    expect(previewOk.usage.boundSessions).toBe(3);

    // running = 1 → 拒绝移除与换位置
    running = 1;
    const previewBusy = facade.previewRemove('acc1', 'claude');
    expect(previewBusy.canRemove).toBe(false);
    await expect(facade.remove('acc1', 'claude')).rejects.toThrow(/正在使用/);
    await expect(facade.remove('acc1', 'claude', false)).rejects.toThrow(/正在使用/);
    expect(forceRemove).not.toHaveBeenCalled();
    await facade.remove('acc1', 'claude', true);
    expect(forceRemove).toHaveBeenCalledWith(expect.objectContaining({ type: 'claude', accountId: 'acc1' }));
    expect(removeSpy).not.toHaveBeenCalled();
    await expect(facade.setRoute('acc1', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude')).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });

    // running = 0 且 boundSessions = 3 → 可以正常移除
    running = 0;
    await facade.remove('acc1', 'claude');
    expect(removeSpy).toHaveBeenCalledWith('acc1');
  });

  it('A3：remove/setActive/setLabel 委托给适配器，setDisabled 拦截默认账号停用并触发委派变更回调', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const removeSpy = vi.fn();
    const setActiveSpy = vi.fn();
    const setLabelSpy = vi.fn((id: string, label: string) => {
      db.write([{ op: 'patch', key: { family: 'claude', id }, patch: { label } }]);
    });
    const delegateChanged: string[] = [];
    let isDefaultAcc = true;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        checkUsage: () => ({ running: 0, boundSessions: 0, isDefault: isDefaultAcc, delegateDefault: [] }),
        onDelegateDefaultChanged: family => delegateChanged.push(family),
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { remove: removeSpy, setActive: setActiveSpy, setLabel: setLabelSpy },
      }),
    });
    activeFacades.push(facade);

    const accDir = path.join(root, 'claude', 'host', 'acc1');
    fs.mkdirSync(accDir, { recursive: true });
    db.write([{ op: 'add', family: 'claude', place: 'host', account: { id: 'acc1', dir: accDir, label: 'Old', createdAt: 1 } }]);

    // setActive / setLabel / remove 均走适配器，不绕过写库
    await facade.setActive('claude', 'acc1');
    expect(setActiveSpy).toHaveBeenCalledWith('acc1');
    expect(db.snapshot().active.claude).toBeNull(); // 证明门面未绕过适配器直接写库

    const labeled = await facade.setLabel('acc1', 'NewName', 'claude');
    expect(setLabelSpy).toHaveBeenCalledWith('acc1', 'NewName');
    expect(labeled.label).toBe('NewName');

    // 当前默认账号禁止停用
    expect(() => facade.setDisabled('acc1', true, 'claude')).toThrow(/当前账号/);
    expect(delegateChanged).toEqual([]);

    // 非默认账号允许停用，且触发 onDelegateDefaultChanged
    isDefaultAcc = false;
    const disabledView = facade.setDisabled('acc1', true, 'claude');
    expect(disabledView.disabled).toBe(true);
    expect(delegateChanged).toEqual(['claude']);

    await facade.remove('acc1', 'claude');
    expect(removeSpy).toHaveBeenCalledWith('acc1');
    expect(db.get({ family: 'claude', id: 'acc1' })?.removedAt).toBeNull(); // 证明门面未绕过适配器直接写库
  });
});

describe('AccountFacade 七类+API 五种结局与并发/脱敏（B2/B3）', () => {
  it('全部八种对外类型分别通过成功、失败、取消、超时、崩溃重启清理验证（断言行数/目录/占用/标记）', async () => {
    const root = createTempDir();
    tempRoots.push(root);

    for (const kind of ACCOUNT_KINDS) {
      const db = createMemoryDb();
      openDbs.push(db);
      const vmCtrl = createFakeVmHost('stopped');
      const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
      const driver = createDeferredDriver(db);
      const family = ACCOUNT_KIND_FAMILY[kind];
      const hostRoot = path.join(root, kind, 'host');

      const facade = createAccountFacade({
        ...createBaseFacadeDeps(db, {
          vmLifecycle,
          loginTimeoutMs: 120,
        }),
        adapterDeps: createFullAdapterDeps(root, db, {
          [kind]: { beginLogin: driver.beginLogin },
        }),
      });
      activeFacades.push(facade);

      const initialCount = db.snapshot().accounts.length;

      // 1. 成功
      const fOk = facade.startLogin({ kind, route: { place: 'host' }, label: ` ${kind}\n${'长'.repeat(60)}` });
      const dOk = await waitFor(() => driver.logins[0]);
      expect(hasStagingMarker(dOk.ctx.dir)).toBe(true);
      expect(db.snapshot().accounts.length).toBe(initialCount);
      dOk.resolve({
        dir: dOk.ctx.dir,
        identityHash: kind === 'api' ? null : sha(`${kind}-id-ok`),
        emailHint: SYNTH_EMAIL,
        commitAccount: makeCommitAccount(db, kind),
      });
      const okDone = await waitFor(() => {
        const v = facade.getLogin(fOk.flowId);
        return v && v.status === 'done' ? v : null;
      });
      expect(okDone.accountId).toBe(dOk.ctx.accountId);
      expect(db.snapshot().accounts.length).toBe(initialCount + 1);
      expect(db.snapshot().accounts.find(a => a.id === okDone.accountId)?.label).toBe(`${kind} ${'长'.repeat(60)}`.slice(0, 40));
      expect(fs.existsSync(dOk.ctx.dir)).toBe(true);
      expect(hasStagingMarker(dOk.ctx.dir)).toBe(false);
      expect(vmLifecycle.activeLeases()).toBe(0);

      // 2. 失败
      const fFail = facade.startLogin({ kind, route: { place: 'host' }, label: `${kind}-fail` });
      const dFail = await waitFor(() => driver.logins[1]);
      const upstream = 'synthetic-upstream-diagnostic';
      dFail.reject(new Error(`auth failed for ${SYNTH_EMAIL} at ${SYNTH_URL} Bearer ${SYNTH_API_KEY} ${dFail.ctx.dir} ${upstream}`));
      const failView = await waitFor(() => {
        const v = facade.getLogin(fFail.flowId);
        return v && v.status === 'failed' ? v : null;
      });
      expect(failView.error).toBeTruthy();
      const views = [facade.list(kind), facade.listLogins(), okDone, failView];
      for (const value of [SYNTH_EMAIL, SYNTH_URL, SYNTH_API_KEY, dFail.ctx.dir, dOk.ctx.dir, upstream]) {
        const encoded = JSON.stringify(value).slice(1, -1);
        expect(JSON.stringify(views).includes(encoded), kind).toBe(false);
      }
      expect(db.snapshot().accounts.length).toBe(initialCount + 1);
      expect(fs.existsSync(dFail.ctx.dir)).toBe(false);
      expect(vmLifecycle.activeLeases()).toBe(0);

      // 3. 取消
      const fCancel = facade.startLogin({ kind, route: { place: 'host' }, label: `${kind}-cancel` });
      const dCancel = await waitFor(() => driver.logins[2]);
      await facade.cancelLogin(fCancel.flowId, '用户取消');
      expect(facade.getLogin(fCancel.flowId)?.status).toBe('failed');
      expect(db.snapshot().accounts.length).toBe(initialCount + 1);
      expect(fs.existsSync(dCancel.ctx.dir)).toBe(false);
      expect(dCancel.cancelled).toBe(true);
      expect(vmLifecycle.activeLeases()).toBe(0);

      // 4. 超时
      const fTimeout = facade.startLogin({ kind, route: { place: 'host' }, label: `${kind}-timeout` });
      const dTimeout = await waitFor(() => driver.logins[3]);
      await waitFor(() => {
        const v = facade.getLogin(fTimeout.flowId);
        return v && v.status === 'failed' ? v : null;
      });
      expect(db.snapshot().accounts.length).toBe(initialCount + 1);
      expect(fs.existsSync(dTimeout.ctx.dir)).toBe(false);
      expect(dTimeout.cancelled).toBe(true);
      expect(vmLifecycle.activeLeases()).toBe(0);

      // 5. 崩溃重启清理
      const fCrash = facade.startLogin({ kind, route: { place: 'host' }, label: `${kind}-crash` });
      const dCrash = await waitFor(() => driver.logins[4]);
      const crashedDir = dCrash.ctx.dir;
      expect(fs.existsSync(crashedDir)).toBe(true);
      expect(hasStagingMarker(crashedDir)).toBe(true);
      const cleaned = cleanupStagingDirs({ roots: [hostRoot], family, db });
      expect(cleaned.cleaned).toContain(path.basename(crashedDir));
      expect(fs.existsSync(crashedDir)).toBe(false);
      expect(db.snapshot().accounts.length).toBe(initialCount + 1);
      await facade.cancelLogin(fCrash.flowId);
      expect(vmLifecycle.activeLeases()).toBe(0);

      await vmLifecycle.shutdown();
    }
  });

  it('B2/B3：listLogins 返回脱敏摘要不含敏感字段、getLogin 返回完整视图、commitAccount 可覆盖最终账号 ID', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const logs: string[] = [];
    const events: LoginFlowEvent[] = [];
    const claudeDriver = createDeferredDriver(db);
    const agyDriver = createDeferredDriver(db);

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        log: msg => logs.push(msg),
        onLoginEvent: ev => events.push(ev),
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: claudeDriver.beginLogin },
        agy: { beginLogin: agyDriver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const f1 = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'C1', apiKey: SYNTH_API_KEY });
    const f2 = facade.startLogin({ kind: 'agy', route: { place: 'host' }, label: 'A1' });

    const d1 = await waitFor(() => claudeDriver.logins[0]);
    const d2 = await waitFor(() => agyDriver.logins[0]);

    // B3：listLogins 不含 url / userCode / prompt / emailHint
    const summaries = facade.listLogins();
    expect(summaries.map(x => x.flowId).sort()).toEqual([f1.flowId, f2.flowId].sort());
    const summaryJson = JSON.stringify(summaries);
    expect(summaryJson).not.toContain(SYNTH_URL);
    expect(summaryJson).not.toContain('USER-1234');
    expect('waiting' in summaries[0]!).toBe(false);

    // getLogin 返回完整视图
    expect(facade.getLogin(f2.flowId)?.waiting?.url).toBe(SYNTH_URL);

    await facade.submitLoginCode(f2.flowId, SYNTH_CODE);
    expect(d2.submittedCodes).toEqual([SYNTH_CODE]);

    // B2：commitAccount 返回合并后的账号 ID 时，done.accountId 以返回值为准
    d1.resolve({
      dir: d1.ctx.dir,
      identityHash: sha('c1'),
      emailHint: SYNTH_EMAIL,
      commitAccount: makeCommitAccount(db, 'claude', { overrideReturnId: 'merged-id-01' }),
    });
    d2.resolve({
      dir: d2.ctx.dir,
      identityHash: sha('a1'),
      emailHint: SYNTH_EMAIL,
      commitAccount: makeCommitAccount(db, 'agy'),
    });

    const done1 = await waitFor(() => {
      const v = facade.getLogin(f1.flowId);
      return v && v.status === 'done' ? v : null;
    });
    expect(done1.accountId).toBe('merged-id-01');
    await waitFor(() => facade.getLogin(f2.flowId)?.status === 'done');

    const serialized = JSON.stringify({ logs, events });
    expect(serialized).not.toContain(SYNTH_EMAIL);
    expect(serialized).not.toContain(SYNTH_CODE);
    expect(serialized).not.toContain(SYNTH_API_KEY);
    expect(serialized).not.toContain(SYNTH_URL);
  });
});

describe('AccountFacade 返工重点场景（A4/A5/A6/A7/A8/A9/A10）', () => {

  it('A5：旧账号 place 为空时 setRoute(..., host) 会把 place=host 写入数据库', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db),
    });
    activeFacades.push(facade);

    const accDir = path.join(root, 'claude', 'host', 'legacy1');
    fs.mkdirSync(accDir, { recursive: true });
    db.setNodeBindingCheck(() => 'node');
    db.write([{ op: 'add', family: 'claude', directoryPlace: 'host', account: { id: 'legacy1', dir: accDir, label: 'Legacy', createdAt: 1 } }]);
    db.setNodeBindingCheck(undefined);
    expect(db.placeOf({ family: 'claude', id: 'legacy1' })).toBeNull();

    fs.rmdirSync(accDir);
    await expect(facade.setRoute('legacy1', { place: 'host' }, 'claude')).rejects.toThrow(/恢复目录/);
    expect(db.selectedPlace({ family: 'claude', id: 'legacy1' })).toBeNull();
    fs.mkdirSync(accDir);
    const res = await facade.setRoute('legacy1', { place: 'host' }, 'claude');
    expect(res).toEqual({ status: 'updated', accountId: 'legacy1', route: { place: 'host' } });
    expect(db.selectedPlace({ family: 'claude', id: 'legacy1' })).toBe('host');
  });

  it.each([
    ['vm', 'host'], ['unknown-vm', 'host'],
  ] as const)('旧目录 %s 显式选 %s：独立登录，取消或失败保持不可运行，回滚后可重试', async (source, destination) => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);
    const key = { family: 'claude', id: 'oldroute' } as const;
    const dir = path.join(root, 'claude', 'vm', key.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'marker'), 'synthetic');
    const identityHash = sha('oldroute');
    db.write([{ op: 'add', family: key.family, directoryPlace: 'vm',
      account: { id: key.id, dir, label: 'Legacy', createdAt: 1, identityHash } }]);
    // 当前写接口禁止生成缺 vm_id 的行，模拟旧库升级后的原始状态。
    if (source === 'unknown-vm') db['db'].exec("UPDATE accounts SET place='vm' WHERE id='oldroute'");
    const before = db.get(key);
    const driver = createDeferredDriver(db);
    const setNetworkBinding = vi.fn(() => { expect(db.placeOf(key)).toBeNull(); });
    const clearNetworkBinding = vi.fn();
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, { setNetworkBinding, clearNetworkBinding }),
      adapterDeps: createFullAdapterDeps(root, db, { claude: { beginLogin: driver.beginLogin } }),
    });
    activeFacades.push(facade);
    const route: Route = { place: destination };
    for (const attempt of ['cancel', 'login-error', 'write-error', 'success']) {
      const index = driver.logins.length;
      const result = await facade.setRoute(key.id, route, key.family);
      if (result.status !== 'login-started') throw new Error('expected independent login');
      const login = await waitFor(() => driver.logins[index]);
      expect(login.ctx.dir).not.toBe(dir);
      expect(fs.existsSync(path.join(login.ctx.dir, 'marker'))).toBe(false);
      expect(db.placeOf(key)).toBeNull();
      if (attempt === 'cancel') await facade.cancelLogin(result.flow.flowId);
      else if (attempt === 'login-error') login.reject(new Error('synthetic login failure'));
      else login.resolve({ dir: login.ctx.dir, identityHash, commitAccount: makeCommitAccount(db, 'claude', {
        onBeforeWrite() { if (attempt === 'write-error') throw new Error('synthetic rollback'); },
      }) });
      const flow = await waitFor(() => {
        const value = facade.getLogin(result.flow.flowId);
        return value && (value.status === 'failed' || value.status === 'done') ? value : null;
      });
      if (attempt !== 'success') {
        expect(flow.status).toBe('failed');
        if (attempt === 'cancel') expect(login.cancelled).toBe(true);
        else expect(flow.error).toContain(attempt === 'write-error' ? 'synthetic rollback' : 'synthetic login failure');
        expect(db.get(key)).toEqual(before);
        expect(db.placeOf(key)).toBeNull();
        expect(db.readable(key)).toBeUndefined();
        expect(fs.existsSync(login.ctx.dir)).toBe(false);
        expect(setNetworkBinding).not.toHaveBeenCalled();
        expect(clearNetworkBinding).not.toHaveBeenCalled();
      } else {
        expect(flow.status).toBe('done');
        expect(db.get(key)?.movedTo).toBe(flow.accountId);
        expect(db.get({ ...key, id: flow.accountId! })).toMatchObject({ place: destination, dir: login.ctx.dir });
      }
      expect(fs.readFileSync(path.join(dir, 'marker'), 'utf8')).toBe('synthetic');
    }
  });

  it('A6：重登遇 node-down 后重试或同位置换出口仍沿用原账号且不碰旧目录，跨位置改出口被拒绝', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const driver = createGuestDriver(db);
    const nodeOnline = false;
    const bindings = new Map<string, Route>([['claude:vmacc1', { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' }]]);

    const facade = createAccountFacade({
      guest: driver.guest,
      ...createBaseFacadeDeps(db, {
        routeResolver: createDefaultRouteResolver(db, bindings),
        vmLifecycle,
        checkRoute: route => {
          if (route.place === 'vm' && route.via === 'node' && !nodeOnline) {
            return { ok: false, code: 'node-down', reason: '节点离线' };
          }
          return { ok: true };
        },
      }),
      adapterDeps: createFullAdapterDeps(root, db),
    });
    activeFacades.push(facade);

    const vmAccDir = path.join(root, 'claude', 'vm', 'vmacc1');
    fs.mkdirSync(vmAccDir, { recursive: true });
    db.write([{ op: 'add', directoryPlace: 'vm', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'vmacc1', dir: vmAccDir, label: 'VM', createdAt: 1 } }]);

    const flow = facade.startLogin({
      kind: 'claude',
      accountId: 'vmacc1',
      route: { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' },
    });
    await waitFor(() => facade.getLogin(flow.flowId)?.status === 'node-down');

    // 重登不允许把 place 从 vm 改成 host
    await expect(facade.updateLoginRoute(flow.flowId, { place: 'host' })).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
    await expect(facade.updateLoginRoute(flow.flowId, { place: 'vm', vmId: 'legacy', via: 'direct' })).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
    bindings.clear();

    // 同机改直连继续重登，使用原账号的客体事务，不把 vmAccDir 交给登录进程
    await facade.updateLoginRoute(flow.flowId, { place: 'vm', vmId: 'legacy', via: 'direct' });
    const d = await waitFor(() => driver.logins[0]);
    expect(db.get({ family: 'claude', id: d.accountId })?.dir).toBe(vmAccDir);
    expect([...driver.staged.values()]).toEqual([d.accountId]);
    expect(d.accountId).toBe('vmacc1');
    await facade.cancelLogin(flow.flowId);
    await vmLifecycle.shutdown();
  });

  it.each(['host', 'b'] as const)('具名 VM：新增到 %s 时拒绝已在其他 VM 授权的身份', async destination => {
    const db = createMemoryDb(), root = createTempDir();
    openDbs.push(db); tempRoots.push(root);
    const key = { family: 'claude', id: 'original' } as const;
    const identityHash = sha('duplicate');
    db.write([{ op: 'add', family: key.family, place: 'vm', vmId: 'a', directoryPlace: 'vm',
      account: { id: key.id, dir: path.join(root, key.id), label: '', createdAt: 1, identityHash } }]);
    const driver = createDeferredDriver(db);
    const remote = createGuestDriver(db, 'b');
    remote.login.profile = async () => ({ identityHash });
    const setNetworkBinding = vi.fn();
    const vm = createBaseFacadeDeps(db, { setNetworkBinding });
    const facade = createAccountFacade({ ...createBaseFacadeDeps(db), guest: remote.guest, forVm: id => {
      if (id !== 'b') throw new Error('不应访问来源机');
      return vm;
    }, adapterDeps: createFullAdapterDeps(root, db, { claude: { beginLogin: driver.beginLogin } }) });
    activeFacades.push(facade);
    const route: Route = destination === 'host' ? { place: 'host' } : { place: 'vm', vmId: destination, via: 'direct' };
    const { flowId } = facade.startLogin({ kind: 'claude', route });
    if (destination === 'host') {
      const login = await waitFor(() => driver.logins[0]);
      login.resolve({ dir: login.ctx.dir, identityHash, commitAccount: makeCommitAccount(db, 'claude') });
    } else (await waitFor(() => remote.logins[0])).finish();
    await waitFor(() => facade.getLogin(flowId)?.status === 'failed');
    expect(facade.getLogin(flowId)).toMatchObject({ authClass: 'oauth', code: 'ACCOUNT_ALREADY_AUTHORIZED',
      details: { family: key.family, accountId: key.id, label: '', route: { place: 'vm' } } });
    expect(db.get(key)?.movedTo).toBeUndefined();
    if (destination === 'host') expect(fs.existsSync(driver.logins[0]!.ctx.dir)).toBe(false);
    else expect(remote.staged.size).toBe(0);
    expect(setNetworkBinding).not.toHaveBeenCalled();
  });

  it('具名 VM：七引擎临时登录仅登记选中实例，取消撤销浏览器目标和租约', async () => {
    const db = createMemoryDb(), root = createTempDir();
    openDbs.push(db); tempRoots.push(root);
    const driver = createDeferredDriver(db);
    const adapters = createFullAdapterDeps(root, db);
    const vmLifecycle = createTrackedVmLifecycle(createFakeVmHost().host);
    const vm = createBaseFacadeDeps(db, { vmLifecycle });
    const legacy = createBaseFacadeDeps(db);
    const guestDriver = createGuestDriver(db, 'b');
    const cases = vmMethods;
    for (const [kind] of cases) adapters[kind].beginLogin = driver.beginLogin;
    const facade = createAccountFacade({ ...legacy, guest: guestDriver.guest, forVm: id => {
      if (id !== 'b') throw new Error('实例不存在');
      return vm;
    }, adapterDeps: adapters });
    activeFacades.push(facade);
    const route = { place: 'vm', vmId: 'b', via: 'node', nodeId: 'same' } as const;
    const acquire = vi.spyOn(vmLifecycle, 'acquire');
    for (const [kind, method] of [['codex', 'chatgpt'], ['dsh', 'account']] as const) {
      const { flowId } = facade.startLogin({ kind, method, route });
      await waitFor(() => facade.getLogin(flowId)?.status === 'failed');
      expect(facade.getLogin(flowId)?.error).toContain('本机浏览器');
    }
    expect(acquire).not.toHaveBeenCalled();
    expect(driver.logins).toHaveLength(0);
    for (const [kind, method] of cases) {
      const input = { kind, method, route, ...(kind === 'pi' && { provider: 'anthropic' }), apiKey: kind === 'dsh' ? SYNTH_API_KEY : undefined };
      const declaration = guestEngines[kind];
      const put = declaration?.method(input).login === 'put';
      const gate = createManualDeferred<void>();
      if (put) guestDriver.gates.set('put', gate.promise);
      const { flowId } = facade.startLogin(input);
      await waitFor(() => put ? guestDriver.staged.size : facade.getLogin(flowId)?.waiting);
      const accountId = declaration ? [...guestDriver.staged.values()][0]!
        : driver.logins.find(l => l.ctx.flowId === flowId)!.ctx.accountId;
      const ref = { machine: 'local', type: ACCOUNT_KIND_ENGINE[kind], accountId };
      const target = vm.loginTargets.lookup(ref)!;
      expect(target.route).toEqual(route);
      expect(legacy.loginTargets.lookup(ref)).toBeUndefined();
      if (declaration) expect(target).toMatchObject({ guest: { kind, txId: [...guestDriver.staged.keys()][0] } });
      if (!put) expect(facade.getLogin(flowId)?.waiting?.openIn).toEqual(kind === 'dsh' ? null : { profile: `login-${ref.type}-${ref.accountId}` });
      const cancel = facade.cancelLogin(flowId);
      gate.resolve();
      await cancel;
      expect(target.lifetime.aborted).toBe(true);
      expect(guestDriver.staged.size).toBe(0);
      expect(vm.loginTargets.lookup(ref)).toBeUndefined();
      expect(vmLifecycle.activeLeases()).toBe(0);
    }
  });

  it('具名 VM：临时登录、核验和绑定仅使用选中实例，跨机须另开登录', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);
    const driver = createGuestDriver(db, 'b');
    const setNetworkBinding = vi.fn();
    const checkRoute = vi.fn(() => ({ ok: true as const }));
    const vm = createBaseFacadeDeps(db, { setNetworkBinding, checkRoute });
    const legacy = createBaseFacadeDeps(db, { setNetworkBinding: vi.fn() });
    const facade = createAccountFacade({
      guest: driver.guest,
      ...legacy, forVm: id => {
        if (id === 'b') return vm;
        if (id === 'legacy') return legacy;
        throw fault('CONFLICT', '指定虚拟机不存在');
      },
      adapterDeps: createFullAdapterDeps(root, db),
    });
    activeFacades.push(facade);
    const route = { place: 'vm', vmId: 'b', via: 'node', nodeId: 'n1' } as const;
    for (const bad of [{ ...route, vmId: undefined }, { ...route, vmId: 'missing' }, { ...route, via: 'unset' as const }])
      expect(() => facade.startLogin({ kind: 'claude', route: bad })).toThrow();
    const flow = facade.startLogin({ kind: 'claude', route });
    const d = await waitFor(() => driver.logins[0]);
    const ref = { machine: 'local', type: 'claude', accountId: d.accountId } as const;
    expect(vm.loginTargets.lookup(ref)?.route).toEqual(route);
    expect(legacy.loginTargets.lookup(ref)).toBeUndefined();
    expect(checkRoute).toHaveBeenCalledWith(route, expect.any(AbortSignal));
    d.finish();
    await waitFor(() => facade.getLogin(flow.flowId)?.status === 'done');
    expect(vm.loginTargets.lookup(ref)).toBeUndefined();
    expect(db.vmIdOf({ family: 'claude', id: ref.accountId })).toBe('b');
    expect(setNetworkBinding).toHaveBeenCalledWith(ref, route, expect.objectContaining({ permit: expect.anything() }));
    expect(legacy.setNetworkBinding).not.toHaveBeenCalled();
    const other = { ...route, vmId: 'legacy' };
    expect(() => facade.startLogin({ kind: 'claude', route: other, accountId: ref.accountId })).toThrow(/原位置/);
    await expect(facade.setRoute(ref.accountId, other, 'claude')).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
    expect(db.vmIdOf({ family: 'claude', id: ref.accountId })).toBe('b');
  });

  it('A7：VM 提交先写网络绑定再写库（绑定失败不写库）；写库后删暂存标记失败只记 warning 且保持 done', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const driver = createDeferredDriver(db);
    const remote = createGuestDriver(db);
    const order: string[] = [];
    let failBinding = true;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        vmLifecycle,
        guest: remote.guest,
        setNetworkBinding: async () => {
          order.push('binding');
          if (failBinding) throw new Error('网络绑定写入失败');
        },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const initialCount = db.snapshot().accounts.length;

    // 1. 网络绑定失败 → 不发布账号，流程失败并回滚客体暂存
    const f1 = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'FailBind' });
    const d1 = await waitFor(() => remote.logins[0]);
    remote.hooks.commit = () => { order.push('db'); };
    d1.finish();
    await waitFor(() => facade.getLogin(f1.flowId)?.status === 'failed');
    expect(order).toEqual(['binding']);
    expect(db.snapshot().accounts.length).toBe(initialCount);
    expect(remote.staged.size).toBe(0);
    expect(remote.committed.size).toBe(0);

    // 2. 网络绑定成功 → 先 binding 后 db；写库后若删暂存标记失败，保持 done + warning
    order.length = 0;
    failBinding = false;
    const success = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' } });
    (await waitFor(() => remote.logins[1])).finish();
    await waitFor(() => facade.getLogin(success.flowId)?.status === 'done');
    expect(order).toEqual(['binding', 'db']);
    order.length = 0;
    const f2 = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'WarnMarker' });
    const d2 = await waitFor(() => driver.logins[0]);
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EPERM: marker locked'), { code: 'EPERM' });
    });
    try {
      d2.resolve({
        dir: d2.ctx.dir,
        identityHash: sha('a7-2'),
        commitAccount: makeCommitAccount(db, 'claude', {
          onBeforeWrite: () => order.push('db'),
        }),
      });
      const done2 = await waitFor(() => {
        const v = facade.getLogin(f2.flowId);
        return v && v.status === 'done' ? v : null;
      });
      expect(order).toEqual(['db']);
      expect(done2.warning).toBeTruthy();
      expect(db.snapshot().accounts.length).toBe(initialCount + 2);
      expect(fs.existsSync(d2.ctx.dir)).toBe(true);
    } finally {
      unlinkSpy.mockRestore();
    }
    await vmLifecycle.shutdown();
  });

  it('A8：进入提交后取消/超时不破坏已提交状态，终态只发射一次，并发授权只提交一次', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const driver = createDeferredDriver(db);
    const remote = createGuestDriver(db);
    const events: LoginFlowEvent[] = [];
    let releaseBinding!: () => void;
    let bindingCalls = 0;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        vmLifecycle,
        guest: remote.guest,
        loginTimeoutMs: 120,
        onLoginEvent: ev => events.push(ev),
        setNetworkBinding: () => {
          bindingCalls += 1;
          return new Promise<void>(resolve => {
            releaseBinding = resolve;
          });
        },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    // 1. 提交中遭遇并发 cancelLogin → 等待提交完成后返回 done，且 done 只触发一次
    const f1 = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'Race1' });
    const d1 = await waitFor(() => remote.logins[0]);
    d1.finish();
    await waitFor(() => bindingCalls === 1);

    const cancelPromise = facade.cancelLogin(f1.flowId, '晚到的取消');
    // 给未加提交锁的错误实现足够时间抢先进入 failed 并删目录
    await new Promise(r => setTimeout(r, 30));
    expect(facade.getLogin(f1.flowId)?.status).not.toBe('failed');
    releaseBinding();
    const cancelRes = await cancelPromise;
    expect(cancelRes.status).toBe('done');
    const terminalEvents1 = events.filter(e => e.flowId === f1.flowId && (e.status === 'done' || e.status === 'failed'));
    expect(terminalEvents1.map(e => e.status)).toEqual(['done']);

    // VM 已通过首轮查重并等待写绑定，本机先提交同一身份；VM 必须回滚。
    const f2 = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' } });
    const d2 = await waitFor(() => remote.logins[1]);
    const identityHash = sha('uuid:concurrent');
    remote.login.profile = async () => ({ identityHash });
    d2.finish();
    await waitFor(() => bindingCalls === 2);
    const f3 = facade.startLogin({ kind: 'claude', route: { place: 'host' } });
    const d3 = await waitFor(() => driver.logins[0]);
    fs.writeFileSync(path.join(d3.ctx.dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'concurrent' } }));
    d3.resolve({ dir: d3.ctx.dir, identityHash, commitAccount: makeCommitAccount(db, 'claude') });
    await waitFor(() => facade.getLogin(f3.flowId)?.status === 'done');
    releaseBinding();
    await waitFor(() => facade.getLogin(f2.flowId)?.status === 'failed');
    expect(facade.getLogin(f2.flowId)?.code).toBe('ACCOUNT_ALREADY_AUTHORIZED');
    expect(db.byIdentity('claude', identityHash)).toEqual([{ family: 'claude', id: d3.ctx.accountId }]);
    expect(remote.staged.size).toBe(0);
    await vmLifecycle.shutdown();
  });

  it.each([['另一位置在前', ['vm', 'host']], ['同位置在前', ['host', 'vm']]] as const)('两处都有同一身份时按同位置的账号拒绝新增：%s', async (_name, places) => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);
    const hash = sha('both-places');
    places.forEach((place, i) => {
      const dir = path.join(root, 'claude', place, `dup${place}`);
      fs.mkdirSync(dir, { recursive: true });
      db.write([{ op: 'add', family: 'claude', place, vmId: place === 'vm' ? 'legacy' : undefined, account: { id: `dup${place}`, dir, label: place, createdAt: i + 1, identityHash: hash } }]);
    });
    const driver = createDeferredDriver(db);
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, { claude: { beginLogin: driver.beginLogin } }),
    });
    activeFacades.push(facade);
    const { flowId } = facade.startLogin({ kind: 'claude', route: { place: 'host' } });
    const d = await waitFor(() => driver.logins[0]);
    d.resolve({ dir: d.ctx.dir, identityHash: hash, commitAccount: makeCommitAccount(db, 'claude') });
    await waitFor(() => facade.getLogin(flowId)?.status === 'failed');
    expect(facade.getLogin(flowId)).toMatchObject({ status: 'failed', code: 'ACCOUNT_ALREADY_AUTHORIZED' });
  });

  it('本机授权不能抢占另一台虚拟机未确认的登录身份', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);
    const identityHash = sha('uuid:pending');
    const remote = createGuestDriver(db, 'vm-a');
    remote.hooks.commit = () => { throw new Error('disconnected'); };
    const tx = await remote.store.begin('pending', 'claude');
    await expect(tx.commit({ label: 'pending', identityHash })).rejects.toThrow('未确认');
    const driver = createDeferredDriver(db);
    const facade = createAccountFacade({ ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, { claude: { beginLogin: driver.beginLogin } }) });
    activeFacades.push(facade);
    const { flowId } = facade.startLogin({ kind: 'claude', route: { place: 'host' } });
    const d = await waitFor(() => driver.logins[0]);
    d.resolve({ dir: d.ctx.dir, identityHash, commitAccount: makeCommitAccount(db, 'claude') });
    await waitFor(() => facade.getLogin(flowId)?.status === 'failed');
    expect(facade.getLogin(flowId)?.error).toMatch(/vm-a.*未确认.*自动核对/);
    expect(db.byIdentity('claude', identityHash)).toEqual([]);
  });

  it('句柄已返回但尚无提示时仍在正常等待，成功后也不标记正在停止', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);
    const events: LoginFlowEvent[] = [];
    const driver = createDeferredDriver(db);
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, { onLoginEvent: event => events.push(event) }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: ctx => driver.beginLogin({ ...ctx, onWaiting() {} }) },
      }),
    });
    activeFacades.push(facade);
    const { flowId } = facade.startLogin({ kind: 'claude', route: { place: 'host' } });
    await waitFor(() => facade.getLogin(flowId)?.status === 'waiting');
    expect(facade.getLogin(flowId)?.waiting).toBeUndefined();
    expect(facade.getLogin(flowId)?.stopping).toBe(false);
    expect(facade.listLogins()).toMatchObject([{ stopping: false, hasWaitingPrompt: false }]);
    expect(events.at(-1)).toMatchObject({ status: 'waiting', stopping: false, hasWaitingPrompt: false });
    const d = driver.logins[0]!;
    d.resolve({ dir: d.ctx.dir, identityHash: sha('normal'), commitAccount: makeCommitAccount(db, 'claude') });
    await waitFor(() => facade.getLogin(flowId)?.status === 'done');
    expect(facade.getLogin(flowId)?.stopping).toBe(false);
    expect(events.at(-1)).toMatchObject({ status: 'done', stopping: false });
  });

  it.each(['取消', '超时'])('结束阶段立即撤掉提示但保留账号锁：%s', async mode => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);
    const events: LoginFlowEvent[] = [];
    const driver = createDeferredDriver(db);
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        loginTimeoutMs: mode === '超时' ? 200 : 5000,
        cleanupTimeoutMs: 2000,
        onLoginEvent: event => events.push(event),
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: async ctx => ({ ...await driver.beginLogin(ctx), cleanup: () => cleanup }) },
      }),
    });
    activeFacades.push(facade);
    const id = 'pending1';
    const identityHash = sha(id);
    const seed = (accountId: string, place: 'host' | 'vm') => {
      const dir = path.join(root, 'claude', place, accountId);
      fs.mkdirSync(dir, { recursive: true });
      db.write([{ op: 'add', family: 'claude', place, vmId: place === 'vm' ? 'legacy' : undefined, account: { id: accountId, dir, label: '', createdAt: 1, identityHash } }]);
    };
    seed(id, 'host');
    const relogin = () => facade.startLogin({ kind: 'claude', accountId: id, route: { place: 'host' } });
    const { flowId } = relogin();
    const d = await waitFor(() => driver.logins[0]);
    const status = 'waiting';
    await waitFor(() => facade.getLogin(flowId)?.status === status);
    expect(events.at(-1)).toMatchObject({ status, stopping: false, hasWaitingPrompt: true });
    expect(facade.getLogin(flowId)?.stopping).toBe(false);
    expect(facade.listLogins()).toMatchObject([{ stopping: false }]);
    const before = events.length;
    const finish = mode === '取消' ? facade.cancelLogin(flowId) : undefined;
    try {
      if (!finish) await waitFor(() => events.length > before);
      d.ctx.onWaiting({ authCode: 'optional', url: SYNTH_URL });
      const view = facade.getLogin(flowId)!;
      expect(view.status).toBe(status);
      expect(view.waiting).toBeUndefined();
      expect(view.error ?? null).toBeNull();
      expect(view.stopping).toBe(true);
      const cleared = { status, stopping: true, hasWaitingPrompt: false, updatedAt: view.updatedAt };
      expect(facade.listLogins()).toMatchObject([cleared]);
      expect(events.slice(before)).toMatchObject([{ ...cleared, error: null }]);
      expect(relogin).toThrow();
      await expect(facade.submitLoginCode(flowId, 'late')).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(facade.submitLoginAnswer(flowId, 'late')).rejects.toMatchObject({ code: 'CONFLICT' });

    } finally {
      release();
      await finish;
    }
    await waitFor(() => facade.getLogin(flowId)?.status === 'failed');
    const error = mode === '取消' ? '用户已取消登录' : '登录超时，已自动取消';
    expect(events.slice(before)).toMatchObject([
      { status, stopping: true, hasWaitingPrompt: false, error: null },
      { status: 'failed', stopping: false, hasWaitingPrompt: false, error },
    ]);
    expect(facade.getLogin(flowId)).toMatchObject({ stopping: false, error });
    expect(facade.listLogins()).toEqual([]);
  });

  it('A9：cancel/cleanup 超时不卡死，释放 VM 占用并保留带标记暂存目录留待启动清理', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const hangDriver = createDeferredDriver(db, { hangCancel: true });
    const remote = createGuestDriver(db);

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        vmLifecycle,
        guest: remote.guest,
        cleanupTimeoutMs: 60,
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: hangDriver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const remoteFlow = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' } });
    await waitFor(() => remote.logins[0]);
    remote.gates.set('stop', new Promise<void>(() => {}));
    const f = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'Hang' });
    const d = await waitFor(() => hangDriver.logins[0]);
    expect(vmLifecycle.activeLeases()).toBe(1);

    const startedAt = Date.now();
    const [res, remoteResult] = await Promise.all([facade.cancelLogin(f.flowId), facade.cancelLogin(remoteFlow.flowId)]);
    expect(remoteResult.status).toBe('failed');
    expect(remote.staged.size).toBe(0);
    const elapsed = Date.now() - startedAt;

    expect(res.status).toBe('failed');
    expect(elapsed).toBeLessThan(1500);
    // 虚拟机占用已释放
    expect(vmLifecycle.activeLeases()).toBe(0);
    // 确认不了进程已退出，保留带标记目录留待下次启动清理
    expect(fs.existsSync(d.ctx.dir)).toBe(true);
    expect(hasStagingMarker(d.ctx.dir)).toBe(true);
    expect(facade.activeStagingDirs().has(d.ctx.dir)).toBe(false);
    await vmLifecycle.shutdown();
  });

  it('A10：进入 need-vm / install-failed / restart / node-down / 重复授权被拒 时均立即释放 VM 占用，重试时重新申请', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('missing');
    vmCtrl.setInstallFail(true);
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host, { kind: 'wsl2', state: 'missing', needs: 'wsl' });
    const driver = createGuestDriver(db);
    let nodeOnline = false;

    const facade = createAccountFacade({
      guest: driver.guest,
      ...createBaseFacadeDeps(db, {
        vmLifecycle,
        checkRoute: route => {
          if (route.place === 'vm' && route.via === 'node' && !nodeOnline) {
            return { ok: false, code: 'node-down', reason: '节点离线' };
          }
          return { ok: true };
        },
      }),
      adapterDeps: createFullAdapterDeps(root, db),
    });
    activeFacades.push(facade);

    // 1. need-vm → 释放（0 占用）
    const f = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' }, label: 'LeaseTest' });
    await waitFor(() => facade.getLogin(f.flowId)?.status === 'need-vm');
    expect(vmLifecycle.activeLeases()).toBe(0);

    // 2. install-failed → 0 占用
    await facade.confirmInstallVm(f.flowId);
    await waitFor(() => facade.getLogin(f.flowId)?.status === 'install-failed');
    expect(vmLifecycle.activeLeases()).toBe(0);

    // 3. 安装成功但节点离线 → node-down 时立即释放占用（0 占用）
    vmCtrl.setInstallFail(false);
    await facade.confirmInstallVm(f.flowId);
    await waitFor(() => facade.getLogin(f.flowId)?.status === 'node-down');
    expect(vmLifecycle.activeLeases()).toBe(0);

    // 4. 节点恢复后 retryLogin → 重新申请占用，登录中持有 1 个占用
    nodeOnline = true;
    await facade.retryLogin(f.flowId);
    const d = await waitFor(() => driver.logins[0]);
    expect(vmLifecycle.activeLeases()).toBe(1);

    // 5. 重复授权被拒时释放占用（0 占用）
    const hostDir = path.join(root, 'claude', 'host', 'host01');
    fs.mkdirSync(hostDir, { recursive: true });
    fs.writeFileSync(path.join(hostDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'a10-dup' } }));
    const dupHash = sha('uuid:a10-dup');
    driver.login.profile = async () => ({ identityHash: dupHash });
    db.write([{ op: 'add', family: 'claude', place: 'host', account: { id: 'host01', dir: hostDir, label: 'H1', createdAt: 1, identityHash: dupHash } }]);
    d.finish();
    await waitFor(() => facade.getLogin(f.flowId)?.status === 'failed');
    expect(vmLifecycle.activeLeases()).toBe(0);

    expect(facade.getLogin(f.flowId)?.code).toBe('ACCOUNT_ALREADY_AUTHORIZED');
    expect(vmLifecycle.activeLeases()).toBe(0);

    // 6. restart 状态也保持 0 占用
    vmCtrl.setNeedInstall(true);
    vmCtrl.setNeedRestartAfterInstall(true);
    const fRestart = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'RestartTest' });
    await waitFor(() => facade.getLogin(fRestart.flowId)?.status === 'need-vm');
    await facade.confirmInstallVm(fRestart.flowId);
    await waitFor(() => facade.getLogin(fRestart.flowId)?.status === 'restart');
    expect(vmLifecycle.activeLeases()).toBe(0);
    await facade.cancelLogin(fRestart.flowId);

    await vmLifecycle.shutdown();
  });
});

describe('AccountFacade 数据库事务回滚与 moved_to 成环检测', () => {
  it('单事务失败整体回滚，resolveMovedTo 检测成环与失效指向报错', () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const d1 = path.join(root, 'a1');
    const d2 = path.join(root, 'a2');
    fs.mkdirSync(d1, { recursive: true });
    fs.mkdirSync(d2, { recursive: true });
    db.write([{ op: 'add', family: 'claude', place: 'host', account: { id: 'acc01', dir: d1, label: 'A1', createdAt: 1 } }]);

    expect(() =>
      db.write([
        { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'acc02', dir: d2, label: 'A2', createdAt: 2 } },
        { op: 'replaceMoved', from: { family: 'claude', id: 'missing1' }, to: { family: 'claude', id: 'acc02' }, at: 3 },
      ]),
    ).toThrow();
    expect(db.get({ family: 'claude', id: 'acc02' })).toBeUndefined();
    expect(db.get({ family: 'claude', id: 'acc01' })?.removedAt).toBeNull();

    db.write([{ op: 'remove', key: { family: 'claude', id: 'acc01' }, at: 10 }]);
    expect(() => db.resolveMovedTo({ family: 'claude', id: 'acc01' })).toThrow(/无迁移目标/);
  });
});

function createManualDeferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('AccountFacade 返工2（第 1–15 项）', () => {
  it('第 1 项：handle.done 返回后在 cleanup 挂起期间被取消，放行后绝不写库', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const cleanupGate = createManualDeferred<void>();
    const cleanupEntered = createManualDeferred<void>();
    const doneGate = createManualDeferred<AdapterLoginOutcome>();
    let commitCount = 0;

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, { cleanupTimeoutMs: 2000 }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            ctx.onWaiting({ url: SYNTH_URL, authCode: 'optional' });
            return {
              done: doneGate.promise,
              cancel: async () => {},
              cleanup: async () => {
                cleanupEntered.resolve();
                await cleanupGate.promise;
              },
            };
          },
        },
      }),
    });
    activeFacades.push(facade);

    const initialCount = db.snapshot().accounts.length;
    const flow = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'Item1' });
    await waitFor(() => facade.getLogin(flow.flowId)?.status === 'waiting');

    const stagedDir = [...facade.activeStagingDirs()][0]!;
    doneGate.resolve({
      canCompareIdentity: true, sameIdentity: () => false,
      dir: stagedDir,
      identityHash: sha('item1'),
      commitAccount: makeCommitAccount(db, 'claude', { onBeforeWrite: () => { commitCount += 1; } }),
    });

    // 等 runAttempt 进入登录后 cleanup 挂起点
    await cleanupEntered.promise;
    expect(facade.getLogin(flow.flowId)?.waiting).toBeUndefined();
    expect(facade.listLogins()).toMatchObject([{ flowId: flow.flowId, hasWaitingPrompt: false }]);
    const cancelP = facade.cancelLogin(flow.flowId, '取消于清理阶段');
    cleanupGate.resolve();
    const res = await cancelP;
    // 等 runAttempt 恢复后的微任务走完，确保被取消的流程不会在之后误入 finalizeCommit
    await new Promise(r => setTimeout(r, 20));

    expect(res.status).toBe('failed');
    expect(commitCount).toBe(0);
    expect(db.snapshot().accounts.length).toBe(initialCount);
  });


  it('第 3 项：登录成功后 cleanup 超时仍照常提交，并记录 warning 与日志', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const logs: string[] = [];
    const doneGate = createManualDeferred<AdapterLoginOutcome>();
    let capturedDir = '';

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        cleanupTimeoutMs: 40,
        log: msg => logs.push(msg),
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            capturedDir = ctx.dir;
            ctx.onWaiting({ url: SYNTH_URL, authCode: 'optional' });
            return {
              done: doneGate.promise,
              cancel: async () => {},
              cleanup: () => new Promise<void>(() => {}),
            };
          },
        },
      }),
    });
    activeFacades.push(facade);

    const flow = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'Item3' });
    await waitFor(() => facade.getLogin(flow.flowId)?.status === 'waiting');
    doneGate.resolve({
      canCompareIdentity: true, sameIdentity: () => false,
      dir: capturedDir,
      identityHash: sha('item3'),
      commitAccount: makeCommitAccount(db, 'claude'),
    });

    const done = await waitFor(() => {
      const v = facade.getLogin(flow.flowId);
      return v && v.status === 'done' ? v : null;
    });
    expect(done.warning).toMatch(/超时/);
    expect(logs.some(m => m.includes('post-login-cleanup-incomplete'))).toBe(true);
    expect(db.get({ family: 'claude', id: done.accountId! })).toBeTruthy();
  });

  it('第 4 项：cancel 抛错或超时后仍调用 cleanup，且确认不了进程结束时保留带标记暂存目录', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);

    // 4a：cancel 抛错
    let cleanupCallsA = 0;
    let dirA = '';
    const facadeA = createAccountFacade({
      ...createBaseFacadeDeps(db, { vmLifecycle, cleanupTimeoutMs: 50 }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            dirA = ctx.dir;
            ctx.onWaiting({ url: SYNTH_URL, authCode: 'optional' });
            return {
              done: new Promise<AdapterLoginOutcome>(() => {}),
              cancel: async () => { throw new Error('kill failed'); },
              cleanup: async () => { cleanupCallsA += 1; },
            };
          },
        },
      }),
    });
    activeFacades.push(facadeA);

    const fA = facadeA.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'Item4a' });
    await waitFor(() => facadeA.getLogin(fA.flowId)?.status === 'waiting');
    const rA = await facadeA.cancelLogin(fA.flowId);
    expect(rA.status).toBe('failed');
    expect(cleanupCallsA).toBe(1);
    expect(vmLifecycle.activeLeases()).toBe(0);
    expect(fs.existsSync(dirA)).toBe(true);
    expect(hasStagingMarker(dirA)).toBe(true);

    // 4b：cancel 超时挂住
    let cleanupCallsB = 0;
    let dirB = '';
    const facadeB = createAccountFacade({
      ...createBaseFacadeDeps(db, { vmLifecycle, cleanupTimeoutMs: 40 }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            dirB = ctx.dir;
            ctx.onWaiting({ url: SYNTH_URL, authCode: 'optional' });
            return {
              done: new Promise<AdapterLoginOutcome>(() => {}),
              cancel: () => new Promise<void>(() => {}),
              cleanup: async () => { cleanupCallsB += 1; },
            };
          },
        },
      }),
    });
    activeFacades.push(facadeB);

    const fB = facadeB.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'Item4b' });
    await waitFor(() => facadeB.getLogin(fB.flowId)?.status === 'waiting');
    const rB = await facadeB.cancelLogin(fB.flowId);
    expect(rB.status).toBe('failed');
    expect(cleanupCallsB).toBe(1);
    expect(vmLifecycle.activeLeases()).toBe(0);
    expect(fs.existsSync(dirB)).toBe(true);
    expect(hasStagingMarker(dirB)).toBe(true);
    await vmLifecycle.shutdown();
  });

  it('第 5 项：并发两次 updateLoginRoute 第二次被拒；旧尝试晚到的 lease 只释放自己不破坏新尝试', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    // 5a：并发两次 updateLoginRoute
    const driver = createDeferredDriver(db);
    const facadeA = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        checkRoute: route =>
          route.place === 'vm' && route.via === 'node'
            ? { ok: false, code: 'node-down', reason: '节点离线' }
            : { ok: true },
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facadeA);

    const fA = facadeA.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' }, label: 'Item5a' });
    await waitFor(() => facadeA.getLogin(fA.flowId)?.status === 'node-down');

    const p1 = facadeA.updateLoginRoute(fA.flowId, { place: 'host' });
    await expect(facadeA.updateLoginRoute(fA.flowId, { place: 'vm', vmId: 'legacy', via: 'direct' })).rejects.toThrow(/节点不可用/);
    await p1;
    await facadeA.cancelLogin(fA.flowId);

    // 5b：旧尝试在 acquire 挂起期间被取消，晚到返回后释放自己拿到的 lease
    const acquireGate = createManualDeferred<VmLease>();
    const acquireEntered = createManualDeferred<void>();
    let lateLeaseReleased = false;
    const fakeVmLifecycle: VmLifecycle = {
      async acquire() {
        acquireEntered.resolve();
        return acquireGate.promise;
      },
      status: () => ({ kind: 'wsl2', state: 'running' }),
      onStatus: () => () => {},
      policy: () => ({ resident: false, idleMinutes: 10 }),
      refreshPolicy: async () => {},
      setPolicy: async () => {},
      start: async () => {},
      stop: async () => {},
      beginShutdown: () => {},
      shutdown: async () => {},
      activeUses: () => 0,
    };
    const facadeB = createAccountFacade({
      ...createBaseFacadeDeps(db, { vmLifecycle: fakeVmLifecycle }),
      adapterDeps: createFullAdapterDeps(root, db),
    });
    activeFacades.push(facadeB);

    const fB = facadeB.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'Item5b' });
    await acquireEntered.promise;
    await facadeB.cancelLogin(fB.flowId);
    acquireGate.resolve({
      release() {
        lateLeaseReleased = true;
      },
    });
    await waitFor(() => lateLeaseReleased);
    expect(lateLeaseReleased).toBe(true);
  });

  it('第 6 项：activeStagingDirs 与 cleanupStagingDirs 在大小写不同路径下仍准确避让活跃目录', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const driver = createDeferredDriver(db);
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const f = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'Item6' });
    const d = await waitFor(() => driver.logins[0]);
    const hostRoot = path.join(root, 'claude', 'host');
    const dirName = path.basename(d.ctx.dir);

    // 直接传入 facade.activeStagingDirs()
    const res1 = cleanupStagingDirs({
      roots: [hostRoot],
      family: 'claude',
      db,
      activeDirs: facade.activeStagingDirs(),
    });
    expect(res1.cleaned).toEqual([]);
    expect(res1.skipped.some(s => s.name === dirName && s.reason === 'active-login')).toBe(true);
    expect(fs.existsSync(d.ctx.dir)).toBe(true);

    // 传入大小写反转的路径（模拟 Windows 盘符或目录名大小写差异）
    const flipped = d.ctx.dir.replace(/^[a-zA-Z]:/, m => (m === m.toUpperCase() ? m.toLowerCase() : m.toUpperCase()));
    const res2 = cleanupStagingDirs({
      roots: [hostRoot],
      family: 'claude',
      db,
      activeDirs: new Set([flipped]),
    });
    expect(res2.cleaned).toEqual([]);
    expect(res2.skipped.some(s => s.name === dirName && s.reason === 'active-login')).toBe(true);
    expect(fs.existsSync(d.ctx.dir)).toBe(true);

    await facade.cancelLogin(f.flowId);
  });

  it('第 7 项：dispose 等待挂起的 commitPromise 受 cleanupTimeoutMs 上限保护，超时返回且不删目录', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const logs: string[] = [];
    const driver = createDeferredDriver(db);
    const bindingEntered = createManualDeferred<void>();

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        cleanupTimeoutMs: 40,
        log: msg => logs.push(msg),
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });

    const f = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'Item7' });
    const d = await waitFor(() => driver.logins[0]);
    d.resolve({ dir: d.ctx.dir, identityHash: sha('item7'), commitAccount: makeCommitAccount(db, 'claude'),
      async swapCredentials() { bindingEntered.resolve(); await new Promise<void>(() => {}); } });
    await bindingEntered.promise;

    const startedAt = Date.now();
    await facade.dispose();
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(logs.some(m => m.includes('dispose-commit-timeout'))).toBe(true);
    expect(fs.existsSync(d.ctx.dir)).toBe(true);
    expect(hasStagingMarker(d.ctx.dir)).toBe(true);
    expect(facade.getLogin(f.flowId)?.status).toBe('failed');
  });

  it('第 8/9 项：并发重登、移除和换位置均被拒绝', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const driver = createDeferredDriver(db);
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: driver.beginLogin },
      }),
    });
    activeFacades.push(facade);

    const accDir = path.join(root, 'claude', 'host', 'acc89');
    fs.mkdirSync(accDir, { recursive: true });
    const idHash = sha('acc89-id');
    db.write([{ op: 'add', family: 'claude', place: 'host', account: { id: 'acc89', dir: accDir, label: 'A89', createdAt: 1, identityHash: idHash } }]);

    const { flowId: relocFlowId } = facade.startLogin({ kind: 'claude', accountId: 'acc89', route: { place: 'host' } });
    await waitFor(() => driver.logins[0]);

    // 第 8 项：再对同一账号发起重登，拒绝且可取到 LoginInProgressInfo
    let caught: unknown;
    try {
      facade.startLogin({ kind: 'claude', accountId: 'acc89', route: { place: 'host' } });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LoginInProgressFault);
    expect(getLoginInProgressInfo(caught)).toEqual({
      code: 'login-in-progress',
      flowId: relocFlowId,
      message: '该账号正在登录，请稍后重试',
    });

    // 第 9 项：previewRemove / remove / setRoute 均拒绝并带出进行中流程
    const preview = facade.previewRemove('acc89', 'claude');
    expect(preview.canRemove).toBe(false);
    expect(preview.reasons.some(r => r.includes(relocFlowId))).toBe(true);
    await expect(facade.remove('acc89', 'claude')).rejects.toThrow(new RegExp(relocFlowId));
    await expect(facade.setRoute('acc89', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude')).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
    await facade.cancelLogin(relocFlowId);
  });


  it('第 13 项：relogin 与 setRoute 恢复绝不回落到 rootDir；default 走 defaultAccountDir，非 default 缺 dir 报错', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const defaultHome = path.join(root, 'claude-real-default');
    fs.mkdirSync(defaultHome, { recursive: true });
    const inspectedDirs: string[] = [];
    const driver = createDeferredDriver(db);

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          defaultAccountDir: () => defaultHome,
          beginLogin: driver.beginLogin,
          inspectDir: async dir => {
            inspectedDirs.push(dir);
            return { loggedIn: true, identityHash: sha('def13') };
          },
        },
      }),
    });
    activeFacades.push(facade);

    db.setPlace({ family: 'claude', id: 'default' }, 'host');
    // 13a：重登 default 必须传入 defaultAccountDir，绝不是 rootDir('host')
    const fRelogin = facade.startLogin({ kind: 'claude', accountId: 'default', route: { place: 'host' } });
    const d = await waitFor(() => driver.logins[0]);
    expect(d.ctx.dir).toBe(defaultHome);
    expect(d.ctx.dir).not.toBe(path.join(root, 'claude', 'host'));
    await facade.cancelLogin(fRelogin.flowId);

    // 13b：换回本机检查隐藏 default 必须传入 defaultAccountDir
    const vmDir = path.join(root, 'claude', 'vm', 'vm13acc');
    fs.mkdirSync(vmDir, { recursive: true });
    db.write([
      { op: 'patch', key: { family: 'claude', id: 'default' }, patch: { identityHash: sha('def13') } },
      { op: 'add', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'vm13acc', dir: vmDir, label: 'V13', createdAt: 1, identityHash: sha('def13') } },
      { op: 'replaceMoved', from: { family: 'claude', id: 'default' }, to: { family: 'claude', id: 'vm13acc' }, at: 2, hideIdentity: sha('def13') },
    ]);
    await expect(facade.setRoute('vm13acc', { place: 'host' }, 'claude')).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
    expect(inspectedDirs).toEqual([]);

    // 13c：非默认账号 dir 为空时直接报错，绝不回落到 rootDir
    const brokenDir = path.join(root, 'claude', 'host', 'broken13');
    fs.mkdirSync(brokenDir, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'broken13', dir: brokenDir, label: 'B13', createdAt: 3 } },
    ]);
    // 模拟旧库脏行：构造缺少 dir 的快照
    const origSnap = db.snapshot.bind(db);
    const snapSpy = vi.spyOn(db, 'snapshot').mockImplementation(() => {
      const s = origSnap();
      return {
        ...s,
        accounts: s.accounts.map(a => (a.id === 'broken13' ? { ...a, dir: undefined as unknown as string } : a)),
      };
    });
    try {
      expect(() => facade.startLogin({ kind: 'claude', accountId: 'broken13', route: { place: 'host' } })).toThrow(/缺少目录路径/);
    } finally {
      snapSpy.mockRestore();
    }
  });

  it('第 14/15 项：VM 先写网络绑定后写库失败时，新账号清绑定、重登恢复原绑定', async () => {
    const db = createMemoryDb();
    openDbs.push(db);
    const root = createTempDir();
    tempRoots.push(root);

    const bindings = new Map<string, Route>();
    const cleared: AccountRef[] = [];
    const driver = createGuestDriver(db);
    const routeResolver = createDefaultRouteResolver(db, bindings);

    const facade = createAccountFacade({
      guest: driver.guest,
      ...createBaseFacadeDeps(db, {
        routeResolver,
        readNetworkBinding: rawBindingReader(bindings),
        setNetworkBinding: (ref, route) => {
          bindings.set(`${ref.type}:${ref.accountId}`, { ...route });
        },
        clearNetworkBinding: ref => {
          cleared.push(ref);
          bindings.delete(`${ref.type}:${ref.accountId}`);
        },
      }),
      adapterDeps: createFullAdapterDeps(root, db),
    });
    activeFacades.push(facade);

    // 15a：新账号写库失败 → 清除本次新写的网络绑定
    const fNew = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' }, label: 'RollbackNew' });
    const dNew = await waitFor(() => driver.logins[0]);
    vi.spyOn(db, 'prepareGuest').mockImplementationOnce(() => { throw new Error('sqlite busy'); });
    dNew.finish();
    await waitFor(() => facade.getLogin(fNew.flowId)?.status === 'failed');
    expect(cleared.some(r => r.accountId === dNew.accountId)).toBe(true);
    expect(bindings.has(`claude:${dNew.accountId}`)).toBe(false);

    // 15b：VM 重登改出口后写库失败 → 恢复原网络绑定
    const vmDir = path.join(root, 'claude', 'vm', 'vm15acc');
    fs.mkdirSync(vmDir, { recursive: true });
    db.write([{ op: 'add', directoryPlace: 'vm', family: 'claude', place: 'vm', vmId: 'legacy', account: { id: 'vm15acc', dir: vmDir, label: 'VM15', createdAt: 1 } }]);
    bindings.set('claude:vm15acc', { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' });

    const fRelogin = facade.startLogin({ kind: 'claude', accountId: 'vm15acc', route: { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' } });
    const dRelogin = await waitFor(() => driver.logins[1]);
    vi.spyOn(db, 'prepareGuest').mockImplementationOnce(() => { throw new Error('sqlite busy'); });
    dRelogin.finish();
    await waitFor(() => facade.getLogin(fRelogin.flowId)?.status === 'failed');
    expect(bindings.get('claude:vm15acc')).toEqual({ place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' });
  });
});


describe('AccountFacade 返工4（第 1–10 项）', () => {
  const activeFacades: AccountFacade[] = [];
  const tempRoots: string[] = [];
  const openDbs: AccountDatabase[] = [];

  afterEach(async () => {
    while (activeFacades.length > 0) {
      await activeFacades.pop()!.dispose();
    }
    while (openDbs.length > 0) {
      try { openDbs.pop()!.close(); } catch { /* ignore */ }
    }
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      if (dir.includes('cosyee-')) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });


  it('第 3 项：原始绑定读写与回滚（旧绑定不可读拒绝、恢复旧绑定不误清、写失败回滚、回滚失败明确提示）', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item3.sqlite'));
    openDbs.push(db);

    const bindings = new Map<string, Route>();
    let readOverride: ((ref: AccountRef) => RawNetworkBinding) | null = null;
    let failSetOnNext = false;
    let failRollback = false;
    let setCalls = 0;
    let clearCalls = 0;

    const network = createBaseFacadeDeps(db, {
        readNetworkBinding: ref => (readOverride ? readOverride(ref) : rawBindingReader(bindings)(ref)),
        setNetworkBinding: (ref, route) => {
          setCalls += 1;
          if (failSetOnNext) {
            failSetOnNext = false;
            // 模拟写一半已污染后抛错
            bindings.set(`${ref.type}:${ref.accountId}`, { ...route });
            throw new Error('disk full');
          }
          if (failRollback) {
            throw new Error('rollback io error');
          }
          bindings.set(`${ref.type}:${ref.accountId}`, { ...route });
        },
        clearNetworkBinding: ref => {
          clearCalls += 1;
          if (failRollback) throw new Error('clear io error');
          bindings.delete(`${ref.type}:${ref.accountId}`);
        },
    });
    const write = () => withNetworkBindingRollback(network, { machine: 'local', type: 'claude', accountId: 'vm03' },
      { place: 'vm', vmId: 'legacy', via: 'direct' }, () => {}, () => {});
    bindings.set('claude:vm03', { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n-old' });

    // 3a：readNetworkBinding 返回 unreadable → 直接拒绝，绝不写也不清空
    readOverride = () => ({ status: 'unreadable', reason: '配置文件损坏' });
    await expect(write()).rejects.toThrow(/不可读/);
    expect(setCalls).toBe(0);
    expect(clearCalls).toBe(0);
    expect(bindings.get('claude:vm03')).toEqual({ place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n-old' });
    readOverride = null;

    // 3b：setNetworkBinding 本身抛错 → 自动恢复原绑定 n-old，而非残留 direct 或清空
    failSetOnNext = true;
    await expect(write()).rejects.toThrow(/disk full/);
    expect(bindings.get('claude:vm03')).toEqual({ place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n-old' });
    expect(clearCalls).toBe(0);

    // 3c：回滚本身也失败 → 抛出含“网络出口未能恢复，请检查”的错误
    failSetOnNext = true;
    failRollback = true;
    await expect(write()).rejects.toThrow(/网络出口未能恢复，请检查/);
    failRollback = false;
  });

  it('第 5 项：登录结束清理超时后放弃或取消绝不删目录且不重复调 cleanup；迟到完成后才可删', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item5.sqlite'));
    openDbs.push(db);

    let cleanupCalls = 0;
    let releaseCleanup!: () => void;
    let cleanupPromise = new Promise<void>(r => { releaseCleanup = r; });

    const staged: string[] = [];
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, { cleanupTimeoutMs: 60 }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            staged.push(ctx.dir);
            let res!: (v: AdapterLoginOutcome) => void;
            const done = new Promise<AdapterLoginOutcome>(r => { res = r; });
            ctx.onWaiting({ url: SYNTH_URL, authCode: 'optional' });
            queueMicrotask(() => {
              res({
                canCompareIdentity: true,
                sameIdentity: id => db.get({ family: 'claude', id })?.identityHash === sha('id-5'),
                dir: ctx.dir,
                identityHash: sha('id-5'),
                commitAccount: makeCommitAccount(db, 'claude'),
              });
            });
            return {
              done,
              cancel() {},
              cleanup() {
                cleanupCalls += 1;
                return cleanupPromise;
              },
            };
          },
        },
      }),
    });
    activeFacades.push(facade);

    // 已有另一处同身份账号，登录失败自动清理。
    const hostExist = path.join(root, 'claude', 'host', 'exist5');
    fs.mkdirSync(hostExist, { recursive: true });
    db.write([
      { op: 'add', family: 'claude', place: 'host', account: { id: 'exist5', dir: hostExist, label: 'E5', createdAt: 1, identityHash: sha('id-5') } },
    ]);

    const flow = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'New5' });
    await waitFor(() => facade.getLogin(flow.flowId)?.status === 'failed');
    const stagedDir = staged[0]!;
    expect(stagedDir).toBeTruthy();
    expect(cleanupCalls).toBe(1);

    // cleanup 尚未完成时放弃 → 不得删目录，不得重复调用 cleanup，目录保留标记留给启动清理

    expect(cleanupCalls).toBe(1);
    expect(fs.existsSync(stagedDir)).toBe(true);
    expect(hasStagingMarker(stagedDir)).toBe(true);
    expect(facade.activeStagingDirs().size).toBe(0);

    // 迟到释放旧 cleanup 后，再开一个新流程，等待 cleanup 完成后再放弃 → 目录被安全删除
    releaseCleanup();
    cleanupPromise = Promise.resolve();
    const flow2 = facade.startLogin({ kind: 'claude', route: { place: 'host' }, label: 'New5b' });
    await waitFor(() => facade.getLogin(flow2.flowId)?.status === 'failed');
    const stagedDir2 = staged[1]!;
    expect(stagedDir2).toBeTruthy();

    expect(fs.existsSync(stagedDir2)).toBe(false);
  });

  it('第 6 项：dispose 幂等、拒绝所有新操作、超时后绝不写库且虚拟机占用归零', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item6.sqlite'));
    openDbs.push(db);

    const vmCtrl = createFakeVmHost('stopped');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host);
    const bindings = new Map<string, Route>();
    const driver = createGuestDriver(db);
    let releaseBinding!: () => void;
    let bindingEntered = false;
    const bindingGate = new Promise<void>(r => { releaseBinding = r; });

    const facade = createAccountFacade({
      guest: driver.guest,
      ...createBaseFacadeDeps(db, {
        vmLifecycle,
        cleanupTimeoutMs: 60,
        routeResolver: createDefaultRouteResolver(db, bindings),
        readNetworkBinding: rawBindingReader(bindings),
        setNetworkBinding: async (ref, route) => {
          bindingEntered = true;
          bindings.set(`${ref.type}:${ref.accountId}`, { ...route });
          await bindingGate;
        },
        clearNetworkBinding: ref => { bindings.delete(`${ref.type}:${ref.accountId}`); },
      }),
      adapterDeps: createFullAdapterDeps(root, db),
    });

    const f = facade.startLogin({ kind: 'claude', route: { place: 'vm', vmId: 'legacy', via: 'direct' }, label: 'Disp6' });
    const d = await waitFor(() => driver.logins[0]);
    d.finish();
    await waitFor(() => bindingEntered);

    // 重复调用 dispose 返回同一个 Promise
    const p1 = facade.dispose();
    const p2 = facade.dispose();
    expect(p1).toBe(p2);
    await p1;

    // dispose 返回后虚拟机占用必须归零
    expect(vmLifecycle.activeLeases()).toBe(0);

    // 关闭后拒绝所有变更入口
    expect(() => facade.startLogin({ kind: 'claude', route: { place: 'host' } })).toThrow(/关闭/);
    await expect(facade.setRoute('any', { place: 'host' }, 'claude')).rejects.toThrow(/关闭/);
    await expect(facade.submitLoginCode(f.flowId, '123')).rejects.toThrow(/关闭/);
    await expect(facade.submitLoginAnswer(f.flowId, 'x')).rejects.toThrow(/关闭/);
    await expect(facade.confirmInstallVm(f.flowId)).rejects.toThrow(/关闭/);
    await expect(facade.retryLogin(f.flowId)).rejects.toThrow(/关闭/);
    await expect(facade.updateLoginRoute(f.flowId, { place: 'host' })).rejects.toThrow(/关闭/);


    // 放行超时前挂住的 setNetworkBinding：醒来后严禁写库，客体暂存和绑定均已撤销
    releaseBinding();
    await new Promise(r => setTimeout(r, 40));
    expect(db.snapshot().accounts.find(a => a.id === d.accountId)).toBeUndefined();
    expect(bindings.has(`claude:${d.accountId}`)).toBe(false);
    expect(driver.staged.size).toBe(0);
    expect(driver.committed.size).toBe(0);
  });

  it('第 7 项：脱敏正反例表与事件/提示/抛错全链路脱敏', async () => {
    // 敏感样本必须被抹掉（先脱敏再截断，尾部敏感信息也不能漏出）
    const secrets = [
      { input: 'failed Bearer eyJabc123456.eyJdef123456.sig123456789', forbid: ['eyJabc', 'sig123'] },
      { input: 'header Basic dXNlcjpwYXNzMTIz', forbid: ['dXNlcjpwYXNzMTIz'] },
      { input: 'callback cosyee://auth/cb?code=XYZ999 and vscode://ext/cb?t=1', forbid: ['cosyee://', 'vscode://', 'XYZ999'] },
      { input: 'key sk-ant-secret12345678 ksk_abcd12345678 ghp_tok123456789 AIzaSyAbCdEfGhIjKlMnOpQr', forbid: ['sk-ant-', 'ksk_abcd', 'ghp_tok', 'AIzaSy'] },
      { input: '{"password":"my-secret","refresh_token":"rt-999","client_secret":"cs-888","cookie":"sid=abc"}', forbid: ['my-secret', 'rt-999', 'cs-888', 'sid=abc'] },
      { input: '读取 C:\\Users\\dane\\My Docs\\测试账号\\cred.json，权限不足', forbid: ['C:\\Users', 'dane', 'cred.json'] },
      { input: '打不开 C:\\Program Files (x86)\\张三, 备份\\cred.json', forbid: ['Program Files', '张三', '备份', 'cred.json'] },
      { input: '访问 \\\\wsl$\\Ubuntu\\home\\alice\\.claude\\a.json 失败', forbid: ['\\\\wsl$', 'alice', '.claude'] },
      { input: '读取 /home/alice/my dir/secret.txt 或 ~/private/key.pem 失败', forbid: ['/home/alice', '~/private', 'secret.txt', 'key.pem'] },
      { input: `${'a'.repeat(230)} Bearer tok_after_240_chars_secret`, forbid: ['tok_after_240'] },
    ];
    for (const s of secrets) {
      const out = sanitizeLoginMessage(s.input);
      for (const f of s.forbid) {
        expect(out).not.toContain(f);
      }
    }

    // 正常运维信息不得被误抹
    const normals = [
      '代理返回 HTTP 403，请检查节点',
      '区域 us-east-1 连接超时',
      '节点 日本节点-01 不可用',
      '上次同步于 2026-12-25，进度 1/2',
    ];
    for (const n of normals) {
      expect(sanitizeLoginMessage(n)).toBe(n);
    }

    // 全链路检查：waiting.prompt.title / waiting.progress 脱敏而保留 url/userCode；事件与列表不含敏感信息
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item7.sqlite'));
    openDbs.push(db);
    const events: LoginFlowEvent[] = [];

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, { onLoginEvent: e => events.push(e) }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            ctx.onWaiting({
              url: SYNTH_URL,
              authCode: 'optional',
              userCode: 'CODE-88',
              progress: '正在读取 C:\\Users\\dane\\secret\\token.json (Bearer tok_999999)',
              prompt: {
                id: 'p1',
                kind: 'text',
                message: '请输入 cosyee://cb?code=12345 的结果',
                placeholder: '不要泄露 user@example.com',
              },
            });
            return {
              done: new Promise<AdapterLoginOutcome>(() => {}),
              cancel() {},
            };
          },
        },
      }),
    });
    activeFacades.push(facade);

    const flow = facade.startLogin({ kind: 'claude', route: { place: 'host' } });
    const view = await waitFor(() => facade.getLogin(flow.flowId)?.status === 'waiting' ? facade.getLogin(flow.flowId) : null);
    expect(view.waiting?.url).toBe(SYNTH_URL);
    expect(view.waiting?.userCode).toBe('CODE-88');
    expect(view.waiting?.progress).not.toContain('dane');
    expect(view.waiting?.progress).not.toContain('tok_999999');
    expect(view.waiting?.prompt?.message).not.toContain('cosyee://');
    expect(view.waiting?.prompt?.placeholder).not.toContain('user@example.com');
    expect(JSON.stringify(events)).not.toContain('dane');
    expect(JSON.stringify(events)).not.toContain(SYNTH_URL);
  });


  it('第 10 项：能力表与七管理器真实约束核对（api 认证头与默认 baseUrl、kiro 方式与位置、claude 可选手动授权码）', async () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r4-item10.sqlite'));
    openDbs.push(db);

    const seenApiBaseUrls: Array<string | undefined> = [];
    const claudeDriver = createDeferredDriver(db);

    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: { beginLogin: claudeDriver.beginLogin },
        api: {
          beginLogin: async ctx => {
            seenApiBaseUrls.push(ctx.baseUrl);
            return {
              done: Promise.resolve({
                dir: ctx.dir,
                identityHash: null,
                canCompareIdentity: false, sameIdentity: () => false,
                commitAccount: makeCommitAccount(db, 'api'),
              }),
              cancel() {},
            };
          },
        },
      }),
    });
    activeFacades.push(facade);

    const caps = facade.capabilities();
    // api：authType 选项与 claude/accounts/index.ts saveApi 一致为 ['apiKey', 'authToken']
    const apiMethod = caps.api.loginMethods.find(m => m.id === 'apiKey')!;
    const authTypeField = apiMethod.fields.find(f => f.name === 'authType')!;
    expect(authTypeField.options?.map(o => o.value)).toEqual(['apiKey', 'authToken']);

    // api：省略 baseUrl 时适配器入口自动补齐为 ''（对应 saveApi(baseUrl='')）
    const apiFlow = facade.startLogin({ kind: 'api', route: { place: 'host' }, apiKey: 'sk-test-12345678' });
    await waitFor(() => facade.getLogin(apiFlow.flowId)?.status === 'done');
    expect(seenApiBaseUrls[0]).toBe('');

    // kiro：apiKey 仅支持 host；idc.region 非必填；builderId 带可选 region
    const kiroApi = caps.kiro.loginMethods.find(m => m.id === 'apiKey')!;
    expect(kiroApi.places).toEqual(['host']);
    const kiroIdc = caps.kiro.loginMethods.find(m => m.id === 'idc')!;
    expect(kiroIdc.fields.find(f => f.name === 'region')?.required).toBe(false);
    const kiroBuilder = caps.kiro.loginMethods.find(m => m.id === 'builderId')!;
    expect(kiroBuilder.fields.find(f => f.name === 'region')).toMatchObject({ name: 'region', required: false });

    expect(caps.claude.loginMethods[0]?.authCode).toBe('optional');
    const cFlow = facade.startLogin({ kind: 'claude', route: { place: 'host' } });
    const cLogin = await waitFor(() => claudeDriver.logins[0]);
    await facade.submitLoginCode(cFlow.flowId, 'OPTIONAL_CLAUDE_CODE');
    expect(cLogin.submittedCodes).toEqual(['OPTIONAL_CLAUDE_CODE']);
    await facade.cancelLogin(cFlow.flowId);
  });


});

describe('返工 5：独立复核必修项与补测', () => {
  const tempRoots: string[] = [];
  const openDbs: AccountDatabase[] = [];
  const activeFacades: AccountFacade[] = [];

  afterEach(async () => {
    while (activeFacades.length > 0) {
      const f = activeFacades.pop()!;
      await f.dispose().catch(() => {});
    }
    while (openDbs.length > 0) {
      try { openDbs.pop()!.close(); } catch { /* ignore */ }
    }
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  function makeGate() {
    let release!: () => void;
    const wait = new Promise<void>(r => { release = r; });
    return { wait, release };
  }

  function guestRig(vmId = 'legacy') {
    const db = createMemoryDb(), root = createTempDir();
    openDbs.push(db); tempRoots.push(root);
    vi.stubEnv('COSYEE_HOME', root);
    vi.stubEnv('COSYEE_ACCOUNTS_DIR', path.join(root, 'accounts'));
    const driver = createGuestDriver(db, vmId);
    const vmLifecycle = createTrackedVmLifecycle(createFakeVmHost('running').host);
    const bindings = new Map<string, Route>();
    const events: LoginFlowEvent[] = [];
    const bind = vi.fn(async (ref: AccountRef, route: Route) => {
      bindings.set(`${ref.type}:${ref.accountId}`, route);
      await driver.gates.get('bind');
    });
    const clear = vi.fn((ref: AccountRef) => { bindings.delete(`${ref.type}:${ref.accountId}`); });
    const deps = createBaseFacadeDeps(db, { vmLifecycle, guest: driver.guest, cleanupTimeoutMs: 50,
      loginTimeoutMs: 500, onLoginEvent: e => events.push(e), routeResolver: createDefaultRouteResolver(db, bindings),
      readNetworkBinding: async ref => { await driver.gates.get('read'); return rawBindingReader(bindings)(ref); },
      setNetworkBinding: bind, clearNetworkBinding: clear });
    const facade = createAccountFacade({ ...deps, adapterDeps: createFullAdapterDeps(root, db),
      forVm: id => { expect(id).toBe(vmId); return deps; } });
    activeFacades.push(facade);
    const route = { place: 'vm', vmId, via: 'node', nodeId: 'one' } as const;
    const start = (accountId?: string, kind: AccountKind = 'claude') => facade.startLogin({ kind, accountId, route,
      ...(kind === 'pi' && { provider: 'anthropic' }), method: vmMethods.find(([k]) => k === kind)?.[1] }).flowId;
    const terminal = (id: string) => waitFor(() => {
      const v = facade.getLogin(id);
      return v?.status === 'done' || v?.status === 'failed' ? v : null;
    });
    const released = () => {
      expect(vmLifecycle.activeLeases()).toBe(0);
      expect(driver.staged.size).toBe(0);
      expect(db.guestIntents(vmId)).toEqual([]);
    };
    return { ...driver, root, db, deps, vmLifecycle, route, facade, start, terminal, released, bind, clear, events, bindings };
  }

  it('登录发布中断不回滚已写入的线路，恢复发布后沿用', async () => {
    const r = guestRig();
    const flow = r.start();
    const { accountId, finish } = await waitFor(() => r.logins[0]);
    r.hooks.commit = () => { vi.spyOn(r.db, 'write').mockImplementationOnce(() => { throw Error('power loss'); }); };
    finish();
    expect((await r.terminal(flow)).error).toContain('未确认');
    expect(r.bindings.get(`claude:${accountId}`)).toEqual(r.route);
    expect(r.clear).not.toHaveBeenCalled();
    await r.store.recover();
    expect(r.db.get({ family: 'claude', id: accountId })?.guest?.generation).toBe(1);
    expect(r.bindings.get(`claude:${accountId}`)).toEqual(r.route);
    r.released();
  });

  it.each(['线路已删除', '线路已过期'])('%s 时管理视图仍带 VM，允许同机另选线路', async problem => {
    const r = guestRig();
    const flow = r.start();
    const { accountId, finish } = await waitFor(() => r.logins[0]);
    finish();
    expect((await r.terminal(flow)).status).toBe('done');
    vi.spyOn(r.deps.routeResolver, 'routeOf').mockImplementation(() => { throw fault('EGRESS_BLOCKED', problem); });
    expect(r.facade.get(accountId, 'claude')).toMatchObject({ routeProblem: problem,
      route: { place: 'vm', vmId: 'legacy', via: 'unset' } });
    const route = { ...r.route, nodeId: 'two' };
    const next = r.facade.startLogin({ kind: 'claude', accountId, route });
    (await waitFor(() => r.logins[1])).finish();
    expect((await r.terminal(next.flowId)).status).toBe('done');
    expect(r.bindings.get(`claude:${accountId}`)).toEqual(route);
    r.released();
  });

  it.each(['host', 'vm', 'unknown-vm'])('客体首次选机：%s 旧目录不导入，发布才迁移和清凭据', async source => {
    const r = guestRig('b');
    const key = { family: 'claude', id: 'oldroute' } as const;
    const dir = source === 'host' ? path.join(r.root, 'accounts', key.id)
      : path.join(r.root, 'engine-isolated', 'accounts', 'claude', key.id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '.credentials.json');
    fs.writeFileSync(file, 'synthetic');
    fs.writeFileSync(path.join(dir, 'session'), 'keep');
    r.db.write([{ op: 'add', family: key.family, directoryPlace: source === 'host' ? 'host' : 'vm',
      account: { id: key.id, dir, label: 'Legacy', createdAt: 1, identityHash: sha('guest') } }]);
    if (source === 'unknown-vm') r.db['db'].exec("UPDATE accounts SET place='vm' WHERE id='oldroute'");
    const before = r.db.get(key);
    for (const step of ['cancel', 'login-error', 'write-error', 'success']) {
      const index = r.logins.length;
      const result = await r.facade.setRoute(key.id, r.route, key.family);
      if (result.status !== 'login-started') throw new Error('expected fresh login');
      const id = result.flow.flowId;
      await waitFor(() => r.logins[index] || r.facade.getLogin(id)?.error);
      const proc = r.logins[index]!;
      expect(proc, r.facade.getLogin(id)?.error ?? '').toBeDefined();
      expect(proc.accountId).not.toBe(key.id);
      expect(r.facade.activeStagingDirs().size).toBe(0);
      expect(r.db.placeOf(key)).toBeNull();
      if (source === 'host') {
        await expect(r.facade.setRoute(key.id, { place: 'host' }, key.family)).rejects.toThrow(/正在/);
        await expect(r.facade.confirmInitialPlace(key.id, 'host', key.family)).rejects.toThrow(/正在/);
      }
      expect(r.db.readable(key)).toBeUndefined();
      if (step === 'write-error') vi.spyOn(r.db, 'prepareGuest').mockImplementationOnce(() => { throw Error('synthetic rollback'); });
      if (step === 'cancel') await r.facade.cancelLogin(id);
      else proc.finish(step === 'login-error' ? 1 : 0);
      const flow = await r.terminal(id);
      expect(r.operations).not.toContain('put');
      expect(fs.readFileSync(path.join(dir, 'session'), 'utf8')).toBe('keep');
      r.released();
      if (step !== 'success') {
        expect(flow.status).toBe('failed');
        if (step === 'cancel') expect(proc.stopped).toBe(true);
        else expect(flow.error).toContain(step === 'write-error' ? 'synthetic rollback' : '虚拟机登录失败');
        expect(r.db.get(key)).toEqual(before);
        expect(r.db.placeOf(key)).toBeNull();
        expect(r.db.readable(key)).toBeUndefined();
        expect(r.bind).toHaveBeenCalledTimes(step === 'write-error' ? 1 : 0);
        expect(r.clear).toHaveBeenCalledTimes(step === 'write-error' ? 1 : 0);
        expect(r.committed.size).toBe(0);
        expect(r.bindings.size).toBe(0);
        expect(fs.readFileSync(file, 'utf8')).toBe('synthetic');
      } else {
        expect(flow.status, flow.error ?? '').toBe('done');
        expect(r.db.get(key)?.movedTo).toBe(proc.accountId);
        expect(r.db.get({ ...key, id: proc.accountId })).toMatchObject({ dir: null, guest: { vmId: 'b', generation: 1 } });
        expect(fs.existsSync(file)).toBe(false);
        expect(r.bind).toHaveBeenCalledTimes(2);
        expect(r.clear).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('首次选机客体已提交但发布中断，恢复时才替换旧行并清凭据', async () => {
    const r = guestRig();
    const key = { family: 'claude', id: 'origin' } as const;
    const dir = path.join(r.root, 'accounts', key.id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '.credentials.json');
    fs.writeFileSync(file, 'synthetic');
    r.db.write([{ op: 'add', family: key.family, directoryPlace: 'host', account: { id: key.id, dir, label: '', createdAt: 1 } }]);
    const before = r.db.get(key)!;
    const tx = await r.store.begin('fresh', 'claude');
    vi.spyOn(r.db, 'write').mockImplementationOnce(() => { throw Error('power loss'); });
    await expect(tx.commit({ label: 'new', identityHash: sha('guest'), origin: { id: key.id, generation: before.generation } })).rejects.toThrow('未确认');
    expect(r.db.get(key)).toEqual(before);
    expect(fs.readFileSync(file, 'utf8')).toBe('synthetic');
    await r.store.recover();
    await r.store.recover();
    expect(r.db.get(key)?.movedTo).toBe('fresh');
    expect(r.db.get({ ...key, id: 'fresh' })?.guest?.generation).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
    r.released();
  });

  it('客体沙箱关闭阻塞：取消有界，关闭后才回滚暂存', async () => {
    const r = guestRig();
    const flowId = r.start();
    const { accountId } = await waitFor(() => r.logins[0]);
    const target = r.deps.loginTargets.lookup({ machine: 'local', type: 'claude', accountId })!;
    const gate = makeGate();
    target.guest!.closed = gate.wait;
    try {
      const cancel = r.facade.cancelLogin(flowId);
      await vi.waitFor(() => expect(r.facade.getLogin(flowId)?.status).toBe('failed'));
      await cancel;
      expect(r.operations).toEqual(['begin']);
      expect(r.vmLifecycle.activeLeases()).toBe(0);
    } finally { gate.release(); }
    await waitFor(() => r.operations.includes('rollback'));
    r.released();
  });

  const interactive = vmMethods.filter(([kind, method]) => {
    const engine = guestEngines[kind];
    return engine && engine.method({ kind, method, ...(kind === 'pi' && { provider: 'anthropic' }), route: { place: 'vm', vmId: 'legacy', via: 'direct' } }).login !== 'put';
  }).map(([kind]) => kind);
  describe.each(interactive)('客体账号 %s', kind => {
    it.each(['cancel', 'timeout', 'dispose', 'stop', 'write', 'binding', 'duplicate'])('客体重登 %s：回滚并保留原代次、绑定，释放占用', async step => {
      const r = guestRig();
      const first = r.start(undefined, kind);
      const { accountId, finish } = await waitFor(() => r.logins[0]);
      finish();
      expect((await r.terminal(first)).status).toBe('done');
      const key = { family: ACCOUNT_KIND_FAMILY[kind], id: accountId } as const;
      const before = r.db.get(key);
      expect(before).toMatchObject({ dir: null, guest: { engine: guestEngines[kind]!.engine, generation: 1 } });
      const receipt = r.committed.get(accountId);
      const id = r.start(step === 'duplicate' ? undefined : accountId, kind);
      const proc = await waitFor(() => r.logins[1]);
      if (step !== 'duplicate') {
        expect(() => r.start(accountId, kind)).toThrow();
        await expect(r.facade.remove(accountId, kind)).rejects.toThrow();
      }
      const gate = makeGate();
      if (step === 'stop') r.gates.set('stop', gate.wait);
      if (step === 'binding') r.bind.mockRejectedValueOnce(Error('synthetic bind'));
      if (step === 'write') vi.spyOn(r.db, 'prepareGuest').mockImplementationOnce(() => { throw Error('synthetic write'); });
      if (step === 'cancel' || step === 'stop') await r.facade.cancelLogin(id);
      else if (step === 'dispose') await r.facade.dispose();
      else if (step !== 'timeout') proc.finish();
      const flow = await r.terminal(id);
      gate.release();
      expect(flow.status).toBe('failed');
      if (step === 'duplicate') {
        expect(flow).toMatchObject({ code: 'ACCOUNT_ALREADY_AUTHORIZED', details: { accountId } });
        expect(r.bind).toHaveBeenCalledTimes(1);
      }
      if (['stop', 'cancel', 'timeout', 'dispose'].includes(step)) expect(proc.stopped).toBe(true);
      expect(r.db.get(key)).toEqual(before);
      expect(r.committed.get(accountId)).toEqual(receipt);
      expect(r.operations.at(-1)).toBe('rollback');
      expect([...r.bindings.values()]).toEqual([r.route]);
      r.released();
      if (step !== 'dispose') await r.facade.cancelLogin(r.start(accountId, kind));
    });
  });

  describe.each(['api', 'codex'] as const)('客体密钥 %s', kind => {
    it.each(['read', 'bind', 'commit'])('客体 API：%s 阶段取消，关闭超时仅回滚尚未提交的事务', async point => {
      const r = guestRig();
      const gate = makeGate();
      r.gates.set(point, gate.wait);
      const read = vi.spyOn(r.deps, 'readNetworkBinding');
      const { flowId } = r.facade.startLogin({ kind, method: kind === 'codex' ? 'apiKey' : undefined, apiKey: SYNTH_API_KEY, route: r.route });
      await waitFor(() => point === 'commit' ? r.operations.includes('commit') : point === 'bind' ? r.bind.mock.calls.length : read.mock.calls.length);
      expect(r.operations.slice(0, 2)).toEqual(['begin', 'put']);
      const cancel = r.facade.cancelLogin(flowId);
      await r.facade.dispose();
      gate.release();
      await cancel;
      const flow = await r.terminal(flowId);
      expect(flow.status).toBe(point === 'commit' ? 'done' : 'failed');
      expect(r.committed.size).toBe(point === 'commit' ? 1 : 0);
      expect(r.bindings.size).toBe(r.committed.size);
      expect(JSON.stringify(r.events)).not.toContain(SYNTH_API_KEY);
      r.released();
    });
  });

  function createReviewRig(opts: { cleanupTimeoutMs?: number } = {}) {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createFileDb(path.join(root, 'r5.sqlite'));
    openDbs.push(db);
    const bindings = new Map<string, Route>();
    const events: LoginFlowEvent[] = [];
    const driver = createDeferredDriver(db);
    const remote = createGuestDriver(db);
    const ctrl: {
      busy: string;
      expired: boolean;
      inspected: boolean;
      reads: number;
      writes: number;
      read: ReturnType<typeof makeGate> | null;
      bind: ReturnType<typeof makeGate> | null;
      acquire: ReturnType<typeof makeGate> | null;
      inspect: ReturnType<typeof makeGate> | null;
      clean: ReturnType<typeof makeGate> | null;
    } = {
      busy: '',
      expired: false,
      inspected: false,
      reads: 0,
      writes: 0,
      read: null,
      bind: null,
      acquire: null,
      inspect: null,
      clean: null,
    };

    const vmCtrl = createFakeVmHost('running');
    const vmLifecycle = createTrackedVmLifecycle(vmCtrl.host, { kind: 'wsl2', state: 'running' });
    const origAcquire = vmLifecycle.acquire.bind(vmLifecycle);
    vmLifecycle.acquire = async (...args) => {
      if (ctrl.acquire) await ctrl.acquire.wait;
      return origAcquire(...args);
    };

    const hash = sha('r5-identity');
    remote.login.profile = async () => ({ identityHash: hash });
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db, {
        vmLifecycle,
        guest: remote.guest,
        cleanupTimeoutMs: opts.cleanupTimeoutMs ?? 80,
        routeResolver: createDefaultRouteResolver(db, bindings),
        checkUsage: key => ({ ...makeDefaultUsage(), running: key.id === ctrl.busy ? 1 : 0 }),
        readNetworkBinding: async ref => {
          ctrl.reads += 1;
          if (ctrl.read) await ctrl.read.wait;
          return rawBindingReader(bindings)(ref);
        },
        setNetworkBinding: async (ref, r) => {
          ctrl.writes += 1;
          bindings.set(`${ref.type}:${ref.accountId}`, { ...r });
          if (ctrl.bind) await ctrl.bind.wait;
        },
        clearNetworkBinding: ref => { bindings.delete(`${ref.type}:${ref.accountId}`); },
        onLoginEvent: e => events.push(e),
      }),
      adapterDeps: createFullAdapterDeps(root, db, {
        claude: {
          beginLogin: async ctx => {
            const handle = await driver.beginLogin(ctx);
            return {
              ...handle,
              cleanup: () => ctrl.clean?.wait,
            };
          },
          inspectDir: async () => {
            ctrl.inspected = true;
            if (ctrl.inspect) await ctrl.inspect.wait;
            return { loggedIn: !ctrl.expired, identityHash: hash };
          },
        },
      }),
    });
    activeFacades.push(facade);

    const add = (id = 'orig', place: AccountPlace = 'host', identityHash: string | null = hash) => {
      const dir = path.join(root, 'claude', place, id);
      fs.mkdirSync(dir, { recursive: true });
      db.write([{
        op: 'add', directoryPlace: place,
        family: 'claude',
        place, vmId: place === 'vm' ? 'legacy' : undefined,
        account: { id, dir, label: id, createdAt: 1, ...(identityHash ? { identityHash } : {}) },
      }]);
      return dir;
    };

    const finish = (identityHash: string | null = hash) => {
      const d = driver.logins[0];
      d?.resolve({
        dir: d.ctx.dir,
        identityHash,
        commitAccount: makeCommitAccount(db, 'claude'),
      });
    };

    return { root, db, bindings, events, remote, driver, ctrl, vmLifecycle, facade, add, finish, hash };
  }

  const tick = () => new Promise<void>(r => setImmediate(r));


  for (const pt of ['read', 'bind'] as const) {
    it(`第 2 项：dispose 等待提交超时（卡在 ${pt}）时立即置为唯一 failed 终态，醒来不写库且仅回滚绑定`, async () => {
      const r = createReviewRig({ cleanupTimeoutMs: 60 });
      const vmDirect: Route = { place: 'vm', vmId: 'legacy', via: 'direct' };
      const flowId = r.facade.startLogin({ kind: 'claude', route: vmDirect }).flowId;
      await tick();
      const g = r.ctrl[pt] = makeGate();
      (await waitFor(() => r.remote.logins[0])).finish();
      await waitFor(() => pt === 'read' ? r.ctrl.reads : r.ctrl.writes);

      await r.facade.dispose();
      // dispose 返回那一刻必须已经进入 failed 终态、退出进行中列表、释放 VM 占用、发且只发一次终态事件
      expect(r.facade.getLogin(flowId)?.status).toBe('failed');
      expect(r.facade.listLogins()).toHaveLength(0);
      expect(r.vmLifecycle.activeLeases()).toBe(0);
      expect(r.events.filter(e => e.status === 'done' || e.status === 'failed')).toHaveLength(1);
      if (pt === 'read') {
        expect(r.bindings.size).toBe(0);
      }

      // 放行挂起的读/写绑定：醒来后严禁写库、不再发终态事件、已写绑定回滚为空、客体暂存已撤销
      g.release();
      await tick();
      await tick();
      expect(r.remote.staged.size).toBe(0);
      expect(r.db.snapshot().accounts.filter(a => a.dir || a.guest)).toHaveLength(0);
      expect(r.bindings.size).toBe(0);
      expect(r.vmLifecycle.activeLeases()).toBe(0);
      expect(r.db.guestIntents('legacy')).toEqual([]);
      expect(r.facade.getLogin(flowId)?.status).toBe('failed');
      expect(r.facade.listLogins()).toHaveLength(0);
      expect(r.events.filter(e => e.status === 'done' || e.status === 'failed')).toHaveLength(1);
    });
  }

  for (const pt of ['read', 'bind'] as const) {
    it(`第 3 项：关闭超时叠加提交中取消（卡在 ${pt}）时撤销客体暂存且不发布`, async () => {
      const r = createReviewRig({ cleanupTimeoutMs: 60 });
      const vmDirect: Route = { place: 'vm', vmId: 'legacy', via: 'direct' };
      const flowId = r.facade.startLogin({ kind: 'claude', route: vmDirect }).flowId;
      await tick();
      const g = r.ctrl[pt] = makeGate();
      (await waitFor(() => r.remote.logins[0])).finish();
      await waitFor(() => pt === 'read' ? r.ctrl.reads : r.ctrl.writes);

      const cancelP = r.facade.cancelLogin(flowId);
      await r.facade.dispose();
      g.release();
      await cancelP;
      await tick();

      expect(r.remote.staged.size).toBe(0);
      expect(r.remote.committed.size).toBe(0);
      expect(r.db.guestIntents('legacy')).toEqual([]);
      expect(r.facade.getLogin(flowId)?.status).toBe('failed');
      expect(r.events.filter(e => e.status === 'done' || e.status === 'failed')).toHaveLength(1);
    });
  }


  const reloginCommit = (db: AccountDatabase) => (params: { id: string; identityHash: string | null }) => {
    db.write([{ op: 'patch', key: { family: 'claude', id: params.id }, patch: { identityHash: params.identityHash } }]);
    return params.id;
  };

  it('返工 6：取得账号占用后抛错，不开放改出口', async () => {
    for (const issue of ['读取登录结果抛错', '名称不是文字'] as const) {
      const r = createReviewRig();
      r.add('orig', 'host');
      const host: Route = { place: 'host' };
      const vmNode: Route = { place: 'vm', vmId: 'legacy', via: 'node', nodeId: 'n1' };
      const { flowId } = r.facade.startLogin({
        kind: 'claude',
        route: host,
        accountId: 'orig',
        ...(issue === '名称不是文字' ? { label: 23 as unknown as string } : {}),
      });
      await waitFor(() => r.driver.logins[0]);
      const d = r.driver.logins[0]!;
      const commitAccount = reloginCommit(r.db);
      d.resolve(issue === '读取登录结果抛错'
        ? { get dir(): string { throw new Error('adapter read failure'); }, identityHash: r.hash, commitAccount }
        : { dir: d.ctx.dir, identityHash: r.hash, commitAccount });
      await waitFor(() => ['done', 'failed'].includes(r.facade.getLogin(flowId)?.status ?? ''));
      expect(r.facade.getLogin(flowId)?.status, issue).toBe(issue === '读取登录结果抛错' ? 'failed' : 'done');
      expect(r.vmLifecycle.activeLeases(), issue).toBe(0);
      await expect(r.facade.setRoute('orig', vmNode, 'claude'), issue).rejects.toMatchObject({ code: 'ACCOUNT_ROUTE_FIXED' });
    }
  });

  it('账号被登录、提交或运行占用时，移除与重登可稍后重试，结束后占用归还', async () => {
    const r = createReviewRig();
    r.add('other', 'vm');
    const route: Route = { place: 'vm', vmId: 'legacy', via: 'direct' };
    const relogin = async () => r.facade.startLogin({ kind: 'claude', route, accountId: 'other' });
    const expectBusy = async (stage: string) => {
      const errors: unknown[] = [];
      for (const act of [() => r.facade.remove('other', 'claude'), relogin]) {
        const err = await act().then(() => null, (e: unknown) => e);
        expect(err, stage).toMatchObject({ code: 'CONFLICT', error: { retryable: true } });
        errors.push(err);
      }
      return errors;
    };

    const { flowId } = await relogin();
    const d = await waitFor(() => r.remote.logins[0]);
    for (const err of await expectBusy('登录中')) expect(getLoginInProgressInfo(err)?.flowId).toBe(flowId);

    const gate = r.ctrl.bind = makeGate();
    d.finish();
    await waitFor(() => r.ctrl.writes === 1);
    await expectBusy('提交中');
    r.ctrl.bind = null;
    gate.release();
    await waitFor(() => r.facade.getLogin(flowId)?.status === 'done');

    r.ctrl.busy = 'other';
    await expectBusy('运行中');
    r.ctrl.busy = '';
    await r.facade.remove('other', 'claude');
    expect(r.vmLifecycle.activeLeases()).toBe(0);
  });

  it('写绑定失败，或读旧绑定时账号被移除，均不留下新绑定、账号记录和占用', async () => {
    const route: Route = { place: 'vm', vmId: 'legacy', via: 'direct' };
    const failed = createReviewRig();
    const add = failed.facade.startLogin({ kind: 'claude', route });
    const d = await waitFor(() => failed.remote.logins[0]);
    const wait = Promise.reject(new Error('bind failed'));
    wait.catch(() => {});
    failed.ctrl.bind = { wait, release() {} };
    d.finish();
    await waitFor(() => failed.facade.getLogin(add.flowId)?.status === 'failed');
    expect(failed.ctrl.writes).toBe(1);
    expect(failed.bindings.size).toBe(0);
    expect(failed.db.snapshot().accounts.filter(a => a.dir || a.guest)).toHaveLength(0);
    expect(failed.remote.staged.size).toBe(0);
    expect(failed.vmLifecycle.activeLeases()).toBe(0);

    const removed = createReviewRig();
    removed.add('gone', 'vm');
    removed.bindings.set('claude:gone', route);
    const again = removed.facade.startLogin({ kind: 'claude', route, accountId: 'gone' });
    const login = await waitFor(() => removed.remote.logins[0]);
    const gate = removed.ctrl.read = makeGate();
    login.finish();
    await waitFor(() => removed.ctrl.reads);
    removed.db.write([{ op: 'remove', key: { family: 'claude', id: 'gone' }, at: 5 }]);
    gate.release();
    await waitFor(() => removed.facade.getLogin(again.flowId)?.status === 'failed');
    expect(removed.ctrl.writes).toBe(0);
    expect(removed.vmLifecycle.activeLeases()).toBe(0);
  });

  it('随机交错：同一授权身份只保留一个有效账号，失败不改原账号，占用全部归还', async () => {
    const route: Route = { place: 'host' };
    for (let seed = 1; seed <= 24; seed += 1) {
      let state = seed * 7919;
      const pick = (n: number) => {
        state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
        return (state >>> 8) % n;
      };
      const r = createReviewRig({ cleanupTimeoutMs: 60 });
      const ids = ['p', 'q'].map(name => sha(`fuzz-${name}`));
      r.add('orig', 'host', ids[0]);
      r.bindings.set('claude:orig', route);
      const settled = new Set<number>();
      const pending: Promise<unknown>[] = [];
      const quiet = (p: Promise<unknown>) => { pending.push(p.catch(() => {})); };
      const live = () => r.db.snapshot().accounts.filter(a => a.dir && !a.removedAt);
      const verify = (step: string) => {
        const hashes = live().map(a => a.identityHash);
        expect(new Set(hashes).size, `seed=${seed} ${step}`).toBe(hashes.length);
        // 重登只能换回自己的身份
        const first = live().find(a => a.id === 'orig');
        if (first) expect(first.identityHash, `seed=${seed} ${step}`).toBe(ids[0]);
      };
      for (let step = 0; step < 14; step += 1) {
        const action = pick(7);
        const target = live()[pick(Math.max(1, live().length))]?.id;
        if (action <= 1) quiet((async () => r.facade.startLogin({ kind: 'claude', route }))());
        else if (action === 2 && target) quiet((async () => r.facade.startLogin({ kind: 'claude', route, accountId: target }))());
        else if (action === 3 && target) quiet(r.facade.remove(target, 'claude'));
        else if (action === 4 && target) quiet((async () => r.facade.setDisabled(target, pick(2) === 0, 'claude'))());
        else if (action === 5) {
          const flows = r.facade.listLogins();
          const flow = flows[pick(Math.max(1, flows.length))];
          if (flow) quiet(r.facade.cancelLogin(flow.flowId));
        } else {
          const i = r.driver.logins.findIndex((_, n) => !settled.has(n));
          const d = r.driver.logins[i];
          if (d) {
            settled.add(i);
            if (pick(5) === 0) d.reject(new Error('登录超时'));
            else d.resolve({ dir: d.ctx.dir, identityHash: ids[pick(2)]!,
              commitAccount: d.ctx.mode === 'relogin' ? reloginCommit(r.db) : makeCommitAccount(r.db, 'claude') });
          }
        }
        if (pick(2)) await tick();
        verify(`step=${step} action=${action}`);
      }
      await r.facade.dispose();
      await Promise.all(pending);
      verify('closed');
      expect(r.facade.listLogins(), `seed=${seed}`).toHaveLength(0);
      expect(r.vmLifecycle.activeLeases(), `seed=${seed}`).toBe(0);
    }
  });

  it('重登换凭据：换入途中同步写库，写库失败、没写库都恢复旧凭据，写库后收尾出错仍算成功', async () => {
    for (const step of ['成功', '写库失败', '没有写库', '收尾失败', '重复写库'] as const) {
      const r = createReviewRig();
      r.add('orig', 'host');
      const target = createTempDir();
      const fresh = createTempDir();
      tempRoots.push(target, fresh);
      fs.writeFileSync(path.join(target, 'auth.json'), 'old');
      fs.writeFileSync(path.join(fresh, 'auth.json'), 'new');
      const read = () => fs.readFileSync(path.join(target, 'auth.json'), 'utf8');
      const { flowId } = r.facade.startLogin({ kind: 'claude', route: { place: 'host' }, accountId: 'orig' });
      await waitFor(() => r.driver.logins[0]);
      const d = r.driver.logins[0]!;
      let commits = 0;
      let seen = '';
      d.resolve({
        dir: d.ctx.dir,
        identityHash: r.hash,
        commitAccount: params => {
          commits += 1;
          seen = read();
          if (step === '写库失败') throw new Error('sqlite busy');
          return reloginCommit(r.db)(params);
        },
        swapCredentials: async commit => {
          await replaceAuthFiles(fresh, target, ['auth.json'], 'auth.json', () => {
            if (step === '没有写库') throw new Error('未写库');
            commit();
            if (step === '重复写库') expect(commit).toThrow('不能重复');
          });
          if (step === '收尾失败') throw new Error('cleanup failed');
        },
      });
      await waitFor(() => ['done', 'failed'].includes(r.facade.getLogin(flowId)?.status ?? ''));
      const ok = step !== '写库失败' && step !== '没有写库';
      expect(r.facade.getLogin(flowId)?.status, step).toBe(ok ? 'done' : 'failed');
      expect(read(), step).toBe(ok ? 'new' : 'old');
      expect(commits, step).toBe(step === '没有写库' ? 0 : 1);
      if (commits) expect(seen, step).toBe('new');
      expect(r.facade.getLogin(flowId)?.warning ?? null, step).toBe(step === '收尾失败' ? '账号已保存，但登录凭据的收尾清理失败' : null);
      expect(r.vmLifecycle.activeLeases(), step).toBe(0);
    }
  });

  it('重登换凭据期间服务关闭超时：不写库并恢复旧凭据', async () => {
    const r = createReviewRig({ cleanupTimeoutMs: 60 });
    r.add('orig', 'host');
    const { flowId } = r.facade.startLogin({ kind: 'claude', route: { place: 'host' }, accountId: 'orig' });
    await waitFor(() => r.driver.logins[0]);
    const d = r.driver.logins[0]!;
    const gate = makeGate();
    let file = 'old';
    let commits = 0;
    d.resolve({
      dir: d.ctx.dir,
      identityHash: r.hash,
      commitAccount: () => { commits += 1; },
      swapCredentials: async commit => {
        file = 'new';
        await gate.wait;
        try { commit(); } catch (err) { file = 'old'; throw err; }
      },
    });
    await waitFor(() => file === 'new');
    await r.facade.dispose();
    gate.release();
    await waitFor(() => file === 'old');
    expect(commits).toBe(0);
    expect(r.facade.getLogin(flowId)?.status).toBe('failed');
  });


  it('第 5 项：脱敏截到整条消息末尾，覆盖路径/UNC/POSIX/~/协议/认证头/凭据键与跨行JSON，普通提示与登录/注册不误隐藏', async () => {
    const cases: Array<[string, string]> = [
      ['drive', 'C:\\space (x),a\\sample'],
      ['leaf', 'C:\\x\\abc,SENTINEL'],
      ['unc-bs', '\\\\host\\share (x)\\SENTINEL'],
      ['unc-fs', '//host/share (x)/SENTINEL'],
      ['posix', '打开 /etc/secret/SENTINEL 失败'],
      ['tilde', '读取 ~/private/SENTINEL 失败'],
      ['json-escaped', JSON.stringify({ password: 'hi"SENTINEL' })],
      ['json-escaped-quotes', 'body {\\"token\\":\\"hi\\"SENTINEL\\"}'],
      ['json-multiline-real', '{"password":"line1\nSENTINEL_LINE2\nSENTINEL_LINE3"}\n请稍后重试'],
      ['json-multiline-escaped', '{"password":"line1\\nSENTINEL_ESCAPED"}'],
      ['callback', 'cosyee://synthetic/?a=(x)&b=SENTINEL'],
      ['scheme', 'Bearer ABCD'],
      ['auth-header', '请求头 Authorization: SECRET_VAL'],
      ['email', '账号 user.name@example.com 异常'],
      ['prefix', '凭据 sk-ant-SENTINEL 或 ghp_SENTINEL'],
      ['kv-comma', '错误 token=abc,SENTINEL'],
      // 返工 6：复核逐个找到的漏网格式
      ['posix-single', '读取 /SENTINEL'],
      ['posix-han', '失败 /私有目录/SENTINEL'],
      ['posix-after-han', '读取/home/SENTINEL失败'],
      ['posix-after-han-any', '读取/data1/SENTINEL失败'],
      ['tilde-user', '读取 ~alice/SENTINEL'],
      ['env-home', '读取 $HOME/SENTINEL'],
      ['unc-han', '错误 \\\\主机\\文件\\SENTINEL'],
      ['json-quote-newline', '失败 {"token":"abc\\"z\nSENTINEL"}'],
      ['json-nested-newline', `错误 ${JSON.stringify(JSON.stringify({ token: 'a"b\nSENTINEL' })).replace('\\\\n', '\n')}`],
      ['long-scheme', '失败 veryveryveryverylongprotocol://host?a=SENTINEL'],
      ['plain-newline', '失败 token=abc\nSENTINEL'],
      ['fullwidth-colon', '失败 password：SENTINEL'],
      ['han-key', '失败 密码：SENTINEL'],
    ];
    for (const [name, sample] of cases) {
      const out = sanitizeLoginMessage(sample, '默认失败提示');
      expect(out, `case=${name}`).not.toMatch(/SENTINEL|sample|ABCD|SECRET_VAL|example\.com/);
    }

    // 整行被截断没有可读文字时回落到该操作的默认中文提示
    expect(sanitizeLoginMessage('C:\\space (x),sub\\SENTINEL', '切换运行位置或网络出口失败')).toBe(
      '切换运行位置或网络出口失败',
    );
    expect(sanitizeLoginMessage('Bearer ABCD', '登录失败')).toBe('登录失败');
    expect(sanitizeLoginMessage('{"password":"secret"}', '登录失败')).toBe('登录失败');

    // 前面有可读文字时保留前缀，之后整条都不再显示
    expect(sanitizeLoginMessage('读取 C:\\x\\abc,SENTINEL 失败', '登录失败')).toBe('读取 [已隐藏]');
    expect(sanitizeLoginMessage('第一行正常\n第二行 token=abc,SENTINEL\n第三行正常', '登录失败')).toBe(
      '第一行正常\n第二行 [已隐藏]',
    );

    // 反例：普通中文提示与含“/”的“登录/注册”不能被误隐藏
    const normals = [
      '虚拟机启动超时，请重试',
      '请先完成登录/注册后再试',
      '登录/注册 1/2 HTTP 403 虚拟机启动超时，请重试',
      '代理返回 HTTP 403，请检查节点',
      '区域 us-east-1 连接超时',
      '节点 日本节点-01 不可用',
      '上次同步于 2026-12-25，进度 1/2',
    ];
    for (const text of normals) {
      expect(sanitizeLoginMessage(text, '登录失败')).toBe(text);
    }

    // setRoute 抛错脱敏验证
    const r = createReviewRig();
    r.add('orig', 'vm');
    vi.spyOn(r.db, 'snapshot').mockImplementationOnce(() => {
      throw new Error('C:\\space (x),sub\\SENTINEL');
    });
    const err = await r.facade.setRoute('orig', { place: 'vm', vmId: 'legacy', via: 'direct' }, 'claude').catch(e => e);
    expect(err.code).toBe('INTERNAL');
    expect(err.message).not.toContain('SENTINEL');
  });

  it('第 6 项：七个管理器（八种账号类型）能力表逐类、逐登录方式、逐字段（含必填）全量对照', () => {
    const root = createTempDir();
    tempRoots.push(root);
    const db = createMemoryDb();
    openDbs.push(db);
    const facade = createAccountFacade({
      ...createBaseFacadeDeps(db),
      adapterDeps: createFullAdapterDeps(root, db),
    });
    activeFacades.push(facade);

    const caps = facade.capabilities();
    type ExpectedField = { name: string; type: string; required: boolean; options?: readonly string[] };
    type ExpectedMethod = {
      id: string;
      places: readonly AccountPlace[];
      needsApiKey?: boolean;
      fields: readonly ExpectedField[];
    };
    type ExpectedCap = {
      family: AccountFamily;
      places: readonly AccountPlace[];
      canMoveLocalDefault: boolean;
      supportsQuota: boolean;
      supportsRelogin: boolean;
      supportsTest: boolean;
      supportsModels: boolean;
      actions: readonly string[];
      loginMethods: readonly ExpectedMethod[];
    };

    const expected: Record<AccountKind, ExpectedCap> = {
      claude: {
        family: 'claude',
        places: ['host', 'vm'],
        canMoveLocalDefault: true,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['reset-probe', 'reset-probe-enabled'],
        loginMethods: [
          { id: 'oauth', places: ['host', 'vm'], fields: [{ name: 'label', type: 'text', required: false }] },
        ],
      },
      api: {
        family: 'claude',
        places: ['host', 'vm'],
        canMoveLocalDefault: false,
        supportsQuota: false,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['model-map', 'api-tag'],
        loginMethods: [
          {
            id: 'apiKey',
            places: ['host', 'vm'],
            needsApiKey: true,
            fields: [
              { name: 'apiKey', type: 'secret', required: true },
              { name: 'baseUrl', type: 'url', required: false },
              { name: 'authType', type: 'select', required: false, options: ['apiKey', 'authToken'] },
              { name: 'label', type: 'text', required: false },
              { name: 'tag', type: 'text', required: false },
              { name: 'models', type: 'json', required: false },
            ],
          },
        ],
      },
      kiro: {
        family: 'claude',
        places: ['host', 'vm'],
        canMoveLocalDefault: false,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['model-map', 'service-status', 'service-start', 'service-stop'],
        loginMethods: [
          { id: 'google', places: ['host', 'vm'], fields: [{ name: 'label', type: 'text', required: false }] },
          { id: 'github', places: ['host', 'vm'], fields: [{ name: 'label', type: 'text', required: false }] },
          {
            id: 'builderId',
            places: ['host', 'vm'],
            fields: [
              { name: 'region', type: 'text', required: false },
              { name: 'label', type: 'text', required: false },
            ],
          },
          {
            id: 'idc',
            places: ['host', 'vm'],
            fields: [
              { name: 'startUrl', type: 'url', required: true },
              { name: 'region', type: 'text', required: false },
              { name: 'label', type: 'text', required: false },
            ],
          },
          { id: 'kiroIde', places: ['host'], fields: [{ name: 'label', type: 'text', required: false }] },
          { id: 'kiroCli', places: ['host'], fields: [{ name: 'label', type: 'text', required: false }] },
          {
            id: 'apiKey',
            places: ['host'],
            needsApiKey: true,
            fields: [
              { name: 'apiKey', type: 'secret', required: true },
              { name: 'label', type: 'text', required: false },
            ],
          },
        ],
      },
      agy: {
        family: 'agy',
        places: ['host', 'vm'],
        canMoveLocalDefault: false,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['reset-probe', 'reset-probe-enabled'],
        loginMethods: [
          {
            id: 'oauth',
            places: ['host', 'vm'],
            fields: [{ name: 'label', type: 'text', required: false }],
          },
        ],
      },
      codex: {
        family: 'codex',
        places: ['host', 'vm'],
        canMoveLocalDefault: true,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['reset-probe', 'reset-probe-enabled'],
        loginMethods: [
          { id: 'chatgpt', places: ['host'], fields: [{ name: 'label', type: 'text', required: false }] },
          { id: 'deviceAuth', places: ['host', 'vm'], fields: [{ name: 'label', type: 'text', required: false }] },
          {
            id: 'apiKey',
            places: ['host', 'vm'],
            needsApiKey: true,
            fields: [
              { name: 'apiKey', type: 'secret', required: true },
              { name: 'label', type: 'text', required: false },
            ],
          },
        ],
      },
      pi: {
        family: 'pi',
        places: supportsVm('pi') ? ['host', 'vm'] : ['host'],
        canMoveLocalDefault: false,
        supportsQuota: false,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['manage-models', 'models-view'],
        loginMethods: [
          {
            id: 'oauth',
            places: supportsVm('pi') ? ['host', 'vm'] : ['host'],
            fields: [
              { name: 'provider', type: 'text', required: true },
              { name: 'label', type: 'text', required: false },
            ],
          },
          {
            id: 'apiKey',
            places: supportsVm('pi') ? ['host', 'vm'] : ['host'],
            needsApiKey: true,
            fields: [
              { name: 'provider', type: 'text', required: true },
              { name: 'apiKey', type: 'secret', required: true },
              { name: 'label', type: 'text', required: false },
            ],
          },
          {
            id: 'custom',
            places: supportsVm('pi') ? ['host', 'vm'] : ['host'],
            needsApiKey: true,
            fields: [
              { name: 'baseUrl', type: 'url', required: true },
              { name: 'apiKey', type: 'secret', required: true },
              { name: 'models', type: 'json', required: false },
              { name: 'label', type: 'text', required: false },
            ],
          },
        ],
      },
      codebuddy: {
        family: 'codebuddy',
        places: supportsVm('codebuddy') ? ['host', 'vm'] : ['host'],
        canMoveLocalDefault: false,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: ['create-main'],
        loginMethods: [
          { id: 'browser', places: supportsVm('codebuddy') ? ['host', 'vm'] : ['host'], fields: [{ name: 'label', type: 'text', required: false }] },
          { id: 'importLocal', places: ['host'], fields: [{ name: 'label', type: 'text', required: false }] },
        ],
      },
      dsh: {
        family: 'dsh',
        places: supportsVm('dsh') ? ['host', 'vm'] : ['host'],
        canMoveLocalDefault: false,
        supportsQuota: true,
        supportsRelogin: true,
        supportsTest: true,
        supportsModels: true,
        actions: [],
        loginMethods: [
          { id: 'account', places: ['host'], fields: [{ name: 'label', type: 'text', required: false }] },
          {
            id: 'apiKey',
            places: supportsVm('dsh') ? ['host', 'vm'] : ['host'],
            needsApiKey: true,
            fields: [
              { name: 'apiKey', type: 'secret', required: true },
              { name: 'baseUrl', type: 'url', required: false },
              { name: 'label', type: 'text', required: false },
            ],
          },
        ],
      },
    };

    expect(Object.keys(caps).sort()).toEqual([...ACCOUNT_KINDS].sort());
    for (const kind of ACCOUNT_KINDS) {
      const actual = caps[kind];
      for (const method of actual.loginMethods) {
        expect(method.authCode).toBe(kind === 'claude' ? 'optional' : kind === 'agy' ? 'required' : 'none');
      }
      const projected: ExpectedCap = {
        family: actual.family,
        places: actual.places,
        canMoveLocalDefault: actual.canMoveLocalDefault,
        supportsQuota: actual.supportsQuota,
        supportsRelogin: actual.supportsRelogin,
        supportsTest: actual.supportsTest,
        supportsModels: actual.supportsModels,
        actions: actual.actions.map(a => a.name),
        loginMethods: actual.loginMethods.map(m => ({
          id: m.id,
          places: m.places,
          ...(m.needsApiKey !== undefined ? { needsApiKey: m.needsApiKey } : {}),
          fields: m.fields.map(f => ({
            name: f.name,
            type: f.type,
            required: f.required,
            ...(f.options !== undefined ? { options: f.options.map(o => o.value) } : {}),
          })),
        })),
      };
      expect(projected, `kind=${kind}`).toEqual(expected[kind]);
    }
  });


});
