import fs from 'node:fs';
import path from 'node:path';

// 合成 CLI 只证明 Cosyee 侧行为，不证明官方 CLI 兼容性。只记录测试标记和目录，不记录凭据或工具地址。
const script = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const argv = process.argv.slice(2);
const engine = path.basename(__filename, '.cjs');
const pi = engine === 'pi';
const env = process.env;
const log = (kind, fields = {}) => fs.appendFileSync(path.join(__dirname, process.pid + '.jsonl'),
  JSON.stringify({ kind, engine, pid: process.pid, ...fields }) + '\n');
// 进程号会被系统复用，测试凭这个管道判断本进程是否还在。
const alive = process.platform === 'win32' ? '\\\\.\\pipe\\cosyee-accept-' + randomUUID() : path.join(__dirname, process.pid + '.sock');
require('node:net').createServer(s => s.destroy()).listen(alive).unref();
log('start', { alive });
if (argv.includes('--version')) { console.log(pi ? '0.80.0' : 'codex-cli 0.177.1'); process.exit(0); }
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('close', () => process.exit(0));
if (!pi && argv.includes('login')) {
  if (argv.includes('--with-api-key')) lines.once('line', key => {
    fs.writeFileSync(path.join(env.CODEX_HOME, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: key }));
    process.exit(0);
  });
  else { console.error('Logged in using an API key'); process.exit(0); }
  return;
}
const write = data => process.stdout.write(JSON.stringify(data) + '\n');
const sessions = new Map();
const model = { provider: 'openai', id: 'gpt-5', name: 'gpt-5', reasoning: true, contextWindow: 128000, input: ['text'] };
const hooks = {}, tools = new Map();
let active = [];
async function extensions() {
  const api = { on: (name, fn) => hooks[name] = fn, registerTool: t => tools.set(t.name, t),
    registerCommand() {}, getAllTools: () => [...tools.values()], getActiveTools: () => active,
    setActiveTools: names => active = names };
  for (let i = 0; i < argv.length; i++) if (argv[i] === '-e') {
    const file = argv[++i];
    if (!['cosyee-pi.mjs', 'cosyee-reload-models.mjs'].includes(path.basename(file))) throw Error('unexpected extension');
    (await import(pathToFileURL(file).href)).default(api);
  }
  await hooks.session_start();
  sessions.set(env.COSYEE_SESSION_ID, { names: active });
}
const boot = pi ? extensions() : Promise.resolve();
async function mcp(url, method, params) {
  if (new URL(url).hostname !== '127.0.0.1') throw Error('non-local MCP');
  const response = await fetch(url, { method: 'POST', redirect: 'error', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const frame = await response.json();
  if (frame.error) throw Error(frame.error.message);
  return frame.result;
}
async function invoke(s, name, args, id) {
  if (!s.names.includes(name)) throw Error('missing tool: ' + name);
  if (!pi) return mcp(s.url, 'tools/call', { name, arguments: args, _meta: { toolUseId: id } });
  const gate = await hooks.tool_call({ toolName: name, input: args });
  if (gate?.block) throw Error(gate.reason);
  try { return await tools.get(name).execute(id, args, s.abort.signal); }
  catch (e) { return { isError: true, content: [{ text: e.message }] }; }
}
async function receive(m) {
  await boot;
  const p = m.params || {}, method = m.method || m.type;
  const reply = (data = {}) => write(pi ? { type: 'response', id: m.id, command: method, success: true, data } : { id: m.id, result: data });
  const threadId = pi ? env.COSYEE_SESSION_ID : p.threadId || randomUUID();
  const notify = (method, params) => write({ method, params: { threadId, ...params } });
  const s = sessions.get(threadId);
  switch (method) {
    case 'initialized': return;
    case 'initialize': return reply({ userAgent: 'codex/0.177.1' });
    case 'config/read': return reply({ config: { mcp_servers: {} } });
    case 'account/read': return reply({ account: { type: 'apiKey' } });
    case 'model/list': return reply({ data: [{ model: model.id, id: model.id, isDefault: true,
      inputModalities: ['text'], supportedReasoningEfforts: ['low','medium'], defaultReasoningEffort: 'low' }] });
    case 'thread/resume': case 'thread/start': {
      const url = p.config?.['mcp_servers.cosyee']?.url;
      const names = url ? (await mcp(url, 'tools/list', {})).tools.map(t => t.name) : [];
      sessions.set(threadId, { url, names });
      log(method, { threadId, names });
      return reply({ thread: { id: threadId }, model: model.id });
    }
    case 'get_state': return reply({ model, thinkingLevel: 'low' });
    case 'get_available_models': return reply({ models: [model] });
    case 'get_available_thinking_levels': return reply({ levels: ['low','medium'] });
    case 'set_model': return reply(model);
    case 'abort': case 'turn/interrupt':
      log('cancel', { tag: s.tag });
      s.abort.abort(); reply();
      return pi ? write({ type: 'agent_settled', aborted: true }) : notify('turn/completed', { turn: { id: s.turn, status: 'interrupted' } });
    case 'steer': case 'turn/steer': {
      // 忙碌回合可直接接收终态通知，不能把纠偏当成空响应或另开一个回合。
      const text = pi ? m.message : p.input.map(b => b.text).join('\n');
      log('request', { tag: 'steer', text, threadId, id: pi ? m.id : p.clientUserMessageId });
      return reply(pi ? {} : { turnId: p.expectedTurnId });
    }
    case 'turn/start': case 'prompt': break;
    default: return reply();
  }
  const text = pi ? m.message : p.input.map(b => b.text).join('\n');
  const tag = text.match(/ACCEPT:[\w-]+/)?.[0] || 'other';
  log('request', { tag, text: text.slice(-2048), threadId, home: env.CODEX_HOME, agent: env.PI_CODING_AGENT_DIR,
    leaked: !!(env.OPENAI_API_KEY || env.ANTHROPIC_API_KEY), id: pi ? m.id : p.clientUserMessageId });
  if (tag.startsWith('ACCEPT:crash-')) process.exit(11);
  if (pi && argv.includes('--session')) {
    const file = argv[argv.indexOf('--session') + 1];
    if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ type: 'session', id: threadId, cwd: process.cwd() }) + '\n');
    fs.appendFileSync(file, JSON.stringify({ type: 'message', message: { role: 'user', content: text } }) + '\n');
  }
  const turnId = randomUUID();
  Object.assign(s, { tag, turn: turnId, abort: new AbortController() });
  reply({ turn: { id: turnId } });
  if (pi) write({ type: 'agent_start' }); else notify('turn/started', { turn: { id: turnId } });
  const token = tag.split('-').at(-1);
  if (tag === 'ACCEPT:hold-live') {
    const delta = 'partial-owner-only';
    if (pi) write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } });
    else notify('item/agentMessage/delta', { turnId, itemId: turnId, delta });
  }
  if (tag.includes('hold-')) return;
  let answer = 'answer-' + token;
  if (/^ACCEPT:(dispatch|busy|inspect|read|background)-/.test(tag)) {
    const target = text.match(/target=([\w-]+)/)?.[1];
    const background = tag.includes('background-');
    const name = tag.includes('inspect-') ? 'AgentCancel' : tag.includes('read-') ? 'AgentResult' : 'AgentStart';
    const args = name === 'AgentCancel' ? { session_id: target, task_id: text.match(/task=(task_[\da-f]+)/)?.[1] } : name === 'AgentResult' ? { result_id: target } :
      { type: 'implement', description: token, account_id: text.match(/owner=([\w-]+)/)?.[1],
        prompt: 'ACCEPT:' + (background || tag.includes('busy-') ? 'hold-' : 'child-') + token };
    const result = await invoke(s, name, args, 'call_' + token);
    const body = result.content.map(c => c.text).join('\n');
    log('tool', { tag, body, name, error: !!result.isError, threadId });
    if (s.turn !== turnId || s.abort.signal.aborted) return;
    answer = body;
  }
  if (pi) {
    write({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: answer }], stopReason: 'stop' } });
    write({ type: 'agent_settled' });
  } else {
    notify('item/agentMessage/delta', { turnId, itemId: turnId, delta: answer });
    notify('item/completed', { turnId, item: { id: turnId, type: 'agentMessage', text: answer } });
    notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
  }
}
function fail(e) { log('failure', { error: String(e) }); process.exit(2); }
boot.catch(fail);
lines.on('line', line => receive(JSON.parse(line)).catch(fail));
`;

export type Engine = 'codex' | 'pi';
export function install(root: string, engine: Engine) {
  const js = path.join(root, engine + '.cjs');
  fs.writeFileSync(js, script);
  const win = process.platform === 'win32';
  const bin = path.join(root, engine + (win ? '.cmd' : '-cli'));
  fs.writeFileSync(bin, win ? `@"${process.execPath}" "${js}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  return bin;
}
