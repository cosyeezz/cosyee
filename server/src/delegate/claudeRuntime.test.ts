import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withEffectiveModels, type ApiConfig } from '../accounts/api-config.js';
import { AccountSites } from '../engine/host/claudeAccounts.js';
import type { ClaudeAccountEntry } from '../engine/adapters/claude/accounts.js';
import { EngineFault } from '../engine/contract.js';

const kiro: ApiConfig = {
  authType: 'apiKey', apiKey: 'synthetic', baseUrl: '',
  kiro: { method: 'kiroCli', credentialId: 1, keyId: 1 },
  models: { alias: { haiku: { id: 'claude-haiku-4-5' } } },
};
const groups = { kiro: { models: { alias: { sonnet: { id: 'claude-sonnet-5-5' } } } } };

let cwd: string;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runtime-'));
  fs.mkdirSync(path.join(cwd, 'selected'));
  fs.writeFileSync(path.join(cwd, 'selected', 'cosyee-api.json'), JSON.stringify(kiro));
});
afterEach(() => {
  fs.rmSync(cwd, { recursive: true, force: true });
});

function createSites(
  entryExtra: Record<string, unknown>,
  resolveApi: (id: string, dir: string | null) => ApiConfig | null,
) {
  const spy = vi.fn(resolveApi);
  const entry = {
    id: 'selected',
    label: 'Selected',
    active: true,
    loggedIn: true,
    isDefault: false,
    email: null,
    auth: null,
    plan: null,
    ...entryExtra,
  } as unknown as ClaudeAccountEntry;
  const sites = new AccountSites({
    machine: 'local',
    baseHome: cwd,
    resolveApi: spy,
    bindBridge: async () => 'http://127.0.0.1:18999',
    placement: () => ({
      fetch: async () => new Response('ok'),
      spawn: () => { throw new Error('unexpected spawn'); },
      resolve: () => ({ mode: 'host' as const }),
    }),
    accounts: {
      listAsync: async () => ({ list: [entry] }),
      activeId: () => 'selected',
      subagentClaudeId: () => 'selected',
      dirFor: (id) => (id === 'selected' ? path.join(cwd, 'selected') : undefined),
      sessionAccountState: (id) => ({ id, missing: id !== 'selected' }),
    },
  });
  return { sites, spy };
}

it('Kiro 账号 resolveApi 返回 null 时不从旧文件恢复，直接报 Claude 账号配置不可用', async () => {
  const { sites, spy } = createSites({ kiro: { method: 'kiroCli' } }, () => null);
  await expect(sites.site('selected', 'host')).rejects.toThrow(/^Claude 账号配置不可用$/);
  expect(spy).toHaveBeenCalledWith('selected', path.join(cwd, 'selected'));
});

it('Kiro 账号通过 withEffectiveModels 合并分组模型后成功解析环境', async () => {
  const effective = withEffectiveModels(kiro, groups);
  const { sites } = createSites({ kiro: { method: 'kiroCli' } }, (id) => (id === 'selected' ? effective : null));
  const site = await sites.site('selected', 'host');
  expect(site.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:18999');
  expect(site.env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('claude-sonnet-5-5');
});

it.each(['api', 'claude'] as const)('非 Kiro 账号（%s）保留自身配置', async (group) => {
  const { sites, spy } = createSites(
    group === 'api' ? { api: true } : {},
    () => (group === 'api' ? { ...kiro, kiro: undefined, baseUrl: 'https://api.example.com' } : null),
  );
  const site = await sites.site('selected', 'host');
  expect(spy).toHaveBeenCalledWith('selected', path.join(cwd, 'selected'));
  if (group === 'api') expect(site.env.ANTHROPIC_BASE_URL).toBe('https://api.example.com');
  else expect(site.env.ANTHROPIC_BASE_URL).toBeUndefined();
});

it('resolveApi 返回与账号类型不匹配的配置时拒绝启动（ACCOUNT_UNAVAILABLE）', async () => {
  const { sites } = createSites({ kiro: { method: 'kiroCli' } }, () => ({ ...kiro, kiro: undefined }));
  await expect(sites.site('selected', 'host')).rejects.toMatchObject({
    code: 'ACCOUNT_UNAVAILABLE',
    message: 'Claude 账号配置不可用',
  } satisfies Partial<EngineFault>);
});
