import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { ResolvedResources } from '../../contract.js';
import type { Json } from '../codex/common/rpc.js';
import { fixture, legacy, prompt, type AcpPeer } from './legacyStrategyFixture.js';

function history(p: AcpPeer, { method, params }: Json) {
  if (method !== 'session/load') return;
  const id = params.sessionId;
  p.text(id, '保留', 'user_message_chunk');
  p.text(id, '目标', 'user_message_chunk');
  p.text('foreign', '串入的历史');
  p.text('', '无标识历史');
  p.text(id, '私有思考', 'agent_thought_chunk');
  p.text(id, '已读');
  p.update(id, { sessionUpdate: 'tool_call', toolCallId: 't', name: 'read_file', rawInput: { file: 'a' } });
  p.update(id, { sessionUpdate: 'tool_call_update', toolCallId: 't', rawOutput: '工具结果' });
  p.text(id, '待继续');
}

it('无 Agent 记录的历史只回放，空工具摘要与工作会话隔离，重启后只注入一次', async () => {
  const f = fixture((p, msg) => {
    history(p, msg);
    if (msg.method === 'session/prompt' && !p.hook) {
      p.text(p.id, ' 迁移');
      p.text('foreign', '串入的摘要');
      p.text('', '无标识摘要');
      p.text(p.id, '不可见', 'agent_thought_chunk');
      p.text(p.id, '摘要 ');
      return p.reply(msg, { stopReason: 'end_turn' });
    }
  });
  const resources: ResolvedResources = {
    ...f.spec.resources,
    mcp: [{ name: 'docs', transport: 'http', url: 'https://docs.invalid' }],
    skills: [{ id: 'local', name: '工作技能', source: 'project', dir: f.spec.cwd, mode: 'on' }],
    cosyeeTools: [{ name: 'Read', category: 'read', description: 'Read', inputSchema: { type: 'object' } }],
  };
  const s = await f.start({ native: legacy, resources });
  expect(f.peers).toHaveLength(3);
  const [old, summary, active] = f.peers;
  expect(old.calls.map(m => m.method)).toEqual(['initialize', 'session/load', 'session/close']);
  expect(old.params('session/load').sessionId).toBe(legacy.id);
  expect(summary.calls.map(m => m.method)).toEqual(['initialize', 'session/new', 'session/prompt', 'session/close']);
  for (const p of [old, summary]) {
    expect(p.stopped).toBe(true);
    expect(p.hook).toBeUndefined();
    expect(p.params('initialize').clientCapabilities).not.toHaveProperty('elicitation');
    expect(p.params('session/load') ?? p.params('session/new')).toMatchObject({
      mcpServers: [], _meta: { antigravity: { systemPrompt: { append: '' } } },
    });
  }
  const summaryAgent = summary.agent(f.spec.cwd, []);
  const request = summary.params('session/prompt');
  expect(request.sessionId).toBe(summary.id);
  expect(request.prompt[0].text).toContain('[COSYEE_COMPACT]');
  expect(request.prompt[0].text).toContain(
    '<history>\n用户：保留目标\n\n助手：已读\n\n[工具调用 read_file] {"file":"a"}\n\n助手：待继续\n</history>',
  );
  const work = active.params('session/new');
  expect(work.mcpServers).toMatchObject([{ name: 'cosyee' }, { name: 'docs' }]);
  expect(work._meta.antigravity.systemPrompt.append).toContain(f.spec.systemPrompt);
  expect(work._meta.antigravity.systemPrompt.append).toContain('工作技能');
  expect(active.params('session/prompt')).toBeUndefined();
  expect(active.arg('--agent')).not.toBe(summaryAgent);
  expect(s.native).toEqual({ kind: 'session', id: active.id,
    extra: { agent: active.arg('--agent'), pendingSummary: '迁移摘要' } });
  expect(f.data('native')).toEqual([s.native]);
  expect(f.data('compaction')).toMatchObject([
    { phase: 'running', trigger: 'auto' }, { phase: 'running', progressBytes: 7 },
    { phase: 'running', progressBytes: 14 }, { phase: 'done', trigger: 'auto' },
  ]);
  expect(f.data('notice')).toEqual([]);
  expect(f.data('turn.start')).toEqual([]);
  expect(JSON.stringify(f.events)).not.toContain('保留目标');

  const saved = s.native!;
  await s.close();
  const restored = await f.start({ native: saved, resources });
  expect(f.peers).toHaveLength(4);
  const resumed = f.peers[3];
  expect(resumed.params('session/load')).toMatchObject({ sessionId: saved.id,
    _meta: { antigravity: { systemPrompt: { append: work._meta.antigravity.systemPrompt.append } } } });
  expect(restored.native).toEqual(saved);
  expect(f.data('turn.start')).toEqual([]);
  await restored.prompt(prompt('继续'));
  await restored.prompt(prompt('下一条'));
  const sent = resumed.calls.filter(m => m.method === 'session/prompt').map(m => m.params.prompt);
  expect(sent).toEqual([
    [{ type: 'text', text: expect.stringContaining('<conversation_summary>\n迁移摘要\n</conversation_summary>') },
      { type: 'text', text: '继续' }],
    [{ type: 'text', text: '下一条' }],
  ]);
  expect(restored.native?.extra).toEqual({ agent: saved.extra!.agent });
  expect(f.data('native').at(-1)).toEqual(restored.native);
  expect(f.data('compaction')).toHaveLength(4);
  await restored.close();
  expect(await readdir(path.join(f.spec.cwd, 'config', 'cosyee-main-hooks'))).toEqual([]);
});

it('旧会话和摘要会话收到反向权限请求都回取消，不向用户提问', async () => {
  const f = fixture((p, msg) => {
    history(p, msg);
    if (msg.method === 'session/load' || msg.method === 'session/prompt') {
      p.send({ id: 99, method: 'session/request_permission', params: {
        sessionId: msg.params.sessionId, toolCall: { name: 'run_command' }, options: [{ kind: 'allow_once', optionId: 'yes' }],
      } });
    }
  });
  await f.start({ native: legacy });
  expect(f.peers).toHaveLength(3);
  for (const peer of f.peers.slice(0, 2)) {
    expect(peer.calls.find(m => m.id === 99)).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } });
  }
  expect(f.data('request')).toEqual([]);
});

it('仅策略收窄也迁移，旧摘要和本次回放都交给独立摘要会话', async () => {
  const f = fixture(history);
  const first = await f.start();
  const saved = first.native!;
  await first.close();
  const native = { ...saved, extra: { ...saved.extra, pendingSummary: '上次未消费' } };
  const active = await f.start({ native, resources: { ...f.spec.resources, tools: { only: ['read_file'] } } });
  expect(f.peers).toHaveLength(4);
  const [, replay, summary, next] = f.peers;
  expect(replay.params('session/load').sessionId).toBe(native.id);
  expect(replay.params('session/prompt')).toBeUndefined();
  const text = summary.params('session/prompt').prompt[0].text;
  expect(text).toContain('<previous_summary>\n上次未消费\n</previous_summary>');
  expect(text).toContain('<history>\n用户：保留目标');
  expect(next.params('session/load')).toBeUndefined();
  const agent = next.agent(f.spec.cwd, ['read_file']);
  expect(agent).not.toBe(saved.extra!.agent);
  expect(active.native).toEqual({ kind: 'session', id: next.id, extra: { agent, pendingSummary: '回答' } });
  expect((await active.inventory()).tools.find(t => t.id === 'write_file')?.visible).toBe(false);
});

it('回放只有空白或其他会话的帧时警告一次，直接建空会话', async () => {
  const f = fixture((p, msg) => {
    if (msg.method !== 'session/load') return;
    p.text(legacy.id, '  \n', 'user_message_chunk');
    p.text('foreign', '其他历史');
  });
  const s = await f.start({ native: legacy });
  expect(f.peers).toHaveLength(2);
  const [old, active] = f.peers;
  expect(old.params('session/prompt')).toBeUndefined();
  expect(active.params('session/new')).toBeDefined();
  expect(s.native?.id).toBe(active.id);
  expect(s.native?.extra).not.toHaveProperty('pendingSummary');
  expect(f.data('notice')).toMatchObject([{ level: 'warn', message: expect.stringContaining('未提供可回放历史') }]);
  expect(f.data('compaction')).toMatchObject([{ phase: 'running' }, { phase: 'done' }]);
  await s.prompt(prompt('开始'));
  expect(active.params('session/prompt').prompt).toEqual([{ type: 'text', text: '开始' }]);
});

it('长历史保留首尾，工具参数截断，摘要输入不随中间内容无限增长', async () => {
  const f = fixture((p, msg) => {
    if (msg.method !== 'session/load') return;
    p.update(legacy.id, { sessionUpdate: 'tool_call', name: 'read_file', rawInput: { file: 'a'.repeat(600) + '参数尾' } });
    p.text(legacy.id, '开头' + '甲'.repeat(30000) + '中间' + '乙'.repeat(45000) + '结尾');
  });
  await f.start({ native: legacy });
  const text = f.peers[1].params('session/prompt').prompt[0].text as string;
  expect(text).toContain('[工具调用 read_file]');
  expect(text).not.toContain('参数尾');
  expect(text).toContain('开头');
  expect(text).toContain('结尾');
  expect(text).not.toContain('甲中间乙');
  expect(text).toContain('历史已截断');
  expect(text.split('<history>\n')[1].split('\n</history>')[0].length).toBeLessThanOrEqual(60000);
});

it.each([
  ['回放被拒', 'session/load', 'rpc', '', 'INVALID_ARGUMENT'],
  ['摘要请求被拒', 'session/prompt', 'rpc', '', 'INVALID_ARGUMENT'],
  ['已输出部分摘要后取消', 'session/prompt', 'cancelled', '部分', '压缩已取消'],
  ['输出被截断', 'session/prompt', 'max_tokens', '部分', '未正常结束'],
  ['空摘要', 'session/prompt', 'end_turn', '  ', '摘要为空'],
  ['诊断信息', 'session/prompt', 'end_turn', '⚠ 模型不可用', '模型不可用'],
  ['额度耗尽', 'session/prompt', 'end_turn', 'Individual quota reached', 'QUOTA_EXCEEDED'],
  ['回放回退', 'session/load', 'stderr', 'Agent "missing" not found, falling back to default', 'UNSUPPORTED'],
  ['摘要工具无效', 'session/new', 'stderr', 'unknown component: tool "bad" not found in registry', 'UNSUPPORTED'],
])('%s 时不绑定新会话，清理临时进程后允许用原 id 重试', async (_, method, reason, text, error) => {
  let failed = false;
  const f = fixture((p, msg) => {
    history(p, msg);
    if (failed || msg.method !== method) return;
    failed = true;
    if (reason === 'stderr') { p.stderr.write(text + '\n'); return; }
    if (reason === 'rpc') {
      p.send({ id: msg.id, error: { code: -32602, message: 'bad request' } });
      return true;
    }
    p.text(p.id, text);
    return p.reply(msg, { stopReason: reason });
  });
  const expected = /^[A-Z_]+$/.test(error) ? { code: error } : { message: expect.stringContaining(error) };
  await expect(f.start({ native: legacy })).rejects.toMatchObject(expected);
  expect(f.data('compaction')).toMatchObject([
    { phase: 'running', trigger: 'auto' },
    ...(reason !== 'stderr' && text.trim() ? [{ phase: 'running', progressBytes: Buffer.byteLength(text) }] : []),
    { phase: 'failed', trigger: 'auto', error: expected },
  ]);
  expect(f.data('native')).toEqual([]);
  expect(f.peers).toHaveLength(method === 'session/load' ? 1 : 2);
  expect(f.peers.every(p => p.stopped && !p.stderr.listenerCount('data'))).toBe(true);
  expect(f.peers[0].params('session/prompt')).toBeUndefined();
  expect(f.peers.filter(p => p.params('session/prompt'))).toHaveLength(method === 'session/prompt' ? 1 : 0);
  await expect(f.start({ native: legacy })).resolves.toMatchObject({ native: { extra: { pendingSummary: '回答' } } });
  expect(f.data('compaction').at(-1)).toMatchObject({ phase: 'done' });
});

it('摘要成功但工作会话未能建立，不发布新绑定或成功事件', async () => {
  const f = fixture((p, msg) => {
    history(p, msg);
    if (msg.method === 'session/new' && p.hook) return p.reply(msg, {});
  });
  await expect(f.start({ native: legacy })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(f.peers).toHaveLength(3);
  expect(f.peers.every(p => p.stopped)).toBe(true);
  expect(f.data('native')).toEqual([]);
  expect(f.data('compaction')).toMatchObject([{ phase: 'running' }, { phase: 'running', progressBytes: 6 }, { phase: 'failed' }]);
});

it('从回放开始就独占原 id，摘要生成前的竞争恢复不能再启动 ACP', async () => {
  let competing: Promise<string> | undefined;
  const f = fixture((p, msg) => {
    history(p, msg);
    if (msg.method === 'session/load' && !competing) {
      competing = f.start({ sessionId: 'another', native: legacy }).then(() => 'started', e => e.code);
    }
  });
  await f.start({ native: legacy });
  await expect(competing).resolves.toBe('CONFLICT');
  expect(f.peers).toHaveLength(3);
});

it('中断迁移后的首轮只取消新会话，迟到的重复响应不结束下一轮', async () => {
  const pending: Json[] = [];
  const f = fixture((p, msg) => {
    history(p, msg);
    if (p.hook && msg.method === 'session/prompt') { pending.push(msg); return true; }
    if (msg.method === 'session/cancel') return p.reply(pending[0], { stopReason: 'cancelled' });
  });
  const s = await f.start({ native: legacy });
  const active = f.peers[2];
  await s.prompt(prompt('首轮'));
  await s.interrupt();
  expect(active.params('session/cancel')).toEqual({ sessionId: s.native!.id });
  expect(f.data('turn.end')).toMatchObject([{ outcome: 'interrupted' }]);
  await s.prompt(prompt('后续'));
  active.reply(pending[0], { stopReason: 'end_turn' });
  expect(f.data('turn.end')).toHaveLength(1);
  active.text(active.id, '新回复');
  active.reply(pending[1], { stopReason: 'end_turn' });
  expect(f.data('turn.end')).toMatchObject([{ outcome: 'interrupted' }, { outcome: 'ok', text: '新回复' }]);
});

it('同策略恢复拒绝错 id 和并发写入，旧连接迟到的消息不污染同 id 新连接', async () => {
  let wrong = true;
  const f = fixture((p, msg) => {
    if (msg.method === 'session/load' && wrong) return p.reply(msg, { sessionId: 'other' });
  });
  const first = await f.start();
  const native = first.native!;
  await expect(f.start({ native })).rejects.toMatchObject({ code: 'CONFLICT' });
  await first.close();
  await expect(f.start({ native })).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
  wrong = false;
  const current = await f.start({ native });
  expect(current.native).toEqual(native);
  expect(f.peers).toHaveLength(3);
  f.peers[0].text(native.id, '迟到');
  f.peers[1].text(native.id, '错连');
  expect(f.data('turn.start')).toEqual([]);
  await current.prompt(prompt('正常'));
  expect(f.data('turn.end')).toMatchObject([{ outcome: 'ok', text: '回答' }]);
  expect(f.data('compaction')).toEqual([]);
});
