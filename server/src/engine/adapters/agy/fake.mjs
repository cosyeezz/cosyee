import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';

let sessionId = '';
const models = { currentModelId: 'gemini-4-hydrogen-low' };
const send = obj => console.log(JSON.stringify({ jsonrpc: '2.0', ...obj }));
const update = (sessionUpdate, extra) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...extra } } });
const chunk = text => update('agent_message_chunk', { content: { type: 'text', text } });
const end = (id, stopReason = 'end_turn') => send({ id, result: { stopReason, usage: { inputTokens: 17, outputTokens: 3 } } });
function preToolUse(name, args = {}) {
  const input = JSON.stringify({ conversationId: sessionId, hookEventName: 'PreToolUse', toolCall: { name, args } });
  for (const script of ['cosyee-tool-guard.mjs', 'cosyee-main.mjs']) {
    const output = execFileSync(process.execPath, [script], { cwd: 'config', input, encoding: 'utf8' });
    const { decision, reason } = JSON.parse(output);
    if (decision === 'deny') throw Error('tool call denied by pre-tool hook: ' + (reason ?? ''));
  }
}

// 按给定步骤依次回放：真实命令行的帧、钩子调用和任务日志
async function play(id, steps) {
  for (const step of steps) {
    if (step.update) update(step.update, step);
    if (step.log !== undefined) {
      const dir = `a/brain/${sessionId}/.system_generated/tasks`;
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${dir}/task-${step.log}.log`, 'tick');
    }
    if (step.hook) {
      const output = execFileSync(process.execPath, ['cosyee-main.mjs'], { cwd: 'config', encoding: 'utf8',
        input: JSON.stringify({ conversationId: sessionId, ...step.hook }) });
      appendFileSync('wire', JSON.stringify({ hookReply: JSON.parse(output) }) + '\n');
    }
    if (step.wait) await new Promise(r => setTimeout(r, step.wait));
    if (step.hold) { waiting = id; return; }
    if (step.error) return send({ id, error: { code: -32000, message: step.error } });
  }
  const usage = steps.find(s => s.usage)?.usage;
  send({ id, result: { stopReason: 'end_turn', ...(usage && { usage }) } });
}

let waiting;
const rejectOnce = new Set();
const argv = process.argv.slice(2);
const argValue = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const agentName = argValue('--agent');
const logFile = argValue('--log-file');
const logLine = (text) => { if (logFile) appendFileSync(logFile, text + '\n'); else process.stderr.write(text + '\n'); };
appendFileSync('wire', JSON.stringify({ argv, hook: process.env.COSYEE_AGY_MAIN_HOOK,
  caller: process.env.COSYEE_BROWSER_CALLER, sid: process.env.COSYEE_SESSION_ID, pid: process.pid,
  agent: agentName ?? null, autoCompact: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? null }) + '\n');
let attempts = 0;
let initialized = false;
for await (let line of createInterface({ input: process.stdin })) {
  const { method, id, params, result } = JSON.parse(line);
  if (method === 'session/prompt') {
    const conversationId = params.sessionId;
    line = JSON.stringify({ method, id, params, conversationId, registered: existsSync('config/cosyee-main-hooks/' + conversationId + '.json') });
  }
  appendFileSync('wire', line + '\n');
  if (method === 'test/disconnect') process.exit(1);
  if (method === 'test/rejectOnce') {
    for (const name of params.methods) rejectOnce.add(name);
    send({ id, result: {} });
  } else if (rejectOnce.delete(method)) {
    send({ id, error: { code: -32602, message: 'Rejected ' + method } });
  } else if (method === 'test/finishTool') {
    update('tool_call_update', { toolCallId: 'long', status: 'completed' });
    send({ id, result: {} });
  } else if (!method) {
    chunk(JSON.stringify(result));
    end(waiting);
  } else if (method === 'initialize') {
    if (!initialized) {
      initialized = true;
      if (process.env.FAKE_AGY_FALLBACK) {
        logLine(`W session_handlers.go:157] Agent "${agentName ?? 'cosyee-x'}" not found, falling back to default`);
      }
      if (process.env.FAKE_AGY_UNKNOWN) {
        logLine('E errorreport.go:271] failed to construct executor: failed to resolve components: unknown component: tool "bad_tool" not found in registry');
      }
    }
    send({ id, result: {} });
  } else if (method === 'session/load') {
    sessionId = params.sessionId;
    chunk('discard replay');
    chunk('历史回放：用户旧问题 / 助手旧回答');
    send({ id, result: { models } });
  } else if (method === 'session/new') {
    sessionId = randomUUID();
    const initModels = process.env.FAKE_AGY_REJECT_CONFIG ? { currentModelId: 'gemini-4-hydrogen' } : models;
    send({ id, result: { sessionId, models: initModels } });
  } else if (method === 'session/set_config_option' && process.env.FAKE_AGY_REJECT_CONFIG) {
    if (process.env.FAKE_AGY_REJECT_CONFIG === 'crash') process.exit(1);
    send({ id, error: { code: -32602, message: process.env.FAKE_AGY_REJECT_CONFIG } });
  } else if (method === 'session/set_model' && params.modelId === 'unavailable') {
    send({ id, error: { code: -32602, message: 'Unknown model ID' } });
  } else if (method === 'session/fork') send({ id, result: { sessionId: 'forked' } });
  else if (method === 'session/cancel') end(waiting, 'cancelled');
  else if (method !== 'session/prompt') send({ id, result: {} });
  else {
    const text = params.prompt[0].text;
    const toolCall = text.startsWith('permission ') ? JSON.parse(text.slice(11)) : undefined;
    const pretool = text.startsWith('pretool ') ? JSON.parse(text.slice(8)) : undefined;
    try {
      if (text.startsWith('play ')) {
        // 钩子由步骤自己给出
      } else if (pretool) {
        preToolUse(pretool.name, pretool.args ?? {});
      } else if (toolCall) {
        if (toolCall.name === 'cosyee/ExitPlanMode') preToolUse('mcp_cosyee_ExitPlanMode');
      } else if (text.includes('[COSYEE_COMPACT]')) {
        // 摘要请求不执行业务工具钩子
      } else if (!text.startsWith('usage-') && !text.startsWith('ask-form') &&
        !['steer', 'ask', 'quota', 'quota-no-reset', 'unknown-component'].includes(text)) preToolUse('run_command');
    } catch (error) {
      send({ id, error: { code: -32000, message: error.message } });
      continue;
    }
    if (text.includes('[COSYEE_COMPACT]')) {
      if (text.includes('compact-fail-error')) {
        send({ id, error: { code: -32000, message: 'compact failed' } });
      } else if (text.includes('compact-fail-empty')) {
        end(id);
      } else if (text.includes('compact-fail-cancel')) {
        end(id, 'cancelled');
      } else {
        chunk('压缩摘要内容');
        end(id);
      }
    } else if (text.startsWith('play ')) {
      await play(id, JSON.parse(text.slice(5)));
    } else if (text === 'unknown-component') {
      logLine('E errorreport.go:271] failed to construct executor: failed to resolve components: unknown component: tool "bad_tool" not found in registry');
      end(id);
    } else if (text.startsWith('usage-')) {
      chunk('answer');
      update('usage_update', { used: Number(text.slice(6)), size: 1000 });
      end(id);
    } else if (text === 'wait-model' && params.prompt.length === 1) {
      waiting = id;
    } else if (text === 'model-steer' || text === 'wait-model' || text.startsWith('model-')) {
      if (text === 'model-steer') end(waiting);
      const warning = '⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M437: model not found';
      if (text === 'model-tool') update('tool_call', { toolCallId: 'done', name: 'read', status: 'completed' });
      if (text === 'model-thought') update('agent_thought_chunk', { content: { text: 'thinking' } });
      if (attempts++ < Number(process.env.MODEL_FAILURES ?? 2)) {
        chunk('⚠');
        chunk(warning.slice(1) + '\n' + warning);
        if (text === 'model-quote') chunk('\n日志说明');
      } else chunk('recovered');
      end(id);
    } else if (text === 'long') {
      waiting = id;
      update('tool_call', { toolCallId: 'long', name: 'run_command', rawInput: { CommandLine: 'echo hi' } });
    } else if (text === 'steer') {
      end(waiting);
      chunk('second');
      end(id);
    } else if (toolCall) {
      waiting = id;
      send({ id: 'perm', method: 'session/request_permission', params: {
        sessionId, toolCall, options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
      } });
    } else if (text === 'ask') {
      waiting = id;
      send({ id: 'ask', method: 'elicitation/create', params: { message: 'Which?', requestedSchema: {
        properties: { pick: { oneOf: [{ title: 'First', const: 'a' }, { title: 'Second', const: 'b' }] } },
      } } });
    } else if (text === 'ask-form') {
      waiting = id;
      send({ id: 'ask', method: 'elicitation/create', params: {
        sessionId, toolCallId: 'ask-form', mode: 'form', message: 'The agent has a question.',
        requestedSchema: { type: 'object', properties: {
          q1: { type: 'string', title: 'Which option should the probe choose?',
            oneOf: [{ const: '1', title: 'Alpha option' }, { const: '2', title: 'Beta option' }] },
          q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Which option should the probe choose?' },
        } },
      } });
    } else if (text === 'ask-form-2') {
      waiting = id;
      send({ id: 'ask', method: 'elicitation/create', params: {
        sessionId, toolCallId: 'ask-form-2', mode: 'form', message: 'The agent has 2 questions.',
        requestedSchema: { type: 'object', properties: {
          q1: { type: 'string', title: 'Which option should the probe choose?',
            oneOf: [{ const: '1', title: 'Alpha option' }, { const: '2', title: 'Beta option' }] },
          q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Which option should the probe choose?' },
          q2: { type: 'string', title: 'Which second option should the probe choose?',
            oneOf: [{ const: '1', title: 'Gamma option' }, { const: '2', title: 'Delta option' }] },
          q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Which second option should the probe choose?' },
        } },
      } });
    } else {
      if (text === 'quota' || text === 'quota-no-reset') {
        chunk('⚠ Individual ');
        chunk(text === 'quota' ? 'quota reached. Resets in 3h.' : 'quota reached.');
      } else {
        update('agent_thought_chunk', { content: { type: 'text', text: 'thinking' } });
        update('tool_call', { toolCallId: 't', name: 'run_command', rawInput: { CommandLine: 'echo hi' } });
        update('tool_call_update', { toolCallId: 't', status: 'completed', rawOutput: { output: 'hi' } });
        chunk('answer');
        update('usage_update', { used: 20, size: 1000 });
      }
      end(id);
    }
  }
}
