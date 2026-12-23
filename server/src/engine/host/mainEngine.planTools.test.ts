import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as agyHost from '../adapters/agy/host.js';
import { createPiAdapter } from '../adapters/pi/index.js';
import * as assemble from './assemble.js';
import { CONFIG, crashFixture, SID, until, type Host } from './crashFixture.js';

// 两个命令行每轮都独立请求原生工具门禁和宿主桥，不根据模式或门禁结果跳过桥调用。
const common = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
const arg = flag => process.argv[process.argv.indexOf(flag) + 1];
const save = row => fs.appendFileSync(new URL('answers', import.meta.url), JSON.stringify(row) + '\n');
const send = m => console.log(JSON.stringify(m));
const lines = () => createInterface({ input: process.stdin });
const command = 'echo test > result.txt';
`;

const pi = common + String.raw`
const file = arg('--session');
const resumed = fs.existsSync(file);
const header = resumed ? JSON.parse(fs.readFileSync(file, 'utf8')) : { type: 'session', id: crypto.randomUUID(), cwd: process.cwd() };
const hooks = {}, tools = new Map();
let active = JSON.parse(process.env.COSYEE_PI_BOOT_ACTIVE_NATIVE);
for (const name of active) tools.set(name, { name });
const extension = await import(pathToFileURL(arg('-e')));
extension.default({
  on: (name, fn) => hooks[name] = fn, registerTool: tool => tools.set(tool.name, tool),
  getAllTools: () => [...tools.values()], getActiveTools: () => active, setActiveTools: names => active = names,
});
await hooks.session_start();
const model = { provider: 'test', id: 'sonnet', name: 'Sonnet', reasoning: true, contextWindow: 200000 };
for await (const line of lines()) {
  const { id, type } = JSON.parse(line);
  const reply = data => send({ type: 'response', success: true, id, data });
  if (type === 'get_state') reply({ sessionFile: file, model, thinkingLevel: 'low' });
  else if (type === 'get_available_models') reply({ models: [model] });
  else if (type === 'get_available_thinking_levels') reply({ levels: ['low'] });
  else if (type === 'prompt') {
    reply({});
    send({ type: 'agent_start' });
    fs.writeFileSync(file, JSON.stringify(header) + '\n');
    const native = [], bridge = [];
    for (const toolName of ['write', 'bash']) {
      if (!active.includes(toolName)) throw Error('inactive: ' + toolName);
      const input = toolName === 'write' ? { path: 'result.txt', content: 'test' } : { command };
      native.push(await hooks.tool_call({ toolName, input }));
    }
    for (const name of ['Write', 'Bash']) {
      try { bridge.push([name, false, (await tools.get(name).execute(crypto.randomUUID(), {})).content[0].text]); }
      catch (e) { bridge.push([name, true, e.message]); }
    }
    save({ resumed, session: header.id, file: path.basename(file), native, bridge });
    send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '完成' }] } });
    send({ type: 'agent_end' });
    send({ type: 'agent_settled', aborted: false });
  } else reply({});
}
hooks.session_shutdown?.();
`;

const agy = common + String.raw`
const cwd = path.join(arg('--gemini-dir'), 'config');
let session, resumed, url, mode;
for await (const line of lines()) {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ jsonrpc: '2.0', id, result });
  if (method === 'session/new' || method === 'session/load') {
    resumed = method === 'session/load';
    session = resumed ? params.sessionId : crypto.randomUUID();
    url = params.mcpServers.find(s => s.name === 'cosyee')?.url;
    reply({ sessionId: session, models: { currentModelId: 'sonnet-low' } });
  } else if (method === 'session/prompt') {
    const native = [], bridge = [];
    const entry = JSON.parse(fs.readFileSync(path.join(cwd, 'hooks.json'))).cosyeeMain;
    const hook = entry.PreToolUse[0].hooks[0].command;
    if (!entry.enabled || hook !== '"' + process.execPath + '" ./cosyee-main.mjs') throw Error('missing hook');
    for (const name of ['write_file', 'run_command']) {
      const args = name === 'write_file' ? { TargetFile: 'result.txt', CodeContent: 'test' } : { CommandLine: command };
      const input = JSON.stringify({ conversationId: session, hookEventName: 'PreToolUse', toolCall: { name, args } });
      native.push(JSON.parse(execFileSync(process.execPath, ['cosyee-main.mjs'], { cwd, input, encoding: 'utf8' })));
    }
    for (const name of ['Write', 'Bash']) {
      const body = JSON.stringify({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: {} } });
      const { result } = await (await fetch(url, { method: 'POST', body })).json();
      bridge.push([name, !!result.isError, result.content[0].text]);
    }
    save({ resumed, session, mode, native, bridge });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: session, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } } } });
    reply({ stopReason: 'end_turn' });
  } else {
    if (method === 'session/set_mode') mode = params.modeId;
    if (id !== undefined) reply({});
  }
}
`;

it.each(['pi', 'agy'] as const)('%s 计划新建及重启续聊拒绝原生和宿主写入、命令工具，切自动后放行', async engine => {
  const f = crashFixture('codex');
  const file = path.join(f.root, engine + '.mjs');
  fs.writeFileSync(file, engine === 'pi' ? pi : agy);
  const cli = { command: process.execPath, args: [file] };
  const calls: string[] = [];
  const create = assemble.createLocalDualRuntime;
  const createHost = agyHost.createAgyHost;
  vi.spyOn(agyHost, 'createAgyHost').mockImplementation(o => Object.defineProperty(createHost(o), 'cli', { value: cli }));
  vi.spyOn(assemble, 'createLocalDualRuntime').mockImplementation(o => {
    const home = o.codexAccounts.accountFor('a')!.dir!;
    return create({ ...o, ...(engine === 'pi' ? {
      piLaunch: () => ({ ...cli, dir: home }),
      piAdapter: createPiAdapter({ machine: 'local', locate: async () => cli,
        accounts: async () => [{ id: 'a', label: 'A', home, state: 'ready', isDefault: true }],
        install: async () => ({ kind: 'npm', package: 'fake', version: '1.0.0', bin: 'fake' }) }),
    } : { agy: { accounts: o.codexAccounts as never } }),
    createAppTools(options) {
      const tools = o.createAppTools(options);
      const resolve = tools.resources.resolve.bind(tools.resources);
      tools.resources.resolve = async r => {
        const result = await resolve(r);
        result.resources.cosyeeTools.push(...([['Write', 'edit'], ['Bash', 'shell']] as const)
          .map(([name, category]) => ({ name, category, description: name, inputSchema: { type: 'object' } })));
        return result;
      };
      tools.callTool = async ({ name }) => {
        calls.push(name);
        return { content: [{ type: 'text', text: '执行:' + name }] };
      };
      return tools;
    } });
  });
  const answers = path.join(f.root, 'answers');
  const rows = () => fs.existsSync(answers) ? fs.readFileSync(answers, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  async function say(h: Host, n: number) {
    const permissionMode = n === 3 ? 'auto' : 'plan';
    const config = { ...CONFIG, model: engine === 'pi' ? 'test/sonnet' : 'sonnet', permissionMode } as const;
    if (n === 2) expect(h.manager['configs']!.get(SID)?.permissionMode).toBe('plan');
    else h.manager['configs']!.set(SID, config);
    h.manager['sendInternal'](SID, h.cwd, '第' + n + '轮', h.manager['configs']!.get(SID)!,
      { msgId: crypto.randomUUID(), mode: 'later', isNew: n === 1 });
    await until(() => h.errors.length || h.stop || h.manager['runners'].get(SID)?.status === 'idle' && rows().length >= n,
      engine + ' 第' + n + '轮未结束');
    expect(h.errors).toEqual([]);
    expect(h.stop).toBeNull();
    expect(rows()).toHaveLength(n);
    const row = rows()[n - 1];
    expect(row.session).toBeTruthy();
    expect(row.session).toBe(rows()[0].session);
    expect(row.resumed).toBe(n !== 1);
    if (engine === 'pi') expect(row.file).toBe(SID + '.jsonl');
    else expect(row.mode).toBe(permissionMode);
    const denied = engine === 'pi' ? { block: true, reason: '工具已禁用' } : { decision: 'deny', reason: 'Tool disabled by host policy.' };
    const allowed = engine === 'pi' ? null : { decision: 'allow' };
    expect(row.native).toEqual(n === 3 ? [allowed, allowed] : [denied, denied]);
    const error = engine === 'pi' ? '计划模式禁止执行' : '工具已停用';
    expect(row.bridge).toEqual(n === 3 ? [['Write', false, '执行:Write'], ['Bash', false, '执行:Bash']]
      : [['Write', true, error], ['Bash', true, error]]);
    expect(calls).toEqual(n === 3 ? ['Write', 'Bash'] : []);
  }
  function boot(from?: string) {
    const h = f.boot(from);
    if (engine === 'pi') Object.assign(h.manager, { piV2: true });
    if (!from) h.engines.set(SID, { engine, accountId: 'a' });
    return h;
  }
  try {
    const first = boot();
    await say(first, 1);
    await first.close();
    const next = boot(first.home);
    await say(next, 2);
    await say(next, 3);
  } finally {
    try { await f.dispose(); } finally { vi.restoreAllMocks(); }
  }
}, 60_000);
