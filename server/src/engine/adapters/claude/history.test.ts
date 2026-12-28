import { fileAccountSites } from '../../host/claudeAccounts.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { encodeCwd } from '../../shared/pathIds.js';
import { createClaudeAdapter, type ClaudeOptions } from './index.js';

let root: string;
let cwd: string;
let project: string;
let file: string;
let id: string;
let options: ClaudeOptions;
let adapter: ReturnType<typeof createClaudeAdapter>;
const ref = () => ({ kind: 'claude', id });
const jsonl = (entries: object[]) => entries.map(e => JSON.stringify({ cwd, sessionId: id, ...e })).join('\n') + '\n';
const user = (uuid: string, parentUuid: string | null = null) =>
  ({ type: 'user', uuid, parentUuid, message: { role: 'user', content: '提问 ' + uuid } });
const fork = (anchor?: string) => adapter.hostCall!('fork', { native: ref(), cwd, anchor },
  { sessionId: id, accountId: 'one' }) as Promise<ReturnType<typeof ref>>;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-native-'));
  cwd = path.join(root, 'project');
  project = path.join(root, 'projects', encodeCwd(cwd));
  id = crypto.randomUUID();
  file = path.join(project, id + '.jsonl');
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(file, jsonl([
    user('start'),
    { type: 'assistant', uuid: 'response', parentUuid: 'start', message: {
      role: 'assistant', model: 'sonnet', content: [{ type: 'tool_use', id: 'call', name: 'Agent', input: {} }],
    } },
    { type: 'user', uuid: 'result', parentUuid: 'response', toolUseResult: { agentId: 'child' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: '完成' }] } },
    user('second', 'result'),
    { type: 'custom-title', customTitle: '原题' },
  ]));
  options = { ...fileAccountSites(),
    machine: 'local', version: async () => '2.1.351', baseHome: root,
    accounts: {
      listAsync: async () => ({ list: ['one', 'two'].map(id => ({ id, name: null, label: id, loggedIn: true,
        active: id === 'one', isDefault: false, plan: null })) }),
      activeId: () => 'one', subagentClaudeId: () => 'one', dirFor: () => null,
      sessionAccountState: () => ({ id: 'two', missing: false }),
    },
  };
  adapter = createClaudeAdapter(options);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it('20 项能力不含停止后台任务，安装版本固定为宿主版本，传 guest 时优先返回 guest', async () => {
  expect(new Set(adapter.capabilities.map(c => c.id)).size).toBe(20);
  expect(adapter.capabilities.some(c => c.id === 'background')).toBe(false);
  expect(await adapter.guestInstall()).toEqual({ kind: 'npm', package: '@anthropic-ai/claude-code', version: '2.1.351', bin: 'claude' });
  const custom = { kind: 'archive' as const, url: 'https://example.invalid/c.tgz', sha512: 'a'.repeat(128), version: '2.1.357', bin: 'claude' };
  const overridden = createClaudeAdapter({ ...options, guest: custom });
  expect(await overridden.guestInstall()).toEqual(custom);
});

it('冷认领取原绑定、模型与标题，旧配置优先，保留已删除的账号 ID', async () => {
  expect(await adapter.adopt!(id)).toMatchObject({ native: ref(), accountId: 'two', cwd, model: 'sonnet', title: '原题' });
  const old = { model: 'opus', effort: 'high', accountId: 'removed' };
  const configured = createClaudeAdapter({ ...options, legacy: () => old });
  expect(await configured.adopt!(id)).toMatchObject(old);
  expect(await adapter.adopt!(crypto.randomUUID())).toBeNull();
});

it('旧委派的独立历史只导入 JSONL，源记录保持不变', async () => {
  const legacy = path.join(root, 'sub');
  const oldDir = path.join(legacy, 'one', 'projects', encodeCwd(cwd));
  await fs.mkdir(oldDir, { recursive: true });
  const oldFile = path.join(oldDir, id + '.jsonl');
  await fs.rename(file, oldFile);
  const before = await fs.readFile(oldFile, 'utf8');
  const delegated = createClaudeAdapter({ ...options, legacy: () => ({ cwd, kind: 'delegate', accountId: 'one',
    fallbackRoot: () => path.join(legacy, 'one', 'projects') }) });
  expect(await delegated.adopt!(id)).toMatchObject({ kind: 'delegate', cwd, accountId: 'one' });
  expect((await delegated.nativeHistory!.page(ref(), cwd, {})).entries.length).toBeGreaterThan(0);
  expect(await fs.readFile(oldFile, 'utf8')).toBe(before);
  expect(await fs.readFile(file, 'utf8')).toBe(before);
});

it('按工具定位、按轮分页、since 与追加后缓存失效，meta 只按消息 ID 合入对应项', async () => {
  const messageMeta = vi.fn(async () => new Map([['second', { ref: 'second' }]]));
  const h = createClaudeAdapter({ ...options, messageMeta }).nativeHistory!;
  const page = await h.page(ref(), cwd, { turns: 1 });
  expect(page.entries).toMatchObject([{ uuid: 'second', meta: { ref: 'second' } }]);
  expect(await h.page(ref(), cwd, { since: page.version })).toMatchObject({ unchanged: true, entries: [] });
  expect(messageMeta).toHaveBeenCalledOnce();
  expect((await h.page(ref(), cwd, { locate: 'call', since: page.version })).entries).toHaveLength(4);
  expect((await h.page(ref(), cwd, { before: 4, turns: 1 })).entries).toHaveLength(3);
  await fs.appendFile(file, jsonl([user('third', 'second')]));
  const next = await h.page(ref(), cwd, { since: page.version, turns: 1 });
  expect(next.version).not.toBe(page.version);
  expect(next.entries).toMatchObject([{ uuid: 'third' }]);
  expect(await h.toolDetail(ref(), cwd, 'call')).toMatchObject({ call: { name: 'Agent' }, result: { content: '完成' } });
});

it.each([true, false])('原生子代理按工具关联分页读取，meta 文件存在 %s', async meta => {
  const dir = path.join(project, id, 'subagents');
  await fs.mkdir(dir, { recursive: true });
  if (meta) await fs.writeFile(path.join(dir, 'agent-child.meta.json'), JSON.stringify({ toolUseId: 'other' }));
  await fs.writeFile(path.join(dir, 'agent-child.jsonl'), jsonl([{ ...user('a'), isSidechain: true },
    { ...user('b', 'a'), isSidechain: true }]));
  const h = adapter.nativeHistory!;
  const page = await h.subagent!(ref(), cwd, meta ? 'other' : 'call', { turns: 1 });
  expect(page.hasMore).toBe(true);
  expect(page.entries).toMatchObject([{ uuid: 'b' }]);
  await h.remove(ref(), cwd);
  expect(await fs.readdir(project)).toEqual([]);
});

it('分叉在目标消息之前截断，改原生 ID，缺失锚点清理临时文件，不改源', async () => {
  const source = await fs.readFile(file, 'utf8');
  const child = await fork('second');
  expect(child.id).not.toBe(id);
  const forked = await fs.readFile(path.join(project, child.id + '.jsonl'), 'utf8');
  expect(forked).not.toContain(id);
  expect(forked).not.toContain('second');
  expect(forked).toContain(child.id);
  await expect(fork('unknown')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(await fs.readdir(project)).toHaveLength(2);
  expect(await fs.readFile(file, 'utf8')).toBe(source);
});

it('插话不能作为原生历史分支起点', async () => {
  await fs.appendFile(file, '\n' + JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', source_uuid: 'steer' } }) + '\n');
  await expect(fork('steer')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: '插话不能作为分支起点' });
  expect(await fs.readdir(project)).toHaveLength(1);
});

it('换账号复用共享项目，目标未连接时拒绝，源历史不丢失', async () => {
  const m = { native: ref(), from: 'one', to: 'two', cwd };
  expect(await adapter.migrate!(m)).toEqual(ref());
  const before = await fs.readFile(file, 'utf8');
  options.accounts.dirFor = () => project;
  await expect(adapter.migrate!(m)).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  expect(await fs.readFile(file, 'utf8')).toBe(before);
});

it('拒绝越界 ID，原生历史删除只作用于指定 UUID', async () => {
  const h = adapter.nativeHistory!;
  expect(await adapter.adopt!('../id')).toBeNull();
  await expect(h.remove({ kind: 'claude', id: '../' + id }, cwd)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await expect(h.subagent!(ref(), cwd, '../call', {})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(await fs.readdir(project)).toEqual([id + '.jsonl']);
});
