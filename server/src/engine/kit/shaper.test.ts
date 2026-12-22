import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Sessions } from '../../sessions.js';
import { DotState } from '../../state.js';
import { StateStore } from '../../workspaces.js';
import { TestStores } from '../../../test-setup/state-stores.js';
import { TranscriptStore } from './transcript.js';
import type { Json } from '../../transcript.js';
import { CodexEvents } from '../codex/events.js';
import type { EngineEvent } from './events.js';
import { CcShaper } from './shaper.js';
import { ccTool } from './toolNames.js';

let tmp: string;
let sessions: Sessions;
const stores = new TestStores();
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-kit-'));
  vi.stubEnv('COSYEE_HOME', tmp);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(tmp, 'claude'));
  sessions = new Sessions(new DotState(stores.track(new StateStore(path.join(tmp, 'state.json')))));
});
afterEach(async () => {
  sessions?.titles.close();
  await stores.close();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const long = '文'.repeat(12000);
const acp: Json[] = [
  { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想' } },
  { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: long } },
  { sessionUpdate: 'tool_call', toolCallId: 't', name: 'replace_file_content', rawInput: { TargetFile: 'a', TargetContent: 'x', ReplacementContent: 'y' } },
  { sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed', rawOutput: long,
    content: [{ type: 'diff', path: 'a', oldText: 'same\nx', newText: 'same\ny' }] },
];
const rpc: Json[] = [
  { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '想' } },
  { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: long } },
  { type: 'tool_execution_start', toolCallId: 't', toolName: 'edit', args: { path: 'a', edits: [{ oldText: 'x', newText: 'y' }] } },
  { type: 'tool_execution_end', toolCallId: 't', result: { content: [{ type: 'text', text: long }] }, isError: false },
  { type: 'compaction_start' },
  { type: 'compaction_end', result: { summary: '摘要' } },
  { type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'stop' }] },
];

function replay(u: Json): EngineEvent {
  const a = u.assistantMessageEvent;
  switch (u.sessionUpdate ?? u.type) {
    case 'agent_thought_chunk': return { type: 'thinkingDelta', text: u.content.text };
    case 'agent_message_chunk': return { type: 'textDelta', text: u.content.text };
    case 'message_update': return { type: a.type === 'text_delta' ? 'textDelta' : 'thinkingDelta', text: a.delta };
    case 'tool_call': return { type: 'toolStart', id: u.toolCallId, name: u.name, input: u.rawInput };
    case 'tool_execution_start': return { type: 'toolStart', id: u.toolCallId, name: u.toolName, input: u.args };
    case 'tool_call_update': return { type: 'toolEnd', id: u.toolCallId, output: u.rawOutput, isError: u.status === 'failed', diff: u.content };
    case 'tool_execution_end': return { type: 'toolEnd', id: u.toolCallId, output: u.result.content[0].text, isError: u.isError };
    case 'compaction_start': return { type: 'compactStart' };
    case 'compaction_end': return { type: 'compactEnd', summary: u.result.summary };
    case 'agent_end': return { type: 'turnEnd', stopReason: u.messages.at(-1).stopReason };
    default: throw new Error('未知夹具事件');
  }
}

it.each(['agy', 'pi'] as const)('%s 回放到 cc 流和历史', async source => {
  const sessionId = randomUUID();
  const store = new TranscriptStore(sessionId, tmp);
  const shaper = new CcShaper({ source, sessionId, cwd: tmp, model: 'model' });
  const events: EngineEvent[] = [
    { type: 'turnStart' },
    { type: 'usage', input: 10, output: 3, cacheRead: 4, cacheWrite: 5, contextUsed: 22, contextWindow: 100 },
  ];
  if (source === 'agy') {
    events.push(...acp.map(replay), { type: 'compactStart' }, { type: 'compactEnd', summary: '摘要' }, { type: 'turnEnd', stopReason: 'end_turn' });
  } else events.push(...rpc.map(replay));
  const messages = events.flatMap(e => shaper.push(e));
  await store.user('hello');
  for (const msg of messages) await store.append(msg);
  expect(messages[0]).toMatchObject({ type: 'system', subtype: 'init' });
  expect(messages.at(-1)).toMatchObject({ type: 'result', subtype: 'success', is_error: false,
    modelUsage: { model: { costUSD: 0, inputTokens: 10, cacheReadInputTokens: 4, contextWindow: 100 } } });
  const stream = messages.filter(m => m.type === 'stream_event');
  expect(stream[0].event.type).toBe('message_start');
  expect(stream.every(m => m.api_message_id === stream[0].event.message.id && m.parent_tool_use_id === null)).toBe(true);
  expect(messages.some(m => m.subtype === 'thinking_tokens')).toBe(true);
  const stops = messages.filter(m => m.event?.type === 'content_block_stop');
  expect(stops).toHaveLength(3);
  for (const stop of stops) expect(messages[messages.indexOf(stop) + 1].type).toBe('assistant');
  const rows = fs.readFileSync(store.file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(rows).toHaveLength(7);
  expect(rows[4].toolUseResult).toMatchObject({ filePath: 'a', structuredPatch: [
    { oldStart: source === 'agy' ? 2 : 1, lines: ['-x', '+y'] },
  ] });
  expect(rows[5]).toMatchObject({ subtype: 'compact_boundary', compactMetadata: { pre_tokens: 22 } });
  const { entries } = await sessions.historyVersioned(sessionId, tmp);
  expect(entries?.[1].message.content[0].thinking).toBe('想');
  expect(entries?.[2].message.content[0].text).toBe(long);
  expect(entries?.[3].message.content[0]).toMatchObject({ name: 'Edit', input: { file_path: 'a', old_string: 'x', new_string: 'y' } });
  expect(entries?.[4].message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 't', content: long });
  expect(entries?.[5].subtype).toBe('compact_boundary');
  expect(entries?.[6]).toMatchObject({ isCompactSummary: true, message: { content: '摘要' } });
});

it('参数增量归并、子代理隔离、错误和限流', () => {
  const s = new CcShaper({ source: 'pi', sessionId: 's', cwd: tmp, model: 'm' });
  s.push({ type: 'toolStart', id: 'a', name: 'read', input: {} });
  for (const delta of ['{"path":', '"file"}']) {
    expect(s.push({ type: 'toolInputDelta', id: 'a', delta })[0].event.delta.partial_json).toBe(delta);
  }
  const child = s.push({ type: 'subagent', parentToolId: 'a', event: { type: 'textDelta', text: 'child' } });
  expect(child.every(m => m.parent_tool_use_id === 'a')).toBe(true);
  const end = s.push({ type: 'toolEnd', id: 'a', output: 'failed', isError: true });
  expect(end.find(m => m.type === 'assistant')?.message.content[0].input).toEqual({ file_path: 'file' });
  expect(s.push({ type: 'rateLimit', text: 'quota', resetsAt: 42 })[0].rate_limit_info.resetsAt).toBe(42);
  expect(s.push({ type: 'turnEnd', stopReason: 'error', error: 'failed' })[0].is_error).toBe(true);
});

it('桥工具、原生卡片和未知工具', () => {
  expect(ccTool('agy', 'run_command', { CommandLine: 'pwd' })).toEqual({ name: 'Bash', input: { command: 'pwd' } });
  expect(ccTool('pi', 'delegate', {}, true).name).toBe('mcp__cosyee__delegate');
  for (const name of ['Skill', 'AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode']) {
    expect(ccTool('agy', 'mcp__cosyee__' + name, {}).name).toBe(name);
  }
  expect(ccTool('agy', 'other', { Query: 'x' })).toEqual({ name: 'other', input: { Query: 'x' } });
});

it('normalizes nested bridge names and preserves pi tools', () => {
  for (const prefix of ['cosyee/', 'mcp_cosyee_', 'mcp__cosyee__', 'mcp_cosyee_mcp__cosyee__']) {
    expect(ccTool('agy', prefix + 'record_decision', {}).name).toBe('mcp__cosyee__record_decision');
    for (const name of ['Skill', 'EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion']) {
      expect(ccTool('agy', prefix + name, {}).name).toBe(name);
    }
  }
  expect(ccTool('pi', 'custom', { a: 1 })).toEqual({ name: 'custom', input: { a: 1 } });
});

it('Agy 文件参数优先采用标准字段，其他工具和引擎不套用 Path', () => {
  const input = { Path: 'a', offset: 0, limit: 4, extra: true };
  for (const name of ['read_file', 'view_file', 'Read']) {
    expect(ccTool('agy', name, input)).toEqual({ name: 'Read', input: { file_path: 'a', offset: 0, limit: 4, extra: true } });
  }
  expect(ccTool('agy', 'read_file', { file_path: 'b', ...input, path: 'c' }).input)
    .toEqual({ file_path: 'b', offset: 0, limit: 4, extra: true });
  expect(ccTool('agy', 'read_file', { Path: 'a', StartLine: 2, EndLine: 6 }).input)
    .toEqual({ file_path: 'a', offset: 2, limit: 5 });
  expect(ccTool('agy', 'multi_replace_file_content', { Path: 'a', TargetContent: 'x', ReplacementContent: 'y' }).input)
    .toEqual({ file_path: 'a', old_string: 'x', new_string: 'y' });
  for (const name of ['edit_file', 'write_to_file', 'multi_replace_file_content']) {
    expect(ccTool('agy', name, { Path: 'a' }).input).toEqual({ file_path: 'a' });
  }
  expect(ccTool('agy', 'read_file', {}).input).toEqual({});
  expect(ccTool('agy', 'run_command', input).input).toEqual(input);
  expect(ccTool('agy', 'read_file', input, true).input).toEqual(input);
  for (const engine of ['pi', 'codex'] as const) expect(ccTool(engine, 'read_file', input).input).toEqual(input);
});

it('codex imageView 映射为 view_image，tool_use 保留 rawTool 且 turnStart 保留原生工具名', () => {
  expect(ccTool('codex', 'imageView', { path: '/tmp/a.png' })).toEqual({ name: 'view_image', input: { file_path: '/tmp/a.png' } });
  const shaper = new CcShaper({ source: 'codex', sessionId: 's', cwd: tmp, model: 'gpt-5.5' });
  const init = shaper.push({ type: 'turnStart', tools: ['exec_command', 'view_image', 'mcp_cosyee_delegate'] })[0];
  expect(init.tools).toEqual(['exec_command', 'view_image', 'mcp__cosyee__delegate']);
  shaper.push({ type: 'toolStart', id: 'c1', name: 'commandExecution', input: { command: 'ls' } });
  const end = shaper.push({ type: 'toolEnd', id: 'c1', output: 'ok', isError: false });
  const block = end.find(m => m.type === 'assistant')?.message.content[0];
  expect(block).toMatchObject({ type: 'tool_use', name: 'Bash', rawTool: 'exec_command' });
});

it('codex commandExecution 保留 unwrapShellCommand 识别的 shell 名并维持 rawTool 为 exec_command', () => {
  const shaper = new CcShaper({ source: 'codex', sessionId: 's', cwd: tmp, model: 'gpt-5.5' });
  const out: Json[] = [];
  const ev = new CodexEvents({ model: 'gpt-5.5', tools: [], skills: [] }, e => out.push(...shaper.push(e)));
  ev.push('turn/started', {});
  const cases = [
    { id: 'p1', raw: '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "Get-Location"', name: 'PowerShell', cmd: 'Get-Location' },
    { id: 'c1', raw: 'cmd.exe /c "dir /b"', name: 'Cmd', cmd: 'dir /b' },
    { id: 'b1', raw: "/bin/bash -lc 'echo ok'", name: 'Bash', cmd: 'echo ok' },
  ];
  for (const c of cases) {
    ev.push('item/started', { item: { id: c.id, type: 'commandExecution', command: c.raw, status: 'inProgress' } });
    ev.push('item/completed', { item: { id: c.id, type: 'commandExecution', command: c.raw, status: 'completed', exitCode: 0, aggregatedOutput: 'done' } });
  }
  const blocks = out.filter(m => m.type === 'assistant').map(m => m.message.content[0]);
  expect(blocks).toEqual(cases.map(c => ({
    type: 'tool_use',
    id: c.id,
    name: c.name,
    input: { command: c.cmd },
    rawTool: 'exec_command',
  })));
});

it('并行 webSearch 交错完成时按 ID 补齐参数、不关闭也不污染其它运行中工具', () => {
  const shaper = new CcShaper({ source: 'codex', sessionId: 's', cwd: tmp, model: 'gpt-5.5' });
  const out: Json[] = [];
  const ev = new CodexEvents({ model: 'gpt-5.5', tools: [], skills: [] }, e => out.push(...shaper.push(e)));
  ev.push('turn/started', {});
  // 两个 webSearch 并行启动，初始均无 query/action
  ev.push('item/started', { item: { id: 'ws-1', type: 'webSearch', query: '' } });
  ev.push('item/started', { item: { id: 'ws-2', type: 'webSearch', query: '' } });
  // ws-1 已关闭并进入 tools，ws-2 仍是当前打开的流式块
  const beforeWs1Done = out.length;
  ev.push('item/completed', { item: { id: 'ws-1', type: 'webSearch', status: 'completed', action: { type: 'openPage', url: 'https://a.test' } } });
  const ws1Delta = out.slice(beforeWs1Done);
  // ws-1 补发独立 message.id 的 assistant 补丁与 tool_result，不触发 ws-2 的 content_block_stop 或 assistant
  const patchMsg = ws1Delta.find(m => m.type === 'assistant');
  expect(patchMsg?.message.usage).toEqual({});
  expect(patchMsg?.message.content[0]).toEqual({
    type: 'tool_use', id: 'ws-1', name: 'WebFetch', input: { url: 'https://a.test', prompt: undefined }, rawTool: 'web_search',
  });
  expect(ws1Delta.some(m => m.type === 'stream_event')).toBe(false);
  expect(ws1Delta.find(m => m.type === 'user')?.message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'ws-1', is_error: false });

  // ws-2 仍保持打开，随后以 query 完成
  const beforeWs2Done = out.length;
  ev.push('item/completed', { item: { id: 'ws-2', type: 'webSearch', status: 'completed', query: 'cosyee codex' } });
  const ws2Delta = out.slice(beforeWs2Done);
  const ws2Msg = ws2Delta.find(m => m.type === 'assistant');
  expect(ws2Msg?.message.content[0]).toEqual({
    type: 'tool_use', id: 'ws-2', name: 'WebSearch', input: { query: 'cosyee codex' }, rawTool: 'web_search',
  });
  expect(ws2Delta.find(m => m.type === 'user')?.message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'ws-2', is_error: false });

  // 反向顺序：ws-3 启动 -> ws-4 启动 -> ws-4 先完成 -> ws-3 后完成（ws-3 同样走 tools 补丁路径）
  ev.push('item/started', { item: { id: 'ws-3', type: 'webSearch', query: '' } });
  ev.push('item/started', { item: { id: 'ws-4', type: 'webSearch', query: '' } });
  ev.push('item/completed', { item: { id: 'ws-4', type: 'webSearch', status: 'completed', query: 'fourth' } });
  const beforeWs3Done = out.length;
  ev.push('item/completed', { item: { id: 'ws-3', type: 'webSearch', status: 'completed', query: 'third' } });
  const ws3Patch = out.slice(beforeWs3Done).find(m => m.type === 'assistant');
  expect(ws3Patch?.message.content[0]).toEqual({
    type: 'tool_use', id: 'ws-3', name: 'WebSearch', input: { query: 'third' }, rawTool: 'web_search',
  });
});
