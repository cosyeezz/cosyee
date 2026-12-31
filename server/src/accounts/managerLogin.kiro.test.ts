import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { StateStore } from '../workspaces.js';
import { accountAuth, type AccountRequest } from '../vm/accountProtocol.js';
import { toBackendError } from '../engine/host/delegateBackend.js';
import { emptyFields } from './account-migration.js';
import { AccountDatabase } from './database.js';
import { Accounts } from './index.js';
import { hashEmail } from './fs.js';
import { guestProbe } from './guestEngines.js';
import { guestRuntimeSite, guestSessionRoot } from './guestSessions.js';
import { GuestStore, type GuestRequest } from './guestStore.js';
import { KirocliAccountSource } from './kirocli-env.js';
import { loginFacade } from './managerLoginTestHelper.js';

const family = 'claude', route = { place: 'vm', vmId: 'legacy', via: 'direct' } as const;
const email = 'example@synthetic.invalid', secret = 'KIRO_SENTINEL_8ebce5';
const key = (id: string) => ({ family, id } as const);
let close: () => Promise<void>;
afterEach(async () => { try { await close(); } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); } });

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-kiro-guest-'));
  vi.stubEnv('COSYEE_HOME', root);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'default'));
  const db = new AccountDatabase({ file: path.join(root, 'accounts.sqlite'), legacy: { raw: {}, sanitized: emptyFields(), groupsFile: null } });
  const row = (id: string) => db.get(key(id));
  const ops: AccountRequest[] = [], argv: string[][] = [];
  const logs = (['log', 'warn', 'error', 'info', 'debug'] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}));
  const state = { offline: false, lose: false, generation: 0, live: '', staged: '', code: 0, hold: false };
  const repo = new GuestStore(db, route.vmId, (async (req: AccountRequest, opts: { start: boolean }) => {
    expect(opts.start).toBe(false);
    ops.push(req);
    if (state.offline) return { ok: false, error: 'vm_not_running' };
    if (req.op === 'rollback') state.staged = '';
    if (req.op === 'commit') {
      state.live = state.staged; state.generation++;
      if (state.lose) { state.offline = true; return { ok: false, error: 'disconnected' }; }
    }
    return { ok: true, result: { state: 'committed', generation: state.generation, txGeneration: state.generation } };
  }) as unknown as GuestRequest);
  const profile = () => guestProbe('kiro', 'identity', async (cmd, args) => {
    argv.push([cmd, ...args]);
    const stdout = new PassThrough();
    const process = { env: {}, stdout, exitCode: 0 };
    runInNewContext(args[1]!, { process, require: (id: string) => ({
      'node:fs': { lstatSync: () => ({ isFile: () => true }) }, 'node:crypto': { createHash },
      'node:child_process': { execFileSync: (file: string, args: string[]) => {
        argv.push([file, ...args]); return JSON.stringify({ account: { email }, refreshToken: state.staged });
      } },
    })[id] });
    stdout.end();
    return { child: { stdout }, exited: new Promise(resolve => setImmediate(() => resolve({ code: process.exitCode }))) } as never;
  });
  const h = loginFacade('kiro', {} as never, db, {
    vmLifecycle: { acquire: async () => ({ release() {} }) } as never,
    guest: { store: () => repo, login: () => ({ profile, page: () => ({ url: 'synthetic', end: async () => {} }),
      start: async (_id, _signal, args) => {
        argv.push(args!);
        const stdout = new PassThrough(), stderr = new PassThrough();
        let finish!: (result: { code: number }) => void;
        const exited = new Promise(resolve => { finish = resolve; });
        setImmediate(() => {
          state.staged = secret + state.generation;
          stderr.end(state.staged + '\n'); stdout.end('Open this URL: https://synthetic.invalid/\nCode: TEST-TEST\n');
          if (!state.hold) finish({ code: state.code });
        });
        return { child: { stdout, stderr }, exited, stop: async () => finish({ code: 1 }) } as never;
      },
    }) },
  });
  const store = Object.create(StateStore.prototype, { accountDb: { value: db }, state: { value: { accounts: { sessions: {}, list: [] } } } }) as StateStore;
  const accounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged() {}, guestStatus: async () => {
    if (state.offline) throw new Error('虚拟机未运行');
    return profile();
  }, vmTestKiro: async () => ({ ok: false, model: '', ms: 0, error: '虚拟机未运行' }) });
  close = async () => {
    accounts.dispose(); await h.facade.dispose(); db.close();
    if (path.dirname(root) !== os.tmpdir() || !path.basename(root).startsWith('cosyee-kiro-guest-')) throw new Error('临时路径错误');
    fs.rmSync(root, { recursive: true, force: true });
  };
  function scan() {
    expect(JSON.stringify([argv, ops, logs.map(s => s.mock.calls), db.snapshot(), db.guestIntents(route.vmId)])).not.toContain(secret);
    for (const name of fs.readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      const file = path.join(root, name);
      if (fs.lstatSync(file).isFile()) expect(fs.readFileSync(file).includes(secret), name).toBe(false);
    }
  }
  const start = (accountId?: string) => h.start({ route, accountId, method: 'github' });
  return { ...h, start, db, repo, row, state, ops, scan, accounts, argv };
}

it('客体只返回摘要，文件、SQL/WAL、日志、命令行无凭据；运行只挂会话目录', async () => {
  const h = setup(), id = (await h.wait(h.start(), 'done')).accountId!;
  expect(h.state.live).toBe(secret + '0');
  expect(h.row(id)).toMatchObject({ dir: null, identityHash: hashEmail(email), api: { kind: 'kiro', kiroMethod: 'github' } });
  expect(h.argv).toContainEqual(['/cli/bin/kiro-cli', 'whoami', '--format', 'json']);
  expect(h.accounts.listKiroAccounts()).toEqual([]);
  const source = new KirocliAccountSource({ listKiroAccounts: () => h.accounts.listKiroAccounts(true), placeOf: () => 'vm',
    readApi: () => { throw Error(); }, credentialState: () => { throw Error(); } });
  const ref = source.accountFor(id)!.guest!;
  expect(source.check(id).usable).toBe(true);
  const site = await guestRuntimeSite('kirocli', id, ref, false, true);
  expect(site).toMatchObject({ auth: 'cli', guestAccount: { engine: 'kiro', accountId: id }, env: { KIRO_TEST_DB_PATH: '/home/self/.kiro/data.sqlite3' } });
  expect(site.mounts).toEqual(['sessions', 'session-index', 'cosyee-session-prompts'].map(name => ({ guest: site.home + '/' + name, host: path.join(guestSessionRoot(ref), name), create: true, mode: 'rw' })));
  await expect(guestRuntimeSite('kirocli', id, ref, false, false)).rejects.toThrow();
  expect(h.accounts.validateTarget(id).ok).toBe(false);
  const error = toBackendError({ code: 'AUTH_REQUIRED', message: secret }, 'kirocli', { accountId: id, isVmKiro: () => true });
  expect(error.message).toContain('管理界面重新登录'); expect(error.message).not.toContain(secret);
  h.scan();
});

it('取消和登录失败都不换旧代次', async () => {
  const h = setup(), id = (await h.wait(h.start(), 'done')).accountId!;
  h.state.hold = true;
  const flow = h.start(id); await h.wait(flow, 'waiting'); await h.facade.cancelLogin(flow); await h.wait(flow, 'failed');
  h.state.hold = false; h.state.code = 1;
  const failed = await h.wait(h.start(id), 'failed'); expect(failed.error).not.toContain(secret);
  expect(h.ops.filter(r => r.op === 'rollback')).toHaveLength(2);
  expect(h.state.live).toBe(secret + '0'); expect(h.row(id)?.guest?.generation).toBe(1); h.scan();
});

it('丢回执后按提交代次恢复；离线保留样本、删除意图，不开机', async () => {
  const h = setup(); h.state.lose = true;
  await h.wait(h.start(), 'failed');
  const [intent] = h.db.guestIntents(route.vmId), id = intent!.accountId;
  expect(h.row(id)).toBeUndefined(); h.scan();
  h.state.offline = false; await h.repo.recover();
  const before = h.row(id)!; expect(before.guest?.generation).toBe(1);
  h.state.offline = true;
  expect(await h.accounts.observeStatus(id, before.generation, new AbortController().signal)).toBe(false);
  expect(await h.accounts.testAccount(id)).toMatchObject({ error: '虚拟机未运行' });
  expect(h.row(id)?.observation).toEqual(before.observation);
  h.db.write([{ op: 'remove', key: key(id), at: Date.now() }]);
  await expect(h.repo.recover()).rejects.toThrow('虚拟机未运行');
  expect(h.db.guestIntents(route.vmId)).toMatchObject([{ accountId: id, engine: 'kiro', operation: 'purge' }]);
  h.scan();
});

it.each(['host', 'vm'] as const)('同身份与 %s 冲突，拒绝发布', async place => {
  const h = setup();
  if (place === 'host') h.db.write([{ op: 'add', family, place, directoryPlace: place, api: { kind: 'kiro', kiroMethod: 'github' },
    account: { id: 'existing', dir: path.join(process.env.COSYEE_HOME!, 'accounts', 'existing'), label: 'host', createdAt: 1, identityHash: hashEmail(email)! } }]);
  else {
    const txId = '00112233-4455-4677-8899-123456789abc';
    h.db.reserveGuest({ operation: 'login', engine: 'kiro', accountId: 'existing', vmId: 'other', txId });
    h.db.prepareGuest(txId, { label: 'other', identityHash: hashEmail(email)!, api: { kind: 'kiro', kiroMethod: 'google' } });
    h.db.write([{ op: 'publishGuest', txId, generation: 1 }]);
  }
  expect((await h.wait(h.start(), 'failed')).code).toBe('ACCOUNT_ALREADY_AUTHORIZED');
  expect(h.state.generation).toBe(0); h.scan();
});

it('旧目录拒绝运行，不导入；重登发布后仅清单文件被删除', async () => {
  const h = setup(), id = 'legacy01', dir = guestSessionRoot({ engine: 'kiro', accountId: id });
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  const session = path.join(dir, 'sessions', 'session'); fs.writeFileSync(session, 'old');
  for (const name of accountAuth.kiro.files) fs.writeFileSync(path.join(dir, name), 'old-credential');
  h.db.write([{ op: 'add', family, place: 'vm', vmId: route.vmId, directoryPlace: 'vm', api: { kind: 'kiro', kiroMethod: 'github' },
    account: { id, dir, label: 'legacy', createdAt: 1 } }]);
  await expect(h.accounts.testAccount(id)).rejects.toThrow('重新登录');
  expect(h.accounts.listKiroAccounts(true)).toEqual([]);
  h.state.code = 1; await h.wait(h.start(id), 'failed');
  expect(fs.existsSync(path.join(dir, 'data.sqlite3'))).toBe(true);
  h.state.code = 0; await h.wait(h.start(id), 'done');
  expect(h.ops.some(r => r.op === 'import')).toBe(false);
  expect(fs.readdirSync(dir)).toEqual(['sessions']); expect(fs.readFileSync(session, 'utf8')).toBe('old'); h.scan();
});
