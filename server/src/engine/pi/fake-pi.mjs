import fs from 'node:fs';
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
const { default: extension } = await import(pathToFileURL(arg('-e')));
let sessionFile = arg('--session');
const load = () => fs.existsSync(sessionFile) ? JSON.parse(fs.readFileSync(sessionFile, 'utf8')) : [];
const save = () => fs.writeFileSync(sessionFile, JSON.stringify(messages));
let messages = load();
const model = process.env.FAKE_PI_NO_WINDOW === '1'
  ? { provider: 'test', id: 'unknown-model' }
  : { provider: 'test', id: 'one', contextWindow: 10000 };
log({ sessionFile, prompt: fs.readFileSync(arg('--append-system-prompt'), 'utf8'),
  session: process.env.COSYEE_SESSION_ID, caller: process.env.COSYEE_BROWSER_CALLER,
  excludeTools,
  canonicalTools: process.env.COSYEE_PI_CANONICAL_TOOLS ? JSON.parse(process.env.COSYEE_PI_CANONICAL_TOOLS) : null,
  bootActiveNative: process.env.COSYEE_PI_BOOT_ACTIVE_NATIVE ? JSON.parse(process.env.COSYEE_PI_BOOT_ACTIVE_NATIVE) : null });
extension({
  on(name, fn) { hooks[name] = fn; },
  registerTool(tool) { tools.set(tool.name, tool); },
  getAllTools() { return [...tools.values()]; },
  getActiveTools() { return [...activeTools]; },
  setActiveTools(names) { activeTools = names.filter(n => tools.has(n)); },
  sendMessage(msg, options) { log({ msg, options }); },
});
const lines = createInterface({ input: process.stdin });
lines.on('line', line => void handle(JSON.parse(line)));
const start = hooks.session_start();

function finish(aborted = false) {
  send({ type: 'agent_end' });
  send({ type: 'agent_settled', aborted });
}

async function handle(cmd) {
  await start;
  log(cmd);
  const reply = data => send({ type: 'response', success: true, id: cmd.id, data });
  switch (cmd.type) {
    case 'get_state': return reply({ sessionFile, model, thinkingLevel: 'low' });
    case 'get_available_models': return reply({ models: [model] });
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
      reply({});
      return finish(true);
    case 'prompt':
    case 'steer':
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
      send({ type: 'tool_execution_end', toolCallId: 'read1', result: { content: [{ type: 'text', text: 'file' }] } });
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
