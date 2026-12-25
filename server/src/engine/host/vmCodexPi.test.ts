import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { CodexAccounts } from '../../accounts/codex.js';
import { PiAccounts } from '../../accounts/pi.js';
import { subagentUnavailableReason } from '../../accounts/subagent-accounts.js';
import { StateStore } from '../../workspaces.js';
import { piPlacement } from './piPlacement.js';

function makeJwt(email: string, accountId: string, planType = 'plus'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    email,
    'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: planType },
  })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function writeCodexChatgptAuth(dir: string, email: string, accountId: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
    tokens: { id_token: makeJwt(email, accountId), access_token: 'tok', refresh_token: 'ref', account_id: accountId },
  }));
}

function writeCodexApiKeyAuth(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-test-vm' }));
}

function writePiAuth(dir: string, provider = 'openai') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
    [provider]: { type: 'api_key', key: 'sk-pi-test' },
  }));
}

function makeTempStore(prefix: string) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const savedHome = process.env.COSYEE_HOME;
  process.env.COSYEE_HOME = path.join(tmp, 'home');
  const store = new StateStore(path.join(tmp, 'state.json'));
  const cleanup = async () => {
    await store.idle().catch(() => {});
    store.closeAccounts();
    if (savedHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = savedHome;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  return { tmp, store, cleanup };
}

describe('虚拟机模式下恢复 Codex / Pi', () => {
  it('虚拟机 Codex 订阅账号在本机未装 CLI 时可自动采集额度与手动测试，API Key 额度保持 null', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-vm-codex-');
    const root = path.join(tmp, 'codex-accounts');
    const baseHome = path.join(tmp, 'default-codex');
    const readRateLimits = vi.fn(async () => ({
      rateLimits: { limitId: 'codex', primary: { usedPercent: 35 } },
    }));
    const runTest = vi.fn(async () => ({ ok: true, model: 'gpt-5.4-mini', ms: 10, reply: 'OK' }));
    const acc = new CodexAccounts({
      store,
      resolveCodex: () => null,
      baseHome: () => baseHome,
      accountsRoot: () => root,
      hostBlocked: () => '这个账号在虚拟机里运行，不能从本机联网',
      isVmAccount: (id) => id === 'abcd2001' || id === 'abcd2002',
      readRateLimits,
      runTest,
    });
    onTestFinished(async () => {
      acc.dispose();
      await cleanup();
    });

    const subDir = path.join(root, 'abcd2001');
    const apiDir = path.join(root, 'abcd2002');
    writeCodexChatgptAuth(subDir, 'vm@example.com', 'acct-vm');
    writeCodexApiKeyAuth(apiDir);
    store.accountDb.write([
      { op: 'add', family: 'codex', account: { id: 'abcd2001', dir: subDir, label: 'VM Sub', createdAt: 1 } },
      { op: 'add', family: 'codex', account: { id: 'abcd2002', dir: apiDir, label: 'VM Api', createdAt: 2 } },
    ]);

    const signal = new AbortController().signal;
    // 订阅账号：自动采集 + 手动测试均通过
    expect(acc.supportsSnapshotRefresh('abcd2001')).toBe(true);
    expect(await acc.refreshSnapshot('abcd2001', 1, signal)).toBe(true);
    const subQuota = store.accountDb.get({ family: 'codex', id: 'abcd2001' })?.observation?.quota.value;
    const g0 = subQuota && 'groups' in subQuota ? subQuota.groups[0] : undefined;
    expect(g0 && 'primary' in g0 ? g0.primary?.usedPercent : undefined).toBe(35);
    const subTest = await acc.testAccount('abcd2001');
    expect(subTest.ok).toBe(true);
    expect(subTest.reply).toBe('OK');

    // API Key 账号：不采集额度（仍为 null），但测试通过
    expect(acc.supportsSnapshotRefresh('abcd2002')).toBe(false);
    expect(await acc.refreshSnapshot('abcd2002', 1, signal)).toBe(false);
    expect(store.accountDb.get({ family: 'codex', id: 'abcd2002' })?.observation?.quota.value ?? null).toBeNull();
    const apiTest = await acc.testAccount('abcd2002');
    expect(apiTest.ok).toBe(true);
  });

  it('虚拟机 Pi 账号在本机未装 Pi 时可通过 testAccount，本机绑节点账号仍拒绝', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-vm-pi-');
    const root = path.join(tmp, 'pi-accounts');
    const runTest = vi.fn(async () => ({ ok: true, model: 'gpt-4o-mini', ms: 8, reply: 'OK' }));
    const pi = new PiAccounts({
      store,
      resolvePi: () => null,
      accountsRoot: () => root,
      hostBlocked: () => '这个账号选了节点',
      isVmAccount: (id) => id === 'abcd3001',
      runTest,
    });
    onTestFinished(async () => {
      pi.dispose();
      await cleanup();
    });

    const vmDir = path.join(root, 'abcd3001');
    const hostDir = path.join(root, 'abcd3002');
    writePiAuth(vmDir);
    writePiAuth(hostDir);
    store.accountDb.write([
      { op: 'add', family: 'pi', account: { id: 'abcd3001', dir: vmDir, label: 'VM Pi', provider: 'openai', authType: 'apiKey', createdAt: 1 } },
      { op: 'add', family: 'pi', account: { id: 'abcd3002', dir: hostDir, label: 'Host Pi', provider: 'openai', authType: 'apiKey', createdAt: 2 } },
    ]);

    // 虚拟机 Pi 放行
    const ok = await pi.testAccount('abcd3001');
    expect(ok.ok).toBe(true);
    expect(runTest).toHaveBeenCalledTimes(1);

    // 本机绑节点 Pi 仍拒绝
    await expect(pi.testAccount('abcd3002')).rejects.toMatchObject({ status: 409, message: '这个账号选了节点' });
    expect(runTest).toHaveBeenCalledTimes(1);
  });

  it('piPlacement 在本机未装 Pi 时保留虚拟机账号，仍过滤本机账号', async () => {
    const { tmp, store, cleanup } = makeTempStore('cosyee-vm-pi-place-');
    const root = path.join(tmp, 'pi-accounts');
    const pi = new PiAccounts({
      store,
      resolvePi: () => null,
      accountsRoot: () => root,
      isVmAccount: (id) => id === 'abcd4001',
    });
    onTestFinished(async () => {
      pi.dispose();
      await cleanup();
    });

    const vmDir = path.join(root, 'abcd4001');
    const hostDir = path.join(root, 'abcd4002');
    writePiAuth(vmDir);
    writePiAuth(hostDir);
    store.accountDb.write([
      { op: 'add', family: 'pi', account: { id: 'abcd4001', dir: vmDir, label: 'VM Pi', provider: 'openai', authType: 'apiKey', createdAt: 1 } },
      { op: 'add', family: 'pi', account: { id: 'abcd4002', dir: hostDir, label: 'Host Pi', provider: 'openai', authType: 'apiKey', createdAt: 2 } },
    ]);

    expect(pi.list().installed).toBe(false);
    const placed = piPlacement(
      'local',
      () => pi,
      async () => { throw new Error('unused'); },
      undefined,
      (id) => id === 'abcd4001',
    );

    const accounts = await placed.piAdapter.accounts();
    expect(accounts.map((a) => a.ref.accountId)).toEqual(['abcd4001']);
  });

  it('subagentUnavailableReason 在虚拟机模式下放行 codex 与 pi', () => {
    expect(subagentUnavailableReason('codex', true, '未安装 Codex CLI')).toBeUndefined();
    expect(subagentUnavailableReason('pi', true, '未安装 Pi')).toBeUndefined();
    expect(subagentUnavailableReason('codex', false, '未安装 Codex CLI')).toBe('未安装 Codex CLI');
    expect(subagentUnavailableReason('pi', false, '未安装 Pi')).toBe('未安装 Pi');
  });
});
