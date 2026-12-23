import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createCodeBuddyAdapter } from '../adapters/codebuddy/index.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { SID, until } from './crashFixture.js';
import { localSpawn } from './localProcess.js';
import { createV2MainEngine } from './mainEngine.js';

// 从 session/new 收到的 cosyee MCP 地址发请求，记录子进程实际读到的工具结果。
const cli = String.raw`
if (process.argv.includes('--version') || process.argv.includes('-v')) { console.log('1.0.0'); process.exit(0); }
const { createInterface } = require('node:readline');
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const sessionId = 'cb-test', models = { currentModelId: 'cb', availableModels: [{ modelId: 'cb', name: 'CB' }] };
let socket, replies, id = 0;
async function request(method, params = {}) {
  socket.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
  const response = JSON.parse((await replies.next()).value);
  if (response.error || response.id !== id) throw Error(JSON.stringify(response));
  return response.result;
}
createInterface({ input: process.stdin }).on('close', () => process.exit(0)).on('line', async line => {
  const m = JSON.parse(line);
  const reply = result => send({ id: m.id, result });
  if (m.method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (m.method === 'session/new') {
    const server = m.params.mcpServers.find(s => s.name === 'cosyee');
    if (server) {
      socket = require('node:net').connect(server.args[1]);
      replies = createInterface({ input: socket })[Symbol.asyncIterator]();
      await request('initialize', { protocolVersion: '2025-03-26' });
      await request('tools/list');
    }
    return reply({ sessionId, models });
  }
  if (m.method === 'session/prompt') {
    const answers = [];
    for (const name of ['Write', 'Bash']) {
      const result = await request('tools/call', { name, arguments: {} });
      answers.push([name, !!result.isError, result.content[0].text]);
    }
    require('node:fs').appendFileSync(__dirname + '/answers', JSON.stringify(answers) + '\n');
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } } } });
    return reply({ stopReason: 'end_turn' });
  }
  if (m.id !== undefined) reply({});
});
`;

it('CodeBuddy 计划新会话拒绝写入和命令工具，切自动后放行', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-plan-acp-'));
  const file = join(cwd, 'cli.cjs');
  writeFileSync(file, cli);
  const adapter = createCodeBuddyAdapter({
    machine: 'local', accounts: async () => [{ id: 'a', label: 'CB', home: cwd, state: 'ready', isDefault: true }],
    locate: async () => ({ command: process.execPath, args: [file] }),
    install: async () => ({ kind: 'npm', package: 'fake', version: '1.0.0', bin: 'fake' }),
  });
  const registry = createHostTestRegistry([adapter], {
    spawn: localSpawn({} as never, () => undefined, undefined, 'codebuddy'), mcp: [], skills: [],
    cosyeeTools: ([['Write', 'edit'], ['Bash', 'shell'], ['ExitPlanMode', 'plan']] as const)
      .map(([name, category]) => ({ name, category, description: name, inputSchema: { type: 'object' } })),
    callTool: async ({ name }) => ({ content: [{ type: 'text', text: '执行:' + name }] }),
  });
  const config = { model: 'cb', effort: 'default', permissionMode: 'plan' } as const;
  const errors: unknown[] = [];
  const main = createV2MainEngine({
    onSendFailed: (_, error) => errors.push(error),
    // SessionEngines 不支持绑定 CodeBuddy；从宿主直接接入已注册的 ACP 引擎。
    engine: 'codebuddy' as never, accountId: 'a', nativeId: () => undefined,
    init: { cwd, sessionId: SID, isNew: true, config,
      hooks: { onEvent() {}, onStatus(_, error) { if (error) errors.push(error); }, onSettings() {}, onTurnEnd() {}, onMode() {}, onExit() {} } },
    open: async () => (await registry.get('codebuddy')).open({ cwd, sessionId: SID, model: config.model }),
  });
  try {
    main.start();
    const answers = () => readFileSync(join(cwd, 'answers'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    for (const permissionMode of ['plan', 'auto'] as const) {
      main.send(permissionMode, { ...config, permissionMode }, crypto.randomUUID(), 'later');
      await until(() => errors.length || main.exited || main.status === 'idle' && answers().length === (permissionMode === 'plan' ? 1 : 2));
      expect(errors).toEqual([]);
      expect(main.status).toBe('idle');
    }
    expect(answers()).toEqual([
      [['Write', true, '计划模式禁止执行'], ['Bash', true, '计划模式禁止执行']],
      [['Write', false, '执行:Write'], ['Bash', false, '执行:Bash']],
    ]);
  } finally {
    main.shutdown();
    await main.whenClosed();
    await registry.dispose();
  }
}, 60_000);
