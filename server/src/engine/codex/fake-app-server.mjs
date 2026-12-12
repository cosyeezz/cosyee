import assert from 'node:assert/strict';
import fs from 'node:fs';
import readline from 'node:readline';

const cwd = process.cwd();
const write = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const threadId = 'thread-test';
let state = 'new';
let active;
let seq = 0;
const notify = (method, params) => write({ method, params: { threadId, ...params } });
function complete(status, error = null) {
  notify('turn/completed', { turn: { id: active, items: [], status, error } });
  active = undefined;
}

assert.deepEqual(process.argv.slice(-3), ['app-server', '--listen', 'stdio://']);
for (const key of ['features.hooks', 'features.multi_agent', 'features.apps', 'features.plugins',
  'skills.include_instructions', 'skills.bundled.enabled', 'tools.experimental_request_user_input.enabled']) {
  assert.ok(process.argv.includes(key + '=false'));
}
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params: p } = JSON.parse(line);
  const reply = result => write({ id, result });
  const fail = (code, message) => write({ id, error: { code, message } });
  fs.appendFileSync('rpc.jsonl', JSON.stringify({ method, params: p }) + '\n');
  if (method === 'initialize' && state === 'new') {
    assert.ok(p.clientInfo.name);
    state = 'initialized';
    reply({ userAgent: 'codex/0.177.1 fake' });
    continue;
  }
  if (method === 'initialized' && state === 'initialized') {
    assert.equal(id, undefined);
    state = 'ready';
    continue;
  }
  if (state === 'new' || state === 'initialized') {
    fail(-32002, 'Not initialized');
    continue;
  }
  try {
    switch (method) {
      case 'thread/start':
      case 'thread/resume': {
        assert.equal(state, 'ready');
        assert.equal(p.threadId, method === 'thread/resume' ? threadId : undefined);
        assert.equal(p.cwd, cwd);
        assert.ok(p.model && p.developerInstructions);
        assert.ok(p.config['shell_environment_policy.set.COSYEE_SESSION_ID']);
        assert.ok(p.config['shell_environment_policy.set.COSYEE_BROWSER_CALLER']);
        state = 'thread';
        reply({ thread: { id: threadId, turns: p.threadId ? [{ id: 'old', items: [{ type: 'agentMessage', text: 'old' }] }] : [] } });
        break;
      }
      case 'model/list':
        assert.ok(p.cursor === null || p.cursor === 'second');
        reply({ data: [{ model: p.cursor ? 'two' : 'one' }], nextCursor: p.cursor ? null : 'second' });
        break;
      case 'turn/start': {
        assert.equal(state, 'thread');
        assert.equal(active, undefined);
        assert.equal(p.threadId, threadId);
        assert.equal(p.cwd, cwd);
        assert.ok(p.model && p.effort);
        assert.equal(p.approvalPolicy, 'never');
        assert.deepEqual(p.sandboxPolicy, { type: 'dangerFullAccess' });
        const text = p.input[0].text;
        assert.equal(typeof text, 'string');
        assert.deepEqual(p.input, [{ type: 'text', text, text_elements: [] }]);
        const turnId = active = 'turn-' + ++seq;
        const turn = { id: turnId, items: [], status: 'inProgress' };
        notify('turn/started', { turn });
        reply({ turn });
        if (text === 'hold') break;
        if (text === 'limit') {
          const error = { message: 'limit', codexErrorInfo: 'usageLimitExceeded' };
          notify('error', { turnId, willRetry: false, error });
          complete('failed', error);
          break;
        }
        notify('item/reasoning/textDelta', { turnId, itemId: 'r', contentIndex: 0, delta: 'think' });
        notify('item/agentMessage/delta', { turnId, itemId: 'a', delta: 'answer' });
        notify('item/completed', { turnId, completedAtMs: Date.now(), item: { id: 'a', type: 'agentMessage', text: 'answer' } });
        const item = { type: 'commandExecution', id: 'cmd', command: "bash -lc 'echo ok'", cwd, commandActions: [], status: 'inProgress' };
        notify('item/started', { turnId, startedAtMs: Date.now(), item });
        notify('item/commandExecution/outputDelta', { turnId, itemId: item.id, delta: 'ok' });
        notify('item/completed', { turnId, completedAtMs: Date.now(), item: { ...item, status: 'completed', exitCode: 0 } });
        notify('item/agentMessage/delta', { turnId, itemId: 'final', delta: 'done' });
        const last = { totalTokens: 120, inputTokens: 100, cachedInputTokens: 30, outputTokens: 20, reasoningOutputTokens: 5 };
        notify('thread/tokenUsage/updated', { turnId, tokenUsage: { last, total: { ...last, totalTokens: 240 }, modelContextWindow: 400000 } });
        complete('completed');
        break;
      }
      case 'turn/interrupt':
        assert.ok(active);
        assert.deepEqual(p, { threadId, turnId: active });
        reply({});
        complete('interrupted');
        break;
      default: fail(-32601, 'Method not found');
    }
  } catch (error) {
    fail(-32602, error.message);
  }
}
