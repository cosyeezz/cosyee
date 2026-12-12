import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { VaultCardStore } from './cards.js';
import { abortSessionSecretWaiters, resolveSecretRequest, takeImmediateResults, vaultTools } from './mcp.js';
import { BUILTIN_TYPES } from './types.js';

const password = 'only-in-the-user-form';
const values = { 'login.password': password };
const request = { id: 'a', keys: ['login.password'] };

function setup(immediate = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-cards-'));
  const changed = vi.fn();
  const cards = new VaultCardStore(dir, changed);
  const item = {
    id: 'a', title: '登录', tags: [], types: ['login'], note: '文'.repeat(180),
    params: { 'login.username': 'user', 'login.password': { has: true } },
    ui: { source: 'manual', pendingSecrets: ['login.password'] },
  };
  const vault = {
    listTypes: () => BUILTIN_TYPES,
    getItem: () => item,
    listItems: vi.fn(() => Array(22).fill(item)),
    putItem: vi.fn((id: string) => ({ ...item, id })),
  };
  const tools = vaultTools({ vault, cards, immediate, sessionId: 's', currentTurnUserId: () => 'turn' });
  function call(name: string, args: Record<string, unknown>) {
    return tools.find(t => t.def.name === 'vault_' + name)!.call(args, { toolUseId: undefined });
  }
  const run = async (name: string, args: Record<string, unknown>) => {
    const result = await call(name, args);
    expect(result.isError).toBeUndefined();
    return JSON.parse(result.content[0].text);
  };
  onTestFinished(() => {
    abortSessionSecretWaiters('s');
    takeImmediateResults('s');
    cards.flush();
    fs.rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });
  return { cards, dir, changed, vault, call, run, item };
}

it('拒收敏感、未定义、跨类型参数与绕过 schema 的字段', async () => {
  const { call, vault, cards } = setup();
  for (const patch of [
    { params: values }, { params: { 'otp.seed': password } }, { params: { 'login.other': password } },
    { params: { 'mail.host': password } }, { secrets: values }, { x: { sensitive: true, value: password } },
  ]) {
    const result = await call('save', { title: '登录', types: ['login', 'otp'], ...patch });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(password);
  }
  expect(vault.putItem).not.toHaveBeenCalled();
  expect(cards.list('s')).toEqual([]);
});

it('新建单独写入来源和待补项，更新保留来源并检查已有密码', async () => {
  const { run, vault, cards } = setup();
  const args = { title: '登录', types: ['login'], params: { 'login.username': 'user' } };
  const saved = await run('save', args);
  expect(saved.pendingSecrets).toEqual(request.keys);
  expect(vault.putItem).toHaveBeenCalledWith(saved.id, expect.objectContaining({
    p: args.params, u: { source: 'session', pendingSecrets: request.keys },
  }));
  expect(cards.list('s')[0]).toMatchObject({ action: 'saved', itemId: saved.id });
  await run('save', { ...args, id: 'a' });
  await run('save', { ...args, id: 'a' });
  expect(vault.putItem).toHaveBeenLastCalledWith('a', expect.objectContaining({ u: { pendingSecrets: [] } }));
  expect(cards.list('s')).toHaveLength(2);
  expect(cards.list('s')[1]?.action).toBe('updated');
});

it('搜索限量并按轮合并，读取只给视图中的公开字段', async () => {
  const { run, vault, cards, item } = setup();
  const filter = { q: '登录', type: 'login' };
  const found = await run('search', filter);
  await run('search', filter);
  expect(vault.listItems).toHaveBeenCalledWith(filter);
  expect(found).toHaveLength(20);
  expect(found[0].excerpt).toHaveLength(160);
  expect(cards.list('s')).toHaveLength(1);
  expect(cards.list('s')[0]?.action).toBe('found');
  const { title, tags, types, note, params } = item;
  expect(await run('get', { id: 'a' })).toEqual({ title, tags, types, note, params });
});

it('只接受真实敏感键，阻塞至合法提交，工具结果、广播和磁盘均无值', async () => {
  const { call, run, cards, changed, vault, dir } = setup();
  for (const keys of [[], ['login.username'], ['login.invalid'], ['otp.seed']]) {
    expect((await call('request_secret', { id: 'a', keys })).isError).toBe(true);
  }
  const completed = vi.fn();
  const waiting = run('request_secret', request).then(completed);
  const card = cards.list('s')[0]!;
  expect(card).toMatchObject({ state: 'pending', keys: request.keys });
  expect(await resolveSecretRequest(card.id, { ...values, extra: password })).toEqual({ ok: false });
  expect(completed).not.toHaveBeenCalled();
  expect(vault.putItem).not.toHaveBeenCalled();
  expect(await resolveSecretRequest(card.id, values)).toEqual({ ok: true });
  await waiting;
  expect(completed).toHaveBeenCalledWith({ ok: true });
  expect(await resolveSecretRequest(card.id, values)).toEqual({ ok: false });
  expect(vault.putItem).toHaveBeenCalledTimes(1);
  expect(vault.putItem).toHaveBeenCalledWith('a', {}, { secrets: values });
  expect(JSON.stringify(changed.mock.calls)).not.toContain(password);
  cards.flush();
  expect(fs.readFileSync(path.join(dir, 'vault-cards', 's.json'), 'utf8')).not.toContain(password);
  const restored = new VaultCardStore(dir);
  expect(restored.list('s')[0]?.state).toBe('done');
  expect(restored.list('other')).toEqual([]);
});

it('写库失败不回传异常内容，保留卡片供重试', async () => {
  const { run, cards, vault } = setup();
  const waiting = run('request_secret', request);
  const { id } = cards.list('s')[0]!;
  vault.putItem.mockImplementationOnce(() => { throw new Error(password); });
  expect(await resolveSecretRequest(id, values)).toEqual({ ok: false });
  expect(cards.list('s')[0]?.state).toBe('pending');
  expect(await resolveSecretRequest(id, values)).toEqual({ ok: true });
  expect(await waiting).toEqual({ ok: true });
});

it('十分钟超时，迟到的回复无效', async () => {
  vi.useFakeTimers();
  const { run, cards } = setup();
  const waiting = run('request_secret', request);
  vi.advanceTimersByTime(599_999);
  expect(cards.list('s')[0]?.state).toBe('pending');
  vi.advanceTimersByTime(1);
  expect(await waiting).toEqual({ ok: false, reason: 'expired' });
  expect(cards.list('s')[0]?.state).toBe('expired');
  expect(await resolveSecretRequest(cards.list('s')[0]!.id, values)).toEqual({ ok: false });
});

it('用户取消和会话退出均释放等待器', async () => {
  const { run, cards, vault } = setup();
  const first = run('request_secret', request);
  const second = run('request_secret', request);
  await resolveSecretRequest(cards.list('s')[0]!.id, null);
  abortSessionSecretWaiters('s');
  for (const result of await Promise.all([first, second])) expect(result).toEqual({ ok: false, reason: 'cancelled' });
  expect(cards.list('s').map(c => c.state)).toEqual(['cancelled', 'cancelled']);
  expect(vault.putItem).not.toHaveBeenCalled();
});

it('immediate 立即返回，下一轮按会话只取一次状态', async () => {
  const { run, cards } = setup(true);
  const result = await run('request_secret', request);
  const cardId = cards.list('s')[0]!.id;
  expect(result).toEqual({ pending: true, cardId });
  await resolveSecretRequest(cardId, values);
  const second = await run('request_secret', request);
  await resolveSecretRequest(second.cardId, null);
  expect(takeImmediateResults('other')).toEqual([]);
  expect(takeImmediateResults('s')).toEqual([{ cardId, ok: true }, { cardId: second.cardId, cancelled: true }]);
  expect(takeImmediateResults('s')).toEqual([]);
});
