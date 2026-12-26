import { writeFileSync } from 'node:fs';
import { lstat, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { OpenSession } from '@cosyee/shared';
import type { EngineRegistry } from '../../contract.js';
import { openSession } from '../../consumers/session.js';
import { testSessionSpec } from '../../testing/specFixture.js';
import { agyAgentFile, agyAgentForSpec, agyAgentForTools, ensureAgentFile } from './agents.js';
import { fixture, legacy, prompt } from './legacyStrategyFixture.js';

const main = ['ask_question', 'edit_file', 'manage_task', 'read_file', 'run_command', 'schedule',
  'search_web', 'update_steps', 'write_file'];
const delegate = ['edit_file', 'read_file', 'run_command', 'search_web', 'write_file'];
const modes: [Parameters<typeof openSession>[2], boolean, string[]][] = [
  ['chat', false, main], ['delegate', true, delegate],
  ['automation', true, main.filter(t => t !== 'ask_question')], ['oneshot', true, []],
];

it.each(modes)('消费者 %s 的无人值守标记与实际 Agent、ACP 提问能力一致', async (kind, unattended, tools) => {
  const f = fixture();
  // 只捕获消费者给 engine.open 的参数，不建立真实账号或运行时。
  const open = vi.fn(async (_spec: OpenSession) => ({ info: async () => ({ account: { type: 'agy' } }) }));
  const registry = { get: async () => ({ machine: 'local', open }) } as unknown as EngineRegistry;
  await openSession(registry, { type: 'agy', cwd: f.spec.cwd }, kind);
  const spec = open.mock.calls[0][0];
  const { policy, persistence } = testSessionSpec('agy', spec.kind, { unattended: spec.unattended, ephemeral: spec.ephemeral });
  const ephemeral = persistence === 'ephemeral';
  expect([spec.kind, policy.interactive, ephemeral]).toEqual([kind, !unattended, kind === 'oneshot']);
  const s = await f.start({
    kind: spec.kind, unattended: spec.unattended, ephemeral: spec.ephemeral,
    resources: { ...f.spec.resources, tools: ephemeral ? { only: [] } : {} },
  });
  const [peer] = f.peers;
  expect(peer.agent(f.spec.cwd, tools)).toBe(s.native?.extra?.agent);
  const caps = peer.params('initialize').clientCapabilities;
  if (unattended) expect(caps).not.toHaveProperty('elicitation');
  else expect(caps).toMatchObject({ elicitation: { form: true } });
});

it('最终策略单独要求无人值守时连锁定的提问也移除，反向提问不出卡', async () => {
  const f = fixture((p, msg) => {
    if (msg.method === 'session/prompt') p.send({
      id: 97, method: 'elicitation/create',
      params: { sessionId: p.id, requestedSchema: { properties: { q1: { type: 'string' } } } },
    });
  });
  const s = await f.start({ resources: { ...f.spec.resources,
    tools: { only: ['read_file', 'ask_question'], unattended: true } } });
  const [peer] = f.peers;
  peer.agent(f.spec.cwd, ['read_file']);
  expect(peer.params('initialize').clientCapabilities).not.toHaveProperty('elicitation');
  await s.prompt(prompt('执行'));
  await setImmediate();
  expect(f.data('request')).toEqual([]);
  expect(peer.calls.find(m => m.id === 97)).toMatchObject({ result: { action: 'cancel' } });
});

it('模型探测、委派、旧会话回放、临时摘要、新建与续接都只走独立日志的 agy acp', async () => {
  const f = fixture((p, msg) => {
    if (msg.method === 'session/load') p.text(msg.params.sessionId, '历史');
  });
  await f.driver.models(f.spec.account);
  const task = await f.start({ kind: 'delegate', unattended: true });
  await task.close();
  const migrated = await f.start({ native: legacy });
  const native = migrated.native!;
  await migrated.close();
  await f.start({ native });
  expect(f.peers).toHaveLength(6);
  const logs = new Set<string>();
  for (const [i, p] of f.peers.entries()) {
    expect([p.command, p.argv[0]]).toEqual(['agy', 'acp']);
    expect(p.arg('--gemini-dir')).toBe(path.dirname(f.spec.account.home));
    expect(p.arg('--app-data-dir')).toBe(path.basename(f.spec.account.home));
    const file = p.arg('--log-file')!;
    expect(file).toEqual(expect.any(String));
    expect(path.dirname(file)).toBe(path.join(f.spec.account.home, 'log'));
    expect(path.basename(file)).toMatch(/^cosyee-acp-[0-9a-f-]+\.log$/);
    logs.add(file);
    if (i > 0) expect(p.arg('--agent')).toEqual(expect.stringMatching(/^(?:policy|summary)-[0-9a-f]{16}$/));
  }
  expect(logs.size).toBe(f.peers.length);
});

it('九项宿主封禁、三项 MCP 元工具和未知名称在安装前全部拒绝', async () => {
  const f = fixture();
  for (const bad of [
    'invoke_subagent', 'define_subagent', 'manage_subagents', 'send_message', 'swarm', 'run_workflow',
    'enter_plan_mode', 'exit_plan_mode', 'submit_plan', 'call_mcp_tool', 'read_resource', 'list_resources', 'unknown_tool',
  ]) {
    const agent = agyAgentForTools(['read_file', bad]);
    await expect(ensureAgentFile(f.spec.account.home, agent)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: expect.stringContaining(bad),
    });
  }
  await expect(lstat(path.join(f.spec.cwd, 'config'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('Agent 路径不是普通文件时不启动 ACP', async () => {
  const f = fixture();
  const file = agyAgentFile(f.spec.account.home, agyAgentForSpec(f.spec).name);
  await mkdir(file, { recursive: true });
  await expect(f.start()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE', message: expect.stringContaining('普通文件') });
  expect(f.peers).toEqual([]);
});

it.each([
  'Agent "missing" not found, falling back to default',
  'unknown component: tool "bad" not found in registry',
])('新会话启动日志 %s 不得带着默认工具绑定', async line => {
  const f = fixture((p, msg) => {
    if (msg.method !== 'initialize') return;
    const file = p.arg('--log-file')!;
    if (path.dirname(file) !== path.join(f.spec.account.home, 'log')) throw Error('日志目录不匹配');
    writeFileSync(file, line + '\n', { flag: 'wx' });
  });
  await expect(f.start()).rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining(line) });
  expect(f.data('native')).toEqual([]);
  expect(f.peers).toHaveLength(1);
  expect(f.peers[0].params('session/prompt')).toBeUndefined();
  expect(f.peers[0].stopped).toBe(true);
  expect(await readdir(path.join(f.spec.account.home, 'log'))).toEqual([]);
});
