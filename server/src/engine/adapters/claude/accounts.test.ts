import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AccountEntry } from '@cosyee/shared';
import { fault } from '../../contract.js';
import { encodeCwd } from '../../../paths.js';
import { AccountSites, type AccountOptions, type ClaudeBridge } from './accounts.js';

let base: string;
let dir: string;
let options: AccountOptions;
let row: AccountEntry;
let binding: ClaudeBridge;
const fetch = vi.fn();
const spawn = vi.fn();
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-account-'));
  dir = path.join(base, 'extra');
  await fs.mkdir(dir);
  row = { id: 'extra', label: '额外', active: true, name: null, plan: null, isDefault: false, loggedIn: true };
  options = { machine: 'test', baseHome: base, platform: 'win32',
    accounts: {
      listAsync: async () => ({ list: [row, { ...row, id: 'default', active: false, isDefault: true }] }),
      activeId: () => 'extra', subagentClaudeId: () => 'default', sessionAccountState: () => ({ id: 'extra', missing: false }),
      dirFor: id => id === 'extra' ? dir : id === 'default' ? null : undefined,
    },
    placement: () => ({ fetch, spawn, resolve: () => ({ mode: 'host' }) }),
    bindBridge: async b => { binding = b; return 'http://127.0.0.1:19000/route'; },
  };
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await fs.rm(base, { force: true, recursive: true });
});

it('主会话和委派分别按原默认规则选，默认账号继承配置，额外账号隔离认证', async () => {
  const sites = new AccountSites(options);
  expect(await sites.defaultAccount()).toBe('extra');
  expect(await sites.defaultAccount('delegate')).toBe('default');
  expect((await sites.site('default', 'host')).env.CLAUDE_CONFIG_DIR).toBeUndefined();
  const site = await sites.site('extra', 'host');
  expect(site.env.CLAUDE_CONFIG_DIR).toBe(dir);
  expect(site.unset).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'CLAUDE_SECURESTORAGE_CONFIG_DIR']));
  expect(site.mounts).toEqual([]);
  row.disabled = true;
  await expect(sites.site('extra', 'host')).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  await expect(sites.site('../x', 'host')).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
});

it('S2 只绑定整个账号目录，项目历史落在共享根，不产生凭据副本', async () => {
  const sites = new AccountSites(options);
  const site = await sites.site('extra', 'sandbox');
  expect(site.mounts).toEqual([{ guest: '/storage', host: dir, mode: 'rw' }]);
  expect(site.env).toMatchObject({ CLAUDE_SECURESTORAGE_CONFIG_DIR: '/storage', CLAUDE_CONFIG_DIR: '/home/self/.claude' });
  const guestCwd = '/mnt/f/test/project';
  expect(sites.projectMounts('extra', { hostCwd: base, guestCwd })).toEqual([{
    host: path.join(base, 'projects', encodeCwd(base)), guest: '/home/self/.claude/projects/' + encodeCwd(guestCwd),
    create: true, mode: 'rw',
  }]);
  expect(await fs.readdir(dir)).toEqual([]);
});

it('默认账号沙箱绑定源按凭据目录回退顺序，宿主机行为不变', async () => {
  const sites = new AccountSites(options);
  const sec = path.join(base, 'sec-storage');
  const cfg = path.join(base, 'cfg-home');
  vi.stubEnv('CLAUDE_SECURESTORAGE_CONFIG_DIR', sec);
  vi.stubEnv('CLAUDE_CONFIG_DIR', cfg);
  expect((await sites.site('default', 'sandbox')).mounts).toEqual([{ guest: '/storage', host: sec, mode: 'rw' }]);
  const host = await sites.site('default', 'host');
  expect(host.mounts).toEqual([]);
  expect(host.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  vi.stubEnv('CLAUDE_SECURESTORAGE_CONFIG_DIR', '');
  expect((await sites.site('default', 'sandbox')).mounts).toEqual([{ guest: '/storage', host: cfg, mode: 'rw' }]);
  vi.stubEnv('CLAUDE_CONFIG_DIR', '');
  expect((await sites.site('default', 'sandbox')).mounts).toEqual([{ guest: '/storage', host: base, mode: 'rw' }]);
  expect((await sites.site('extra', 'sandbox')).mounts).toEqual([{ guest: '/storage', host: dir, mode: 'rw' }]);
});

it('macOS 直连保留，沙箱明确报错', async () => {
  const sites = new AccountSites({ ...options, platform: 'darwin' });
  expect((await sites.site('extra', 'host')).home).toBe(dir);
  await expect(sites.site('extra', 'sandbox')).rejects.toMatchObject({ code: 'UNSUPPORTED', message: 'macOS 的 Claude 暂只支持直连' });
});

it.each(['codebuddy', 'kirocli'])('桥接 %s 从被桥接账号请求，指定账号失败不换号', async type => {
  const sites = new AccountSites(options);
  const isKiro = type === 'kirocli';
  if (isKiro) row.kiro = { method: 'apiKey', proxy: 'ready', error: null, credential: 'unknown' };
  else row.codebuddy = { accountId: 'chosen', loggedIn: true };
  await fs.writeFile(path.join(dir, 'cosyee-api.json'), JSON.stringify({
    apiKey: 'fixture', authType: 'authToken',
    ...(isKiro ? { kiro: { method: 'apiKey', credentialId: 3, keyId: 2 } } : { codebuddy: { accountId: 'chosen' } }),
  }));
  const site = await sites.site('extra', 'sandbox');
  expect(site.loopback).toEqual([19000]);
  expect(site.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:19000/route');
  const account = { type, accountId: isKiro ? 'extra' : 'chosen', machine: 'test' };
  expect(binding.upstream).toEqual(account);
  if (isKiro) expect((await sites.list())[0].loginId).toBe('kiro:extra');
  fetch.mockRejectedValueOnce(fault('EGRESS_BLOCKED', '已阻断'));
  const input = 'https://example.invalid/path';
  await expect(binding.fetch(input)).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledWith(account, input, undefined);
  options.bindBridge = undefined;
  await expect(sites.site('extra', 'host')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
});

it('未登录的账号能按所属账号启动交互登录，不启动真实进程', async () => {
  vi.stubEnv('COSYEE_CLAUDE', 'claude');
  row.loggedIn = false;
  const sites = new AccountSites(options);
  const signal = new AbortController().signal;
  await sites.login('extra', { signal });
  expect(spawn).toHaveBeenCalledWith({ machine: 'test', accountId: 'extra', type: 'claude' }, 'claude',
    ['auth', 'login', '--claudeai'],
    expect.objectContaining({ signal, env: expect.objectContaining({ CLAUDE_CONFIG_DIR: dir }) }));
  await expect(sites.login('extra', { mode: 'browser' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
});

it('账号投影补齐分组显示名、图标、锁定原因与 Kiro 凭据组 ID', async () => {
  row.kiro = { method: 'apiKey', proxy: 'ready', error: null, credential: 'ok' };
  const apiRow: AccountEntry = { ...row, id: 'api-1', api: { baseUrl: '', authType: 'apiKey', keyHint: '' } };
  delete apiRow.kiro;
  const list = [
    row,
    apiRow,
    { ...apiRow, id: 'tagged', apiTag: 'custom' },
    { ...apiRow, id: 'locked', locked: '仅限直连', groupLabel: '自选组', icon: 'pi' },
    { ...apiRow, id: 'wb', apiTag: 'wb', codebuddy: { accountId: 'cb-1', loggedIn: true } },
    { ...row, id: 'kiro-tagged', apiTag: 'custom' },
  ];
  const sites = new AccountSites({
    ...options,
    accounts: { ...options.accounts, listAsync: async () => ({ list }) },
  });
  const got = await sites.list();
  expect(got[0]).toMatchObject({ group: 'kiro', groupLabel: 'Kiro', icon: 'kiro', loginId: 'kiro:extra', kiroId: 'extra' });
  expect(got[1]).toMatchObject({ group: 'api', groupLabel: 'API', icon: 'api' });
  expect(got[1].locked).toBeUndefined();
  expect('kiroId' in got[1]).toBe(false);
  expect(got[2]).toMatchObject({ group: 'custom', groupLabel: 'API', icon: 'api' });
  expect(got[3]).toMatchObject({ group: 'api', groupLabel: '自选组', icon: 'pi', locked: '仅限直连' });
  expect(got[4]).toMatchObject({ group: 'wb', groupLabel: 'API', icon: 'api' });
  expect(got[5]).toMatchObject({ group: 'custom', groupLabel: 'Kiro', icon: 'kiro', kiroId: 'kiro-tagged' });
});
