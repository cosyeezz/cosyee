import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import readline from 'node:readline';

const cwd = process.cwd();
const write = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const fakeVersion = process.env.COSYEE_FAKE_CODEX_VERSION || '0.179.0';
const fakeVersionMatch = /^\d+\.(\d+)\.\d+/.exec(fakeVersion);
// 探测输出和实际版本可以不同：探测认不出时，以握手里的实际版本为准。
const actualVersion = process.env.COSYEE_FAKE_CODEX_HANDSHAKE || (fakeVersionMatch ? fakeVersion : '0.179.0');
const nativeToolsKnown = Number(actualVersion.split('.')[1]) >= 163;
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli ' + fakeVersion + '\n');
  process.exit(0);
}
let threadId = 'thread-test';
let bridge;
function claimWriter(id) {
  const file = path.join(cwd, id + '.writer');
  if (fs.existsSync(file)) {
    const pid = Number(fs.readFileSync(file, 'utf8'));
    if (pid === process.pid) return;
    try {
      process.kill(pid, 0); // 仅检查进程是否存活，不发送信号
      throw Error(`thread ${id} already has an active writer`);
    } catch (e) {
      if (e.code !== 'ESRCH') throw e;
    }
  }
  fs.writeFileSync(file, String(process.pid));
}

function finishBridgeCall(accepted) {
  notify('item/completed', { turnId: active, item: {
    type: 'mcpToolCall', id: 'decision', server: 'cosyee', tool: 'record_decision', arguments: {},
    status: accepted ? 'completed' : 'failed',
    result: accepted ? { content: [{ type: 'text', text: 'ok' }] } : null,
    error: accepted ? null : { message: 'user rejected MCP tool call' },
  } });
  complete('completed');
}
let state = 'new';
let active;
let ignoreInterrupt = false;
const pending = new Map();
function ask(id, method, params, expected) {
  pending.set(id, expected);
  write({ id, method, params: { threadId, turnId: active, itemId: id, ...params } });
}
let seq = 0;
const turns = [];
function userItem(p) {
  assert.equal(typeof p.clientUserMessageId, 'string');
  return { id: 'u-' + p.clientUserMessageId, type: 'userMessage', clientId: p.clientUserMessageId, content: p.input };
}
const notify = (method, params) => write({ method, params: { threadId, ...params } });
function complete(status, error = null) {
  if (turns.at(-1)?.id === active) turns.at(-1).status = status;
  notify('turn/completed', { turn: { id: active, items: [], status, error } });
  active = undefined;
}

assert.deepEqual(process.argv.slice(-3), ['app-server', '--listen', 'stdio://']);
const hooked = process.argv.some(v => v.startsWith('hooks.PostToolUse='));
assert.ok(process.argv.includes('features.hooks=' + hooked));
for (const key of ['features.multi_agent', 'features.apps', 'features.plugins',
  'skills.include_instructions', 'skills.bundled.enabled', 'tools.experimental_request_user_input.enabled']) {
  assert.ok(process.argv.includes(key + '=false'));
}
assert.ok(process.argv.includes('features.multi_agent_v2=false'));
assert.ok(process.argv.includes('features.multi_agent_v2.max_concurrent_threads_per_session=1'));
assert.ok(process.argv.includes('agents.enabled=false'));
// 旧版不认识这一项，启动就失败；新版缺了它只允许握手，不能进入 initialized。
const nativeToolsOff = process.argv.includes('features.multi_agent_v2.disable_native_tools=true');
if (nativeToolsOff) assert.ok(nativeToolsKnown);
fs.appendFileSync('argv.jsonl', JSON.stringify(process.argv) + '\n');
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params: p, result } = JSON.parse(line);
  if (!method) {
    assert.ok(pending.has(id));
    if (id === 'decision') {
      pending.delete(id);
      finishBridgeCall(result?.action === 'accept');
      continue;
    }
    // 未答保留 pending，空答不符合 schema，绝不能视为 accept。
    assert.deepEqual(result, pending.get(id));
    pending.delete(id);
    fs.appendFileSync('rpc.jsonl', JSON.stringify({ method: 'reply/' + id, result }) + '\n');
    if (!pending.size) complete('completed');
    continue;
  }
  const reply = result => write({ id, result });
  const fail = (code, message) => write({ id, error: { code, message } });
  fs.appendFileSync('rpc.jsonl', JSON.stringify({ method, params: p }) + '\n');
  if (method === 'initialize' && state === 'new') {
    assert.ok(p.clientInfo.name);
    state = 'initialized';
    reply({ userAgent: `codex/${actualVersion} fake` });
    continue;
  }
  if (method === 'initialized' && state === 'initialized') {
    assert.equal(id, undefined);
    assert.equal(nativeToolsOff, nativeToolsKnown);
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
        if (method === 'thread/resume') {
          assert.ok(['thread-test', 'fork-test'].includes(p.threadId));
          threadId = p.threadId;
        } else assert.equal(p.threadId, undefined);
        claimWriter(threadId);
        assert.equal(p.cwd, cwd);
        assert.ok(p.model && p.developerInstructions);
        // 没有父会话的委派按约定省略这一项，带了就不能是空的
        assert.notEqual(p.config['shell_environment_policy.set.COSYEE_SESSION_ID'], '');
        assert.ok(p.config['shell_environment_policy.set.COSYEE_BROWSER_CALLER']);
        bridge = p.config['mcp_servers.cosyee'];
        assert.equal(bridge.tool_timeout_sec, 1800);
        assert.match(bridge.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/engine\/[a-f0-9]{64}$/);
        state = 'thread';
        reply({ thread: { id: threadId, turns: p.threadId ? [{ id: 'old', items: [{ type: 'agentMessage', text: 'old' }] }] : [] } });
        break;
      }
      case 'hooks/list':
        assert.deepEqual(p, { cwds: [cwd] });
        if (!fs.existsSync('hooks.json')) { fail(-32601, 'Method not found'); break; }
        reply({ data: [{ cwd, hooks: JSON.parse(fs.readFileSync('hooks.json', 'utf8')), warnings: [], errors: [] }] });
        break;
      case 'model/list':
        assert.ok(p.cursor === null || p.cursor === 'second');
        reply({ data: [{ model: p.cursor ? 'two' : 'one' }], nextCursor: p.cursor ? null : 'second' });
        break;
      case 'mcpServerStatus/list': {
        assert.equal(p.threadId, threadId);
        const file = path.join(cwd, 'mcp-servers.json');
        if (!fs.existsSync(file)) { fail(-32601, 'Method not found'); break; }
        reply(JSON.parse(fs.readFileSync(file, 'utf8')));
        break;
      }
      case 'thread/turns/list': {
        fs.writeFileSync('turns.json', JSON.stringify(turns));
        assert.equal(active, undefined);
        const index = p.cursor === null ? 0 : Number(p.cursor);
        assert.deepEqual(p, { threadId, sortDirection: 'asc', itemsView: 'full', cursor: index ? String(index) : null, limit: 100 });
        const broken = fs.existsSync('history-mode') ? fs.readFileSync('history-mode', 'utf8') : '';
        if (broken === 'loop') { reply({ data: turns.slice(0, 1), nextCursor: '5' }); break; }
        if (broken) {
          reply({ data: [{ ...turns[0], ...JSON.parse(broken) }], nextCursor: null });
          break;
        }
        reply({ data: turns.slice(index, index + 1), nextCursor: index + 1 < turns.length ? String(index + 1) : null });
        break;
      }
      case 'thread/fork':
        assert.equal(active, undefined);
        assert.equal(p.threadId, threadId);
        if (p.lastTurnId !== undefined) assert.ok(JSON.parse(fs.readFileSync('turns.json', 'utf8')).some(t => t.id === p.lastTurnId));
        claimWriter('fork-test');
        reply({ thread: { id: 'fork-test', turns: [] } });
        break;
      case 'thread/revert': {
        assert.equal(active, undefined);
        const i = turns.findIndex(t => t.id === p.beforeTurnId);
        assert.ok(i >= 0);
        assert.deepEqual(p, { threadId, beforeTurnId: turns[i].id });
        if (fs.existsSync('reject-revert')) { fail(-32602, 'revert rejected'); break; }
        turns.splice(i);
        reply({ thread: { id: threadId, turns: [] } });
        break;
      }
      case 'thread/compact/start': {
        assert.equal(state, 'thread');
        assert.equal(active, undefined);
        assert.deepEqual(p, { threadId });
        const mode = fs.readFileSync('compact-mode', 'utf8');
        if (mode === 'reject') { fail(-32602, 'rejected'); break; }
        const turnId = active = 'compact-' + ++seq;
        turns.push({ id: turnId, items: [{ type: 'contextCompaction', id: 'compact' }], status: 'inProgress' });
        reply({});
        if (mode === 'delayed-interrupt') {
          setTimeout(() => {
            notify('turn/started', { turn: { id: turnId, status: 'inProgress', items: [] } });
          }, 80);
          break;
        }
        notify('turn/started', { turn: { id: turnId, status: 'inProgress', items: [] } });
        notify('turn/completed', { turn: { id: 'other', status: 'completed', items: [], error: null } });
        const last = { totalTokens: 2, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0 };
        notify('thread/tokenUsage/updated', { turnId, tokenUsage: { last, total: last, modelContextWindow: 400000 } });
        const item = { type: 'contextCompaction', id: 'compact' };
        if (mode === 'declined') item.status = mode;
        notify('item/completed', { turnId, item, completedAtMs: Date.now() });
        if (mode === 'crash') process.exit(3);
        if (mode === 'timeout' || mode === 'interrupt') break;
        if (mode === 'error') notify('error', { turnId, error: { message: 'broken' }, willRetry: false });
        complete(mode === 'failed' ? 'failed' : 'completed', mode === 'turn-error' ? { message: 'failed' } : null);
        break;
      }
      case 'thread/inject_items': {
        assert.equal(p.threadId, threadId);
        for (const item of p.items) {
          const text = item.content[0].text;
          assert.deepEqual(item, { type: 'message', role: 'developer', content: [{ type: 'input_text', text }] });
        }
        const compactMode = fs.existsSync('compact-mode') ? fs.readFileSync('compact-mode', 'utf8') : '';
        if (p.items[0].content[0].text === 'unsupported' || compactMode === 'inject-fail') fail(-32601, 'Method not found');
        else reply({});
        break;
      }
      case 'turn/steer':
        assert.ok(active);
        turns.at(-1).items.push(userItem(p));
        assert.deepEqual(p, { threadId, clientUserMessageId: 'follow', expectedTurnId: active, input: [{ type: 'text', text: 'follow', text_elements: [] }] });
        reply({ turnId: active });
        complete('completed');
        break;
      case 'turn/start': {
        assert.equal(state, 'thread');
        assert.equal(active, undefined);
        assert.equal(p.threadId, threadId);
        assert.equal(p.cwd, cwd);
        assert.ok(p.model && p.effort);
        assert.equal(p.approvalPolicy, 'untrusted');
        assert.equal(p.approvalsReviewer, 'user');
        assert.deepEqual(p.sandboxPolicy, { type: p.input[0].text === 'plan' ? 'readOnly' : 'dangerFullAccess' });
        const text = p.input[0].text;
        assert.equal(typeof text, 'string');
        const image = text === '@"demo.png"' ? [{ type: 'localImage', path: path.resolve(cwd, 'demo.png') }] : [];
        // 注入接口不可用时，隐藏内容排在用户消息前面一起发
        const more = text === 'unsupported' ? [{ type: 'text', text: 'ask', text_elements: [] }] : [];
        assert.deepEqual(p.input, [{ type: 'text', text, text_elements: [] }, ...image, ...more]);
        const turnId = active = 'turn-' + ++seq;
        const turn = { id: turnId, items: [], status: 'inProgress' };
        turns.push({ ...turn, items: [userItem(p)] });
        notify('turn/started', { turn });
        reply({ turn });
        if (text === 'decision') {
          const mode = bridge.tools?.record_decision?.approval_mode ?? bridge.default_tools_approval_mode;
          if (mode === 'approve') finishBridgeCall(true);
          else ask('decision', 'mcpServer/elicitation/request', {
            mode: 'form', serverName: 'cosyee', message: 'Allow record_decision?', requestedSchema: { type: 'object', properties: {} },
            _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'record_decision' },
          });
          break;
        }
        if (text === 'crash') process.exit(2);
        ignoreInterrupt = text === 'stuck';
        if (text === 'hold' || ignoreInterrupt) break;
        if (['allow', 'deny', 'plan', 'drain'].includes(text)) {
          const decision = text === 'allow' ? 'accept' : 'decline';
          const permissions = { network: { enabled: true } };
          ask('cmd', 'item/commandExecution/requestApproval', { command: 'echo test', cwd, commandActions: [] }, { decision });
          ask('missing', 'item/commandExecution/requestApproval', {}, { decision: 'decline' });
          const item = { type: 'fileChange', id: 'file', status: 'inProgress',
            changes: [{ path: 'demo', kind: { type: 'add' }, diff: '+body' }] };
          notify('item/started', { turnId, item, startedAtMs: Date.now() });
          ask('file', 'item/fileChange/requestApproval', {}, { decision });
          ask('unknown', 'item/fileChange/requestApproval', {}, { decision: 'decline' });
          ask('perms', 'item/permissions/requestApproval', { permissions },
            { permissions: decision === 'accept' ? permissions : {}, scope: 'turn' });
          ask('elicit', 'mcpServer/elicitation/request', { mode: 'form', serverName: 'test', message: '?', requestedSchema: {} },
            { action: 'decline', content: null, _meta: null });
          break;
        }
        if (text === 'question') {
          ask('q', 'item/tool/requestUserInput', { questions: [{ id: 'color', header: 'color', question: 'Color?',
            options: ['red', 'blue'].map(label => ({ label, description: label })), isOther: false, isSecret: false }] },
            { answers: { color: { answers: ['red'] } } });
          break;
        }
        if (text === 'idle-watch') {
          notify('item/agentMessage/delta', { turnId, itemId: 'a', delta: 'start' });
          break;
        }
        if (text === 'limit') {
          const error = { message: 'limit', codexErrorInfo: 'usageLimitExceeded' };
          notify('error', { turnId, willRetry: false, error });
          complete('failed', error);
          break;
        }
        if (text === 'items') {
          for (const item of JSON.parse(fs.readFileSync('items.json', 'utf8'))) {
            notify('item/started', { turnId, item: { ...item, status: 'inProgress' }, startedAtMs: Date.now() });
            notify('item/completed', { turnId, item: { ...item, status: 'completed' }, completedAtMs: Date.now() });
          }
          complete('completed');
          break;
        }
        if (text === 'big') {
          // 完成通知先到，随后才调结果钩子，与真实顺序一致
          const { call, item } = JSON.parse(fs.readFileSync('hook-call.json', 'utf8'));
          notify('item/completed', { turnId, completedAtMs: Date.now(), item });
          const response = await fetch(bridge.url, { method: 'POST',
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cosyee_tool_output', arguments: call } }) });
          fs.appendFileSync('rpc.jsonl', JSON.stringify({ method: 'hook', params: (await response.json()).result }) + '\n');
          complete('completed');
          break;
        }
        notify('item/reasoning/textDelta', { turnId, itemId: 'r', contentIndex: 0, delta: 'think' });
        notify('item/agentMessage/delta', { turnId, itemId: 'a', delta: 'answer' });
        notify('item/completed', { turnId, completedAtMs: Date.now(), item: { id: 'a', type: 'agentMessage', text: 'answer' } });
        const item = { type: 'commandExecution', id: 'cmd', command: "bash -lc 'echo ok'", cwd, commandActions: [], status: 'inProgress' };
        notify('item/started', { turnId, startedAtMs: Date.now(), item });
        if (text === 'tool-watch') break;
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
        if (!ignoreInterrupt) complete('interrupted');
        break;
      default: fail(-32601, 'Method not found');
    }
  } catch (error) {
    fail(-32602, error.message);
  }
}
