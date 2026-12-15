import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync } from 'node:fs';

let sessionId = 'ec33ebf9-0cba-4100-8142-c61503f6c587';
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
    // agy 1.5.30 语义：缺省 decision（如 {}）视为默认允许，仅显式 decision === 'deny' 拦截。
    if (decision === 'deny') throw Error('tool call denied by pre-tool hook: ' + (reason ?? ''));
  }
}

let waiting;
const rejectOnce = new Set();
appendFileSync('wire', JSON.stringify({ argv: process.argv.slice(2), hook: process.env.COSYEE_AGY_MAIN_HOOK,
  caller: process.env.COSYEE_BROWSER_CALLER, sid: process.env.COSYEE_SESSION_ID }) + '\n');
let attempts = 0;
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
  } else if (method === 'session/load') {
    sessionId = params.sessionId;
    chunk('discard replay');
    send({ id, result: { models } });
  } else if (method === 'session/new') send({ id, result: { sessionId, models } });
  else if (method === 'session/set_model' && params.modelId === 'unavailable') {
    send({ id, error: { code: -32602, message: 'Unknown model ID' } });
  } else if (method === 'session/fork') send({ id, result: { sessionId: 'forked' } });
  else if (method === 'session/cancel') end(waiting, 'cancelled');
  else if (method !== 'session/prompt') send({ id, result: {} });
  else {
    const text = params.prompt[0].text;
    const toolCall = text.startsWith('permission ') ? JSON.parse(text.slice(11)) : undefined;
    const pretool = text.startsWith('pretool ') ? JSON.parse(text.slice(8)) : undefined;
    try {
      if (pretool) {
        preToolUse(pretool.name, pretool.args ?? {});
      } else if (toolCall) {
        if (toolCall.name === 'cosyee/ExitPlanMode') preToolUse('mcp_cosyee_ExitPlanMode');
      }
      else if (!['steer', 'ask', 'quota', 'quota-no-reset', '/compact fail-error', '/compact fail-empty', '/compact fail-cancel'].includes(text)) preToolUse('run_command');
    } catch (error) {
      send({ id, error: { code: -32000, message: error.message } });
      continue;
    }
    if (text === '/compact fail-error') {
      send({ id, error: { code: -32000, message: 'compact failed' } });
      continue;
    }
    if (text === '/compact fail-empty') {
      end(id);
      continue;
    }
    if (text === '/compact fail-cancel') {
      end(id, 'cancelled');
      continue;
    }
    if (text === 'wait-model' && params.prompt.length === 1) {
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
