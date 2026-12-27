import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loginFacade } from '../../../accounts/managerLoginTestHelper.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeBuddyAccountEntry } from '@cosyee/shared';
import { CodeBuddyAccounts } from '../../../accounts/codebuddy.js';
import type { CodeBuddyQuota } from './requestUsage.js';
import { StateStore } from '../../../workspaces.js';
import { FakeCli, turn } from '../acp/fake.js';
import { locateCodeBuddy } from '../../host/cliFiles.js';
import { createCodeBuddyHost, type CodeBuddyHostOptions } from './host.js';
import { createCodeBuddyAdapter } from './index.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'cosyee-cb-host-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const entry = (id: string, o: Partial<CodeBuddyAccountEntry> = {}): CodeBuddyAccountEntry =>
  ({ id, label: '', plan: null, loggedIn: true, active: false, isDefault: false, running: 0, ...o });

function setup(rows: CodeBuddyAccountEntry[], o: Partial<CodeBuddyHostOptions> = {}, missing: string[] = []) {
  const list = vi.fn(() => ({ installed: true, list: rows }) as never);
  const noteQuota = vi.fn();
  const accountFor = vi.fn((id: string) => missing.includes(id) ? null : { id, generation: 1, dir });
  const host = createCodeBuddyHost({ locate: locateCodeBuddy, machine: 'local', accounts: { list, noteQuota, accountFor }, ...o });
  return { host, list, noteQuota };
}

it('账号状态与旧服务一致，只读本地不探测', async () => {
  const { host, list } = setup([
    entry('a', { label: '甲', active: true }), entry('b', { nickname: '乙', loggedIn: false }),
    entry('c', { disabled: true }), entry('d', { loggedIn: null }), entry('e'),
  ], {}, ['c', 'e']);
  const rows = await host.accounts();
  expect(rows.map(a => [a.id, a.label, a.state, a.isDefault, a.home])).toEqual([
    ['a', '甲', 'ready', true, dir], ['b', '乙', 'auth-required', false, dir],
    ['c', 'c', 'disabled', false, ''], ['d', 'd', 'unknown', false, dir],
    // 已登录但旧服务不给目录：正在登录或凭据与账号不符
    ['e', 'e', 'auth-required', false, ''],
  ]);
  expect(list.mock.calls).toEqual([[{ probe: false }]]);
});

it('停用账号不能启动，默认账号可用，未接登录时不声明登录', async () => {
  const { host } = setup([entry('a', { active: true }), entry('c', { disabled: true })], {}, ['c']);
  const engine = createCodeBuddyAdapter(host);
  await expect(engine.site('c', 'host')).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  expect((await engine.site('a', 'host')).home).toBe(dir);
  expect(await engine.defaultAccount({ preferDelegate: true })).toBe('a');
  expect(engine.capabilities.some(c => c.id === 'login')).toBe(false);
  expect(engine.capabilities.some(c => c.id === 'quota')).toBe(true);
});

it('额度读观测值，驱动报来的额度带代次写回旧服务，缺失代次只记历史不写当前额度', async () => {
  const history: Array<{ id: string; q: CodeBuddyQuota }> = [];
  const { host, noteQuota } = setup([
    entry('a', { quota: [{ model: 'm1', percent: 40, resetAt: 9, at: 1 }, { model: 'm2', percent: 5, resetAt: null, at: 1 }] }),
    entry('b'),
  ], { recordQuotaHistory: (id, q) => history.push({ id, q }) });
  const ref = (accountId: string) => ({ machine: 'local', type: 'codebuddy', accountId });
  expect(await host.quota!(ref('a'))).toEqual([
    { id: 'm1', label: 'm1', usedPercent: 40, resetsAt: 9 }, { id: 'm2', label: 'm2', usedPercent: 5 }]);
  expect(await host.quota!(ref('b'))).toBeNull();
  const engine = createCodeBuddyAdapter(host);
  expect(await engine.hostCall!('accountGeneration', {}, { accountId: 'a' })).toBe(1);
  await engine.hostCall!('observeQuota', { window: { id: 'm1', label: 'm1', usedPercent: 41, resetsAt: 10 }, generation: 1 }, { accountId: 'a' } as never);
  host.observeQuota!(ref('a'), { id: 'm2', label: 'm2', usedPercent: 6 }, 1);
  // 缺失代次：只记历史，不写当前额度
  host.observeQuota!(ref('a'), { id: 'm2', label: 'm2', usedPercent: 8 });
  host.observeQuota!(ref('a'), { id: 'm3', label: 'm3', usedPercent: null }, 1);
  expect(noteQuota.mock.calls).toEqual([
    ['a', { model: 'm1', percent: 41, resetAt: 10 }, 1], ['a', { model: 'm2', percent: 6, resetAt: null }, 1]]);
  expect(history).toEqual([
    { id: 'a', q: { model: 'm1', percent: 41, resetAt: 10 } },
    { id: 'a', q: { model: 'm2', percent: 6, resetAt: null } },
    { id: 'a', q: { model: 'm2', percent: 8, resetAt: null } },
  ]);
});

it('定位：脚本用 Node 启动，.cmd 交给宿主包装，指定的文件不存在时返回空', () => {
  const js = path.join(dir, 'codebuddy.js');
  const cmd = path.join(dir, 'codebuddy.cmd');
  writeFileSync(js, '');
  writeFileSync(cmd, '');
  expect(locateCodeBuddy({ COSYEE_CODEBUDDY: js })).toEqual({ command: expect.stringMatching(/node(\.exe)?$/i), args: [js] });
  expect(locateCodeBuddy({ COSYEE_CODEBUDDY: cmd })).toEqual({ command: cmd });
  expect(locateCodeBuddy({ COSYEE_CODEBUDDY: path.join(dir, 'none.exe') })).toBeUndefined();
});

it('旧会话、账号变化和沙箱安装由宿主注入', async () => {
  const off = () => {};
  const watch = vi.fn(() => off);
  const { host } = setup([entry('a')], { watch, legacy: id => id === 's' ? { accountId: 'a', cwd: dir, nativeId: 's' } : null });
  const engine = createCodeBuddyAdapter(host);
  expect(await engine.adopt!('s')).toEqual({ native: { kind: 'acp', id: 's' }, accountId: 'a', cwd: dir, kind: 'delegate' });
  expect(await engine.adopt!('x')).toBeNull();
  const cb = () => {};
  expect(engine.watchAccounts!(cb)).toBe(off);
  expect(watch).toHaveBeenCalledWith(cb);
  await expect(engine.guestInstall()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(setup([]).host.watchAccounts).toBeUndefined();
});

describe('CodeBuddy 额度代次防护（真实 CodeBuddyAccounts + 真实账号库）', () => {
  it('真实驱动带进程创建时代次，重登、停用再启用后的迟到帧不污染 SQL、文件、列表或通知，代次缺失不写当前额度，历史账本照记', async () => {
    let now = Date.now();
    const accountsDir = path.join(dir, 'cb-accounts');
    const localCred = path.join(dir, 'local-auth.json');
    const quotaFile = path.join(dir, 'quota.json');
    writeFileSync(quotaFile, '{}');
    vi.stubEnv('COSYEE_CODEBUDDY_ACCOUNTS_DIR', accountsDir);
    const store = new StateStore(path.join(dir, 'state.json'));
    await store.load();
    const changed = vi.fn();
    const history: Array<{ id: string; q: CodeBuddyQuota }> = [];
    const acc = new CodeBuddyAccounts({
      store,
      localCredFile: () => localCred,
      resolveCodeBuddy: () => 'fake-cb',
      onChanged: changed,
      now: () => ++now,
    });
    const fake = new FakeCli('codebuddy');
    const login = loginFacade('codebuddy', acc, store.accountDb);
    try {
      const writeLocal = (uid: string) => {
        mkdirSync(path.dirname(localCred), { recursive: true });
        writeFileSync(localCred, JSON.stringify({
          account: { uid, nickname: uid, type: 'personal' },
          auth: { accessToken: 'tok-' + uid, refreshToken: 'ref-' + uid },
        }));
      };
      writeLocal('uid-1');
      const id = await login.add({ method: 'importLocal' });
      writeLocal('uid-2');
      const other = await login.add({ method: 'importLocal' });
      const db = store.accountDb;
      const key = { family: 'codebuddy' as const, id };

      const host = createCodeBuddyHost({ locate: locateCodeBuddy,
        machine: 'local',
        accounts: acc,
        recordQuotaHistory: (accountId, q) => history.push({ id: accountId, q }),
      });
      const engine = createCodeBuddyAdapter(host);
      const startSession = async (accountId: string) => {
        const site = await engine.site(accountId, 'host');
        const driver = await engine.createDriver({
          ...fake.ctx,
          host: {
            ...fake.ctx.host,
            call: (op, payload, o) => engine.hostCall!(op, payload, { accountId, sessionId: o?.sessionId }),
          },
        });
        const baseSpec = await fake.spec();
        const spec = { ...baseSpec, sessionId: `s-${accountId}-${Math.random()}`, account: { accountId, ...site } };
        let ended = 0;
        const session = await driver.start(spec, ev => { if (ev.kind === 'turn.end') ended++; });
        const child = fake.child;
        return { driver, session, child, sid: session.native!.id, ended: () => ended };
      };
      const sendQuota = async (s: Awaited<ReturnType<typeof startSession>>, percent: number) => {
        const beforeEnded = s.ended();
        const gateId = 'q-' + percent;
        fake.scripts.push([{ kind: 'gate', id: gateId }]);
        await s.session.prompt(turn('hi-' + percent));
        s.child.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: s.sid,
            update: {
              sessionUpdate: 'usage_update',
              used: 12,
              size: 100,
              _meta: {
                'codebuddy.ai/messageId': 'msg-' + percent,
                usage: { prompt_tokens: 12, completion_tokens: 3, quota: { model: 'hy4-flash', percent } },
              },
            },
          },
        });
        await vi.waitFor(() => expect(history.at(-1)?.q.percent).toBe(percent), { interval: 5 });
        fake.gate(gateId).release();
        await vi.waitFor(() => expect(s.ended()).toBe(beforeEnded + 1), { interval: 5 });
      };
      const assertStale = async (s: Awaited<ReturnType<typeof startSession>>, percent: number) => {
        const revision = db.revision;
        const bytes = readFileSync(quotaFile);
        const before = acc.list({ probe: false }).list.map(a => a.quota);
        const histBefore = history.length;
        changed.mockClear();
        await sendQuota(s, percent);
        expect(history.length).toBe(histBefore + 1);
        expect(db.revision).toBe(revision);
        expect(acc.list({ probe: false }).list.map(a => a.quota)).toEqual(before);
        expect(readFileSync(quotaFile)).toEqual(bytes);
        expect(changed).not.toHaveBeenCalled();
      };

      const old = await startSession(id);
      const independent = await startSession(other);

      // 1. 正常帧：写入当前额度与历史账本
      await sendQuota(old, 20);
      await vi.waitFor(() => expect(db.get(key)?.observation?.quota.value).toMatchObject([{ percent: 20 }]), { interval: 5 });

      // 2. 重登换代（generation = 2）：旧进程迟到帧不污染 SQL/文件/列表/通知，但历史账本照记
      writeLocal('uid-1');
      expect(await login.add({ method: 'importLocal', accountId: id })).toBe(id);
      expect(db.get(key)?.generation).toBe(2);
      await assertStale(old, 91);

      // 新进程正常帧写入
      const second = await startSession(id);
      await sendQuota(second, 25);
      await vi.waitFor(() => expect(db.get(key)?.observation?.quota.value).toMatchObject([{ percent: 25 }]), { interval: 5 });

      // 3. 停用再启用（generation = 4）：停用期间与重新启用后，旧代次迟到帧均不污染
      await acc.switchTo(other);
      db.write([{ op: 'patch', key, patch: { disabled: true } }]);
      expect(acc.accountFor(id)).toBeNull();
      await assertStale(second, 92);
      db.write([{ op: 'patch', key, patch: { disabled: false } }]);
      expect(acc.accountFor(id)?.generation).toBe(4);
      await assertStale(second, 93);

      // 4. 独立账号正常帧不受影响
      await sendQuota(independent, 40);
      await vi.waitFor(() => expect(db.get({ ...key, id: other })?.observation?.quota.value).toMatchObject([{ percent: 40 }]), { interval: 5 });

      // 5. 代次缺失：不更新当前额度，仅记录历史账本
      const revBefore = db.revision;
      const fileBefore = readFileSync(quotaFile);
      const histBefore = history.length;
      changed.mockClear();
      await engine.hostCall!('observeQuota', { id: 'hy4-flash', label: 'hy4-flash', usedPercent: 99 }, { accountId: id });
      expect(history.length).toBe(histBefore + 1);
      expect(history.at(-1)).toEqual({ id, q: { model: 'hy4-flash', percent: 99, resetAt: null } });
      expect(db.revision).toBe(revBefore);
      expect(readFileSync(quotaFile)).toEqual(fileBefore);
      expect(changed).not.toHaveBeenCalled();

      await old.driver.dispose();
      await second.driver.dispose();
      await independent.driver.dispose();
    } finally {
      fake.cleanup();
      await login.facade.dispose();
      acc.dispose();
      store.closeAccounts();
      vi.unstubAllEnvs();
    }
  });
});
