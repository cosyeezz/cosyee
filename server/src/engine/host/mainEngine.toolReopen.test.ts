import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { DriverSession } from '../contract.js';
import * as agyHost from '../adapters/agy/host.js';
import { createPiAdapter } from '../adapters/pi/index.js';
import * as assemble from './assemble.js';
import { CONFIG, crashFixture, SID, until, untilTurn } from './crashFixture.js';

// 主会话启动时停用一个自带工具，之后经 Manager 的正式入口重新打开。
// 真 Manager、真 DualApplication、真适配器，只有命令行是假的。
const TOOL = 'mcp__cosyee__session_send';

const piSource = String.raw`
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
if (process.argv.includes('--version')) { console.log('0.55.0'); process.exit(0); }
const arg = f => process.argv.includes(f) ? process.argv[process.argv.indexOf(f) + 1] : undefined;
const trace = m => fs.appendFileSync(process.env.TEST_CLI_TRACE, JSON.stringify(m) + '\n');
const send = m => console.log(JSON.stringify(m));
const file = arg('--session'), hooks = {}, tools = new Map();
let active = ['read', 'bash', 'edit', 'write'];
for (const name of active) tools.set(name, { name });
if (arg('-e')) {
  const ext = await import(pathToFileURL(arg('-e')));
  ext.default({ on: (name, fn) => hooks[name] = fn, registerTool: tool => tools.set(tool.name, tool),
    getAllTools: () => [...tools.values()], getActiveTools: () => active, setActiveTools: names => active = names });
  await hooks.session_start?.();
}
const model = { provider: 'test', id: 'sonnet', name: 'Sonnet', reasoning: true, contextWindow: 200000 };
trace({ start: file, resume: fs.existsSync(file) });
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  const reply = data => send({ type: 'response', success: true, id: msg.id, data });
  if (msg.type === 'get_state') reply({ sessionFile: file, model, thinkingLevel: 'low' });
  else if (msg.type === 'get_available_models') reply({ models: [model] });
  else if (msg.type === 'get_available_thinking_levels') reply({ levels: ['low'] });
  else if (msg.type === 'get_session_stats') reply({ contextUsage: { tokens: 3500, contextWindow: 200000 } });
  else if (msg.type === 'prompt') {
    trace({ user: msg.message });
    reply({}); send({ type: 'agent_start' });
    if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ type: 'session', id: 'pi-s1', cwd: process.cwd() }) + '\n');
    const done = () => {
      send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 3, output: 5, totalTokens: 8 } } });
      send({ type: 'agent_end' }); send({ type: 'agent_settled', aborted: false });
    };
    if (!msg.message.includes('HOLD')) done();
    else { const timer = setInterval(() => { if (fs.existsSync(process.env.TEST_CLI_RELEASE)) { clearInterval(timer); done(); } }, 20); }
  } else reply({});
}
hooks.session_shutdown?.();
`;

const agySource = String.raw`
import fs from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
const trace = m => fs.appendFileSync(process.env.TEST_CLI_TRACE, JSON.stringify(m) + '\n');
const send = m => console.log(JSON.stringify(m));
let sid = 'ec33ebf9-0cba-4100-8142-c61503f6c587';
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  else if (method === 'session/new' || method === 'session/load') {
    if (method === 'session/load') sid = params.sessionId;
    trace({ start: sid, resume: method === 'session/load' });
    reply({ sessionId: sid, models: { currentModelId: 'sonnet-low', availableModels: [{ modelId: 'sonnet-low', name: 'Sonnet' }] } });
  } else if (method === 'session/prompt') {
    const text = params.prompt.map(p => p.text || '').join('');
    trace({ user: text });
    const done = () => {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
      reply({ stopReason: 'end_turn' });
    };
    if (!text.includes('HOLD')) done();
    else { const timer = setInterval(() => { if (fs.existsSync(process.env.TEST_CLI_RELEASE)) { clearInterval(timer); done(); } }, 20); }
  } else if (id !== undefined) reply({});
}
`;

type Family = 'codex' | 'pi' | 'agy';
let f: ReturnType<typeof crashFixture>;
afterEach(async () => { try { await f.dispose(); } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); } });

function boot(engine: Family) {
  f = crashFixture('codex');
  const release = path.join(f.root, 'release');
  vi.stubEnv('TEST_CLI_RELEASE', release);
  if (engine === 'codex') {
    // 共用的假 Codex 只能靠中断结束等待，这里需要回合正常结束。
    const file = path.join(f.root, 'codex.cjs');
    const source = fs.readFileSync(file, 'utf8');
    const hold = "if (text.includes('HOLD')) return;";
    expect(source).toContain(hold);
    fs.writeFileSync(file, source.replace(hold, () => `if (text.includes('HOLD')) {
      const timer = setInterval(() => { if (fs.existsSync(process.env.TEST_CLI_RELEASE)) { clearInterval(timer); finish(turn, 'completed'); } }, 20);
      return;
    }`));
  } else {
    const js = path.join(f.root, engine + '.mjs');
    fs.writeFileSync(js, engine === 'pi' ? piSource : agySource);
    const cli = { command: process.execPath, args: [js] };
    const createAgy = agyHost.createAgyHost;
    if (engine === 'agy') vi.spyOn(agyHost, 'createAgyHost').mockImplementation(o =>
      Object.defineProperty(createAgy(o), 'cli', { value: cli }));
    const create = assemble.createLocalDualRuntime;
    vi.spyOn(assemble, 'createLocalDualRuntime').mockImplementation((o, main) => {
      const home = o.codexAccounts.accountFor('a')!.dir!;
      return create({ ...o, ...(engine === 'agy' ? { agy: { accounts: o.codexAccounts as never } } : {
        piLaunch: () => ({ ...cli, dir: home }),
        piAdapter: createPiAdapter({ machine: 'local', locate: async () => cli,
          accounts: async () => [{ id: 'a', label: 'A', home, state: 'ready', isDefault: true }],
          install: async () => ({ kind: 'npm', package: 'fake', version: '0.55.0', bin: 'fake' }) }),
      }) }, main);
    });
  }
  const h = f.boot();
  h.sessionStore.bind(SID, { engine, accountId: 'a' });
  const runner = () => h.manager['runners'].get(SID);
  // Pi 的模型编号带提供方
  const config = { ...CONFIG, ...(engine === 'pi' && { model: 'test/sonnet' }) };
  h.sessionStore.setConfig(SID, config);
  const send = (text: string, isNew = false) => {
    const msgId = crypto.randomUUID();
    h.manager['sendInternal'](SID, h.cwd, text, config, { msgId, mode: 'later', isNew });
    return msgId;
  };
  const got = (text: string) => f.received().some(t => t.includes(text));
  return { ...h, h, runner, got, send,
    release: () => fs.writeFileSync(release, ''),
    running: (msgId: string) => untilTurn(h, 'running', msgId, '回合没有开始'),
    idle: (msgId: string) => untilTurn(h, 'idle', msgId, '会话没有回到空闲'),
    async tools() {
      const session = await h.dual.local.registry.session(SID);
      // 驱动启动时交给命令行的工具清单
      return (await (session as unknown as { live: DriverSession }).live.inventory()).tools.filter(t => t.source === 'cosyee').map(t => t.id);
    },
  };
}

for (const engine of ['codex', 'pi', 'agy'] as const) {
  for (const busy of [false, true]) {
    it(`${engine} 主会话${busy ? '回合进行中' : '空闲时'}重新打开启动时停用的工具，不报错、不关闭、能继续发消息`, async () => {
      const t = boot(engine);
      t.manager.bindSessionToolProfile(SID, { tools: { [TOOL]: false } });
      const first = t.send('第一条', true);
      await until(() => t.got('第一条'), '第一条没有送达 ' + JSON.stringify(t.errors));
      await t.idle(first);
      const runner = t.runner()!;
      const before = await t.tools();
      expect(before.length).toBeGreaterThan(0);
      expect(before).not.toContain(TOOL);
      const second = busy && t.send('HOLD 第二条');
      if (second) {
        await until(() => t.got('HOLD 第二条'), '第二条没有送达');
        await t.running(second);
      }
      const changed = await t.manager.applyToolProfile({ tools: { [TOOL]: true } }, 'session', SID)
        .then(() => 'ok', error => String(error?.message ?? error));
      if (second) { t.release(); await t.idle(second); }
      // 误关闭发生在回合结束之后的异步重启里，等够再看。
      await new Promise(done => setTimeout(done, 1_000));
      const state = { changed, same: t.runner() === runner, alive: runner.alive, errors: [...t.errors],
        stop: t.h.stop?.kind ?? null, starts: f.starts().length };
      const third = t.send('第三条');
      await until(() => t.got('第三条'), '第三条没有送达 ' + JSON.stringify(state));
      await t.idle(third);
      expect(state).toMatchObject({ changed: 'ok', same: true, alive: true, errors: [], stop: null });
      expect(t.errors).toEqual([]);
    }, 40_000);
  }
}
