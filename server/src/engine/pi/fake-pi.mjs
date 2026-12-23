import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

const arg = flag => {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
};
const log = obj => fs.appendFileSync('rpc.jsonl', JSON.stringify(obj) + '\n');
const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const hooks = {};
const tools = new Map();
const excludeTools = (arg('--exclude-tools') ?? '').split(',').map(s => s.trim()).filter(Boolean);
const excludeSet = new Set(excludeTools);
const nativeBuiltins = ['tool_search', 'read', 'bash', 'edit', 'write', 'grep', 'find', 'powershell', 'ls'];
for (const name of nativeBuiltins) {
  if (!excludeSet.has(name)) tools.set(name, { name });
}
let activeTools = (process.env.FAKE_PI_RESTORED_ACTIVE
  ? JSON.parse(process.env.FAKE_PI_RESTORED_ACTIVE)
  : ['read', 'bash', 'edit', 'write']).filter(name => tools.has(name));
const extensionPaths = [];
for (let i = 0; i < process.argv.length; i++) {
  if (process.argv[i] === '-e' && process.argv[i + 1]) extensionPaths.push(process.argv[i + 1]);
}
let sessionFile = arg('--session');
const load = () => {
  if (!fs.existsSync(sessionFile)) return [];
  const raw = fs.readFileSync(sessionFile, 'utf8');
  if (raw.startsWith('{')) {
    const [header, ...rows] = raw.trimEnd().split('\n').map(line => JSON.parse(line));
    if (header.type !== 'session') throw Error('invalid session');
    return rows.map(row => row.message);
  }
  return JSON.parse(raw);
};
const save = () => fs.writeFileSync(sessionFile, JSON.stringify(messages));
let messages = load();
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const noWindow = process.env.FAKE_PI_NO_WINDOW === '1';
const baseModels = [
  { provider: 'test', id: 'one', name: 'one', reasoning: true, contextWindow: 10000, input: ['text', 'image'] },
  { provider: 'test', id: 'two', name: 'two', reasoning: true, contextWindow: 20000, input: ['text', 'image'],
    thinkingLevelMap: { xhigh: 'xhigh' } },
  { provider: 'test', id: 'plain', name: 'plain', reasoning: false, contextWindow: 32000, input: ['text'] },
];
const modelSpecs = (process.env.FAKE_PI_MODELS ? JSON.parse(process.env.FAKE_PI_MODELS) : baseModels).map(m =>
  noWindow ? (({ contextWindow, ...rest }) => rest)(m) : m);
const readCustomModels = () => {
  const dir = process.env.PI_CODING_AGENT_DIR;
  if (!dir) return { models: [], error: null };
  const file = path.join(dir, 'models.json');
  if (!fs.existsSync(file)) return { models: [], error: null };
  try {
    const root = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const provider = root?.providers?.['cosyee-custom'];
    if (!provider || typeof provider !== 'object') return { models: [], error: null };
    const models = (Array.isArray(provider.models) ? provider.models : [])
      .filter(m => m && typeof m.id === 'string' && m.id)
      .map(m => ({
        ...m, provider: 'cosyee-custom', name: m.name || m.id, reasoning: m.reasoning === true,
        contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : 128000,
        input: Array.isArray(m.input) ? m.input : ['text'],
      }));
    return { models, error: null };
  } catch (e) {
    return { models: [], error: e instanceof Error ? e.message : String(e) };
  }
};
let customModels = readCustomModels().models;
const candidateModels = () => [...modelSpecs, ...customModels];
const availableModels = () => noWindow ? [model] : candidateModels();
const modelLevels = m => {
  if (m?.reasoning !== true) return ['off'];
  const map = m.thinkingLevelMap && typeof m.thinkingLevelMap === 'object' ? m.thinkingLevelMap : null;
  if (!map) return ['off', 'minimal', 'low', 'medium', 'high'];
  const out = [];
  for (const level of ['off', 'minimal', 'low', 'medium', 'high']) {
    if (map[level] !== null && !out.includes(level)) out.push(level);
  }
  for (const [rawKey, value] of Object.entries(map)) {
    if (value === null || value === undefined) continue;
    const key = String(rawKey).trim().toLowerCase();
    const level = key === 'none' ? 'off' : key;
    if (level && !out.includes(level)) out.push(level);
  }
  return out;
};
const clampLevel = (m, want) => {
  const levels = modelLevels(m);
  const level = want === 'none' ? 'off' : want;
  if (levels.includes(level)) return level;
  const from = THINKING_LEVELS.indexOf(level);
  if (from < 0) return levels[0];
  return levels.reduce((best, item) =>
    Math.abs(THINKING_LEVELS.indexOf(item) - from) < Math.abs(THINKING_LEVELS.indexOf(best) - from) ? item : best);
};
let model = noWindow
  ? { provider: 'test', id: 'unknown-model', reasoning: true }
  : candidateModels().find(m => m.id === arg('--model') && (!arg('--provider') || m.provider === arg('--provider')))
    ?? modelSpecs[0];
let thinkingLevel = clampLevel(model, arg('--thinking') ?? 'low');
log({ sessionFile, prompt: fs.readFileSync(arg('--append-system-prompt'), 'utf8'),
  session: process.env.COSYEE_SESSION_ID, caller: process.env.COSYEE_BROWSER_CALLER,
  excludeTools,
  canonicalTools: process.env.COSYEE_PI_CANONICAL_TOOLS ? JSON.parse(process.env.COSYEE_PI_CANONICAL_TOOLS) : null,
  bootActiveNative: process.env.COSYEE_PI_BOOT_ACTIVE_NATIVE ? JSON.parse(process.env.COSYEE_PI_BOOT_ACTIVE_NATIVE) : null });
const commands = new Map();
const piStub = {
  on(name, fn) { hooks[name] = fn; },
  registerTool(tool) { tools.set(tool.name, tool); },
  registerCommand(name, options) { commands.set(name, options); },
  getAllTools() { return [...tools.values()]; },
  getActiveTools() { return [...activeTools]; },
  setActiveTools(names) { activeTools = names.filter(n => tools.has(n)); },
  sendMessage(msg, options) { log({ msg, options }); },
};
for (const extPath of extensionPaths) {
  if (process.env.FAKE_PI_NO_RELOAD_COMMAND === '1' && extPath.includes('cosyee-reload')) continue;
  const { default: extension } = await import(pathToFileURL(extPath));
  extension(piStub);
}
const fakeModelRegistry = {
  async refresh() {
    const loaded = readCustomModels();
    if (loaded.error) throw new Error(loaded.error);
    customModels = loaded.models;
    if (model && model.provider === 'cosyee-custom') {
      const next = customModels.find(m => m.id === model.id);
      if (next) {
        model = next;
        thinkingLevel = clampLevel(model, thinkingLevel);
      }
    }
    return { aborted: false, errors: new Map() };
  },
  getError() { return null; },
};
const lines = createInterface({ input: process.stdin });
lines.on('line', line => void handle(JSON.parse(line)));
const start = hooks.session_start();

function finish(aborted = false) {
  send({ type: 'agent_end' });
  send({ type: 'agent_settled', aborted });
}

let cancelPreflight;
async function handle(cmd) {
  await start;
  log(cmd);
  const reply = data => send({ type: 'response', success: true, id: cmd.id, data });
  if (cmd.type === 'prompt' && typeof cmd.message === 'string' && cmd.message.startsWith('/')) {
    const name = cmd.message.slice(1).split(/\s+/)[0];
    const command = commands.get(name);
    if (command && typeof command.handler === 'function') {
      await command.handler(cmd.message.slice(1 + name.length).trim(), { modelRegistry: fakeModelRegistry });
      return reply({ disposition: 'handled' });
    }
  }
  switch (cmd.type) {
    case 'get_state': return reply({ sessionFile, model, thinkingLevel });
    case 'get_available_models': return reply({ models: availableModels() });
    case 'get_commands': return reply({
      commands: [...commands].map(([name, options]) => ({
        name, description: options?.description ?? '', source: 'extension',
      })),
    });
    case 'get_available_thinking_levels': return reply({ levels: modelLevels(model) });
    case 'set_model': {
      const found = candidateModels().find(m => m.provider === cmd.provider && m.id === cmd.modelId);
      if (!found) {
        send({ type: 'response', success: false, id: cmd.id, command: 'set_model',
          error: `Model not found: ${cmd.provider}/${cmd.modelId}` });
        return;
      }
      model = found;
      thinkingLevel = clampLevel(model, thinkingLevel);
      return reply(model);
    }
    case 'set_thinking_level':
      if (process.env.FAKE_PI_IGNORE_LEVEL !== '1') thinkingLevel = clampLevel(model, cmd.level);
      return reply({});
    case 'get_session_stats': return reply(fs.existsSync('stats.json') ? JSON.parse(fs.readFileSync('stats.json', 'utf8')) : {});
    case 'get_fork_messages': return reply({ messages });
    case 'clone':
      sessionFile += '.clone';
      save();
      return reply({});
    case 'fork':
      sessionFile += '.fork';
      messages = messages.slice(0, Number(cmd.entryId));
      save();
      return reply({});
    case 'switch_session':
      sessionFile = cmd.sessionPath;
      messages = load();
      return reply({});
    case 'abort':
      cancelPreflight?.();
      cancelPreflight = undefined;
      reply({});
      return finish(true);
    case 'prompt':
    case 'steer':
      if (cmd.message === 'cancel-preflight') {
        cancelPreflight = () => {
          send({ type: 'compaction_end', aborted: true });
          reply({});
        };
        return send({ type: 'compaction_start', reason: 'threshold' });
      }
      if (cmd.message === 'slow-preflight') {
        send({ type: 'compaction_start', reason: 'threshold' });
        await new Promise(resolve => setTimeout(resolve, 450));
        send({ type: 'compaction_end', result: { summary: 'summary' } });
      }
      messages.push({ entryId: String(messages.length), text: cmd.message });
      save();
      reply({});
      if (cmd.type === 'prompt') send({ type: 'agent_start' });
      if (cmd.message === 'hold') return;
      if (cmd.message === 'plan') {
        await tools.get('EnterPlanMode').execute('enter', {});
        for (const [toolName, command] of [['write'], ['edit'], ['bash', 'ls'], ['bash', 'ls > x']]) {
          const gate = await hooks.tool_call({ toolName, input: { command } });
          log({ toolName, blocked: !!gate?.block });
        }
        const res = await tools.get('ExitPlanMode').execute('exit', { plan: 'Test plan' });
        log({ plan: res.content[0].text });
      }
      send({ type: 'message_start', message: { role: 'assistant' } });
      if (cmd.message === 'limit') {
        send({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '429 quota exceeded' } });
        return finish();
      }
      const update = (type, contentIndex, data) => send({ type: 'message_update', assistantMessageEvent: { type, contentIndex, ...data } });
      update('thinking_delta', 0, { delta: 'think' });
      update('text_delta', 1, { delta: 'hello' });
      update('toolcall_start', 2, { id: 'read1', toolName: 'read' });
      update('toolcall_delta', 2, { delta: '{"path":"file"}' });
      send({ type: 'message_end', message: { role: 'assistant', usage: { input: 8, output: 4 } } });
      send({ type: 'tool_execution_start', toolName: 'read', toolCallId: 'read1', args: { path: 'file' } });
      send({ type: 'tool_execution_update', toolCallId: 'read1', partialResult: 'partial' });
      let content = [{ type: 'text', text: 'file' }];
      if (cmd.message === 'large-result') {
        content = [{ type: 'text', text: 'x'.repeat(1800) }, { type: 'image', data: 'AA==', mimeType: 'image/png' }];
        const patch = await hooks.tool_result({ toolName: 'read', toolCallId: 'read1', isError: false, content });
        content = patch?.content ?? content;
        log({ modelContent: content });
      }
      send({ type: 'tool_execution_end', toolCallId: 'read1', result: { content } });
      return finish();
    case 'test_gate':
      return reply((await hooks.tool_call({ toolName: cmd.toolName, input: cmd.input ?? {} })) ?? {});
    case 'test_call_tool': {
      const tool = tools.get(cmd.name);
      if (!tool?.execute) return reply({ ok: false, error: 'missing tool' });
      try {
        const res = await tool.execute('test-call-1', cmd.args ?? {});
        return reply({ ok: true, result: res });
      } catch (e) {
        return reply({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    case 'test_state_tools':
      return reply({ allTools: [...tools.keys()], activeTools: [...activeTools] });
    case 'test_disconnect_ws':
      hooks.session_shutdown?.();
      return reply({});
    case 'compact':
      send({ type: 'compaction_start', reason: 'manual' });
      send({ type: 'compaction_end', result: { summary: 'summary' } });
      return reply({});
    default: reply({});
  }
}
