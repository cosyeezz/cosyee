import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DETAIL_TEXT_MAX, EventNameIndex, dropImages, filterHistory, filterHistoryPage, keepsImages, mergeScans, newScan, pickLastActive, pickTitle, realUserText, scanDetail, scanLines, stripEventImages } from './history.js';
import { LineSplitter, parseLine, splitLines } from './jsonLines.js';

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../shared/fixtures');
const sampleLines = fs.readFileSync(path.join(FIX, 'transcript-sample.jsonl'), 'utf8').split('\n').filter(Boolean);

describe('LineSplitter', () => {
  it('处理被切开的半行', () => {
    const s = new LineSplitter();
    expect(s.push('{"a":1}\n{"b"')).toEqual(['{"a":1}']);
    expect(s.push(':2}\n')).toEqual(['{"b":2}']);
    expect(s.flush()).toEqual([]);
  });

  it('flush 取出没有换行结尾的残留，并兼容 \\r\\n 与空行', () => {
    const s = new LineSplitter();
    expect(s.push('x\r\n\r\ny')).toEqual(['x']);
    expect(s.flush()).toEqual(['y']);
  });

  it('多字节字符被切在两个 chunk 之间也不乱码', () => {
    const buf = Buffer.from('{"t":"中文"}\n', 'utf8');
    const s = new LineSplitter();
    const out = [...s.push(buf.subarray(0, 7)), ...s.push(buf.subarray(7))];
    expect(out).toEqual(['{"t":"中文"}']);
  });
});

describe('splitLines / parseLine', () => {
  it('丢弃窗口边缘的残行', () => {
    expect(splitLines('cut\nA\nB\ncu', { dropFirst: true, dropLast: true })).toEqual(['A', 'B']);
  });
  it('坏 JSON 返回 null', () => {
    expect(parseLine('{"a":')).toBeNull();
    expect(parseLine('123')).toBeNull();
    expect(parseLine('{"a":1}')).toEqual({ a: 1 });
  });
});

describe('标题与活动时间', () => {
  const id = '356bef19-b6ff-4428-a37c-12134e4e2bfd';

  it('样例：agent-name 优先', () => {
    const s = scanLines(sampleLines);
    expect(s.hasMessages).toBe(true);
    expect(s.firstPrompt).toBe('只回复 ok');
    expect(pickTitle(s, id)).toBe('示例标题');
  });

  it('优先级 agent-name > custom-title > ai-title > 第一条用户消息 > id 前 8 位', () => {
    const user = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' }, timestamp: '2026-01-01T00:00:00Z' });
    const s = scanLines([user]);
    expect(pickTitle(s, id)).toBe('hello');
    scanLines([JSON.stringify({ type: 'ai-title', aiTitle: 'AI' })], s);
    expect(pickTitle(s, id)).toBe('AI');
    scanLines([JSON.stringify({ type: 'custom-title', customTitle: 'Custom' })], s);
    expect(pickTitle(s, id)).toBe('Custom');
    scanLines([JSON.stringify({ type: 'agent-name', agentName: 'Agent' })], s);
    expect(pickTitle(s, id)).toBe('Agent');
    expect(pickTitle(newScan(), id)).toBe('356bef19');
  });

  it('用户标题以最后出现的 custom-title / agent-name 为准，且高于 ai-title', () => {
    const s = scanLines([
      JSON.stringify({ type: 'agent-name', agentName: '旧名' }),
      JSON.stringify({ type: 'custom-title', customTitle: 'SDK 新名' }),
      JSON.stringify({ type: 'ai-title', aiTitle: 'AI' }),
    ]);
    expect(pickTitle(s, id)).toBe('SDK 新名');
    const head = scanLines([JSON.stringify({ type: 'custom-title', customTitle: '头部' })], newScan());
    const tail = scanLines([JSON.stringify({ type: 'agent-name', agentName: '尾部' })], newScan());
    expect(pickTitle(mergeScans(head, tail), id)).toBe('尾部');
  });

  it('标题取最后一条', () => {
    const s = scanLines([
      JSON.stringify({ type: 'custom-title', customTitle: 'old' }),
      JSON.stringify({ type: 'custom-title', customTitle: 'new' }),
    ]);
    expect(s.customTitle).toBe('new');
  });

  it('跳过 meta / 命令回显 / 工具结果类用户消息', () => {
    const mk = (content: unknown, extra: object = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
    expect(realUserText(mk('<local-command-stdout>x</local-command-stdout>'))).toBeNull();
    expect(realUserText(mk('hi', { isMeta: true }))).toBeNull();
    expect(realUserText(mk([{ type: 'tool_result', tool_use_id: 't', content: 'x' }]))).toBeNull();
    expect(realUserText(mk([{ type: 'text', text: '你好' }]))).toEqual({ text: '你好', command: false });
    // 委派任务完成通知是 Cosyee 注入的系统消息，不能当标题 / 预览
    expect(realUserText(mk('<cosyee-delegate-notification>\nDelegate job x done\n</cosyee-delegate-notification>'))).toBeNull();
    expect(realUserText(mk('<delegate-notification>\nDelegate job x done\n</delegate-notification>'))).toBeNull();
    const n = scanLines([
      JSON.stringify(mk('<cosyee-delegate-notification>x</cosyee-delegate-notification>', { timestamp: '2026-01-01T00:00:00Z' })),
      JSON.stringify(mk('真正的问题', { timestamp: '2026-01-01T00:00:01Z' })),
    ]);
    expect(n.firstPrompt).toBe('真正的问题');
    expect(realUserText(mk('<command-name>/rename</command-name><command-args>abc</command-args>'))).toEqual({
      text: '/rename abc',
      command: true,
    });
  });

  it('长标题截断到 200 字符', () => {
    const s = scanLines([JSON.stringify({ type: 'user', message: { role: 'user', content: 'x'.repeat(500) } })]);
    expect(Array.from(pickTitle(s, id)).length).toBe(201);
  });

  it('lastActiveAt = min(最后消息时间, mtime)', () => {
    expect(pickLastActive(1000, 5000)).toBe(1000);
    expect(pickLastActive(9000, 5000)).toBe(5000);
    expect(pickLastActive(undefined, 5000)).toBe(5000);
  });

  it('样例的 lastTs 取最大时间戳', () => {
    const s = scanLines(sampleLines);
    expect(s.lastTs).toBeGreaterThan(Date.parse('2026-11-16T13:07:00Z'));
  });
});

describe('历史过滤', () => {
  it('只留 user/assistant/system，剔除个人信息条目', () => {
    const out = filterHistory(sampleLines);
    const types = new Set(out.map((e) => e.type));
    for (const bad of ['attachment', 'session-owner', 'queue-operation', 'cost-state', 'mode', 'last-prompt', 'atis-latch', 'tools-used']) {
      expect(types.has(bad)).toBe(false);
    }
    expect(types.has('user')).toBe(true);
    expect(types.has('assistant')).toBe(true);
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/accountUuid|organizationUuid|session-owner/);
    // 不含邮箱特征
    expect(text).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/);
    expect(text).not.toContain('"attachment"');
  });

  it('执行中送达的消息（queued_command 附件：插话、委派通知）保留文字与链；其它附件照丢', () => {
    const att = (attachment: unknown, typeFirst = false) =>
      JSON.stringify(
        typeFirst
          ? { type: 'attachment', attachment, uuid: 'u1', parentUuid: 'p1', timestamp: 'T', sessionId: 'S' }
          : { parentUuid: 'p1', isSidechain: false, attachment, type: 'attachment', uuid: 'u1', timestamp: 'T', cwd: '/x', rendered: [{ content: 'R' }], sessionId: 'S' },
      );
    const note = '<cosyee-delegate-notification>\nconversation_id: c\n</cosyee-delegate-notification>';
    for (const text of ['先别改，讨论一下', note]) {
      const want = [{
        type: 'attachment', uuid: 'u1', parentUuid: 'p1', sessionId: 'S', timestamp: 'T',
        attachment: { type: 'queued_command', commandMode: 'prompt', prompt: text, source_uuid: 'x' },
      }];
      const a = { type: 'queued_command', source_uuid: 'x', delivery_id: 'd', commandMode: 'prompt' };
      expect(filterHistory([att({ ...a, prompt: [{ type: 'text', text }, { type: 'image', source: {} }] })])).toEqual(want);
      expect(filterHistory([att({ ...a, prompt: text, origin: { kind: 'human' } }, true)])).toEqual(want);
    }
    expect(filterHistory([
      att({ type: 'queued_command', prompt: '<task-notification>', commandMode: 'task-notification' }),
      att({ type: 'queued_command', prompt: [{ type: 'image', source: {} }], commandMode: 'prompt' }),
      att({ type: 'file', content: 'queued_command' }, true),
    ])).toEqual([]);
  });

  it('标题条目每种只留最后一条且放在末尾', () => {
    const out = filterHistory(sampleLines);
    const tail = out.slice(-3).map((e) => e.type);
    expect(tail).toEqual(['custom-title', 'agent-name', 'ai-title']);
    expect(out.filter((e) => e.type === 'custom-title')).toHaveLength(1);
  });

  it('丢弃 system 的 session_context / prompt_snapshot，保留 turn_duration', () => {
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'session_context', content: 'env' }),
      JSON.stringify({ type: 'system', subtype: 'prompt_snapshot', content: 'p' }),
      JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 1 }),
      JSON.stringify({ type: 'api-request-body', body: 'x' }),
    ];
    const out = filterHistory(lines);
    expect(out.map((e) => e.subtype)).toEqual(['turn_duration']);
  });

  it('toolUseResult 只保留子代理相关的摘要字段；没有可留的字段就整个去掉', () => {
    const agent = { type: 'user', message: { role: 'user', content: [] }, toolUseResult: { status: 'completed', agentId: 'a1', content: 'x'.repeat(80_000) } };
    const read = { type: 'user', message: { role: 'user', content: [] }, toolUseResult: { type: 'text', file: { filePath: 'a', content: 'y'.repeat(1000) } } };
    const err = { type: 'user', message: { role: 'user', content: [] }, toolUseResult: 'Error: boom' };
    const [a, r, x] = filterHistory([agent, read, err].map((o) => JSON.stringify(o)));
    expect(a!.toolUseResult).toEqual({ status: 'completed', agentId: 'a1' });
    expect(r).not.toHaveProperty('toolUseResult');
    expect(x).not.toHaveProperty('toolUseResult');
  });

  it('非 MCP 工具结果里的图片去掉数据，MCP 的保留；用户自己贴的图不动', () => {
    const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(5000) } };
    const lines = [
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }, { type: 'tool_use', id: 't2', name: 'mcp__browser__screenshot', input: {} }] } },
      { type: 'user', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 't1', content: [img, { type: 'text', text: 'ok' }] },
        { type: 'tool_result', tool_use_id: 't2', content: [img] },
      ] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '看图' }, img] } },
    ].map((o) => JSON.stringify(o));
    const [, res, mine] = filterHistory(lines);
    const [read, mcp] = res!.message.content;
    expect(read.content).toEqual([{ type: 'image', omitted: true }, { type: 'text', text: 'ok' }]);
    expect(mcp.content).toEqual([img]);
    expect(mine!.message.content[1]).toEqual(img);
  });

  it('assistant 的 usage 只留 token 计数', () => {
    const usage = { input_tokens: 3, output_tokens: 9, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000, server_tool_use: { web_search_requests: 0 }, service_tier: 'standard' };
    const [e] = filterHistory([JSON.stringify({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [], usage } })]);
    expect(e!.message.usage).toEqual({ input_tokens: 3, output_tokens: 9, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000 });
  });

  it('assistant 的 usage 保留缓存写入明细、speed、inference_geo（算花费用）', () => {
    const usage = {
      input_tokens: 3, output_tokens: 9, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000,
      cache_creation: { ephemeral_1h_input_tokens: 100, ephemeral_5m_input_tokens: 0 }, speed: 'fast', inference_geo: 'us', service_tier: 'standard',
    };
    const [e] = filterHistory([JSON.stringify({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [], usage } })]);
    expect(e!.message.usage).toEqual({
      input_tokens: 3, output_tokens: 9, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000,
      cache_creation: { ephemeral_1h_input_tokens: 100, ephemeral_5m_input_tokens: 0 }, speed: 'fast', inference_geo: 'us',
    });
  });

  it('剥离 wireToolInputs', () => {
    const [e] = filterHistory([JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [] }, wireToolInputs: { t1: { a: 1 } } })]);
    expect(e).not.toHaveProperty('wireToolInputs');
  });

  it('剥离 rendered / attachment 字段', () => {
    const [e] = filterHistory([JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' }, rendered: 'R', renderedRole: 'user', attachment: { a: 1 } })]);
    expect(e).not.toHaveProperty('rendered');
    expect(e).not.toHaveProperty('renderedRole');
    expect(e).not.toHaveProperty('attachment');
  });

  it('剥离未使用的外壳字段、message 冗余字段与 thinking.signature', () => {
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-01-01T00:00:01Z',
      isSidechain: false,
      sessionId: 'S1',
      cwd: 'F:\\Cosyee',
      slug: 'some-slug',
      permissionDecision: 'allow',
      requestRef: 'req-1',
      requestId: 'rid-1',
      promptId: 'pid-1',
      requestedModel: 'claude-sonnet-5-5',
      advisorModel: 'claude-opus-5-5',
      userType: 'external',
      version: '2.1.0',
      gitBranch: 'main',
      message: {
        id: 'm1',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        type: 'message',
        stop_reason: 'end_turn',
        stop_sequence: null,
        diagnostics: { a: 1 },
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 'BASE64_SIG_DATA' },
          { type: 'text', text: 'hello' },
        ],
      },
    });
    const [e] = filterHistory([line]);
    expect(e).toEqual({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-01-01T00:00:01Z',
      message: {
        id: 'm1',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [
          { type: 'thinking', thinking: 'hmm' },
          { type: 'text', text: 'hello' },
        ],
      },
    });
  });
});

describe('历史分页与活跃分支裁剪', () => {
  const j = (o: object) => JSON.stringify(o);
  const user = (uuid: string, parentUuid: string | null, content: string, ts: string) =>
    j({ type: 'user', uuid, parentUuid, timestamp: ts, message: { role: 'user', content } });
  const asst = (uuid: string, parentUuid: string, id: string, text: string, ts: string, input = 100, read = 900) =>
    j({
      type: 'assistant',
      uuid,
      parentUuid,
      timestamp: ts,
      message: {
        id,
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text }],
        usage: { input_tokens: input, cache_read_input_tokens: read, output_tokens: 10 },
      },
    });

  it('分页前基于全量裁剪 rewind 废弃分支，且按轮次起点对齐切页，逐页拼回与全量一致', () => {
    const lines = [
      user('u1', null, '第一问', '2026-01-01T00:00:00Z'),
      asst('a1', 'u1', 'm1', '第一答', '2026-01-01T00:00:01Z'),
      // 被 rewind 废弃的旧支
      user('u2-dead', 'a1', '废弃问', '2026-01-01T00:00:10Z'),
      asst('a2-dead', 'u2-dead', 'm-dead', '废弃答', '2026-01-01T00:00:11Z'),
      // 从 a1 继续的新支
      user('u2', 'a1', '第二问', '2026-01-01T00:01:00Z'),
      asst('a2a', 'u2', 'm2a', '第二答段1', '2026-01-01T00:01:01Z'),
      asst('a2b', 'a2a', 'm2b', '第二答段2', '2026-01-01T00:01:02Z'),
      j({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb1',
        parentUuid: null,
        logicalParentUuid: 'a2b',
        timestamp: '2026-01-01T00:01:30Z',
        compactMetadata: { trigger: 'auto', preTokens: 150000, postTokens: 20000, durationMs: 1200 },
      }),
      user('u3', 'cb1', '第三问', '2026-01-01T00:02:00Z'),
      asst('a3', 'u3', 'm3', '第三答', '2026-01-01T00:02:01Z'),
    ];

    // limit=1 落到 a3，应向前回退对齐到 u3，包含完整第 3 轮；首页附带全量 meta（含第 1/2/3 轮 cache 与 compact）
    const p1 = filterHistoryPage(lines, { limit: 1 });
    expect(p1.entries.map((e) => e.uuid)).toEqual(['u3', 'a3']);
    expect(p1.hasMore).toBe(true);
    expect(p1.range).toEqual({
      startLine: 9,
      endLine: 10,
      startTurn: 2,
      endTurn: 3,
      totalEntries: 8,
      totalTurns: 3,
    });
    expect(p1.meta?.cache?.map((c) => [c.id, c.turn])).toEqual([['m1', 0], ['m2a', 1], ['m2b', 1], ['m3', 2]]);
    expect(p1.meta?.compactions).toHaveLength(1);
    expect(p1.meta?.compactions?.[0]?.turn).toBe(1);

    // 翻上一页：before=9，limit=2 落在 a2b，向前回退对齐到 u2（跳过已裁剪的 u2-dead/a2-dead）
    const p2 = filterHistoryPage(lines, { limit: 2, before: p1.range.startLine });
    expect(p2.entries.map((e) => e.uuid)).toEqual(['u2', 'a2a', 'a2b', 'cb1']);
    expect(p2.hasMore).toBe(true);
    expect(p2.range.startTurn).toBe(1);
    expect(p2.range.endTurn).toBe(2);
    expect(p2.meta).toBeUndefined();

    // 再翻上一页：before=5，拿到第一轮
    const p3 = filterHistoryPage(lines, { limit: 2, before: p2.range.startLine });
    expect(p3.entries.map((e) => e.uuid)).toEqual(['u1', 'a1']);
    expect(p3.hasMore).toBe(false);
    expect(p3.range.startTurn).toBe(0);
    expect(p3.range.endTurn).toBe(1);

    // 三页拼接与全量活跃分支完全一致
    const combined = [...p3.entries, ...p2.entries, ...p1.entries].map((e) => e.uuid);
    expect(combined).toEqual(['u1', 'a1', 'u2', 'a2a', 'a2b', 'cb1', 'u3', 'a3']);
  });

  it('按轮分页（turns=N / turns=all）：首屏只取最后一轮，末尾本地命令或压缩续接向前并入上一条真实提问', () => {
    const autoContinue = 'The conversation was compacted at your request. Continue the task from the summary.';
    const lines = [
      user('u0-local', null, '<command-name>/model</command-name>', '2026-01-01T00:00:00Z'),
      user('u1', 'u0-local', '第一问', '2026-01-01T00:00:10Z'),
      asst('a1', 'u1', 'm1', '第一答', '2026-01-01T00:00:11Z'),
      user('u2', 'a1', '第二问', '2026-01-01T00:01:00Z'),
      asst('a2', 'u2', 'm2', '第二答', '2026-01-01T00:01:01Z'),
      user('u3', 'a2', '第三问', '2026-01-01T00:02:00Z'),
      asst('a3a', 'u3', 'm3a', '第三答前半', '2026-01-01T00:02:01Z'),
      user('u3-compact', 'a3a', '<command-name>/compact</command-name>', '2026-01-01T00:02:10Z'),
      j({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb1',
        parentUuid: null,
        logicalParentUuid: 'u3-compact',
        timestamp: '2026-01-01T00:02:11Z',
        compactMetadata: { trigger: 'manual', preTokens: 100000, postTokens: 15000, durationMs: 800 },
      }),
      j({ type: 'user', uuid: 'u3-sum', parentUuid: 'cb1', isCompactSummary: true, timestamp: '2026-01-01T00:02:12Z', message: { role: 'user', content: '摘要' } }),
      user('u3-cont', 'u3-sum', autoContinue, '2026-01-01T00:02:13Z'),
      asst('a3b', 'u3-cont', 'm3b', '第三答续接', '2026-01-01T00:02:14Z'),
    ];

    // 首屏 turns=1：末尾是 /compact + 摘要 + 续接，应向前扩到 u3（真实用户提问）
    const p1 = filterHistoryPage(lines, { turns: 1 });
    expect(p1.entries.map((e) => e.uuid)).toEqual(['u3', 'a3a', 'u3-compact', 'cb1', 'u3-sum', 'u3-cont', 'a3b']);
    expect(p1.hasMore).toBe(true);
    expect(p1.range.startLine).toBe(6);
    expect(p1.range.startTurn).toBe(3);
    expect(p1.range.totalTurns).toBe(6);
    expect(p1.meta?.cache).toHaveLength(4);

    // 向上取 1 轮：before=6，返回 u2 + a2
    const p2 = filterHistoryPage(lines, { turns: 1, before: p1.range.startLine });
    expect(p2.entries.map((e) => e.uuid)).toEqual(['u2', 'a2']);
    expect(p2.hasMore).toBe(true);
    expect(p2.range.startLine).toBe(4);
    expect(p2.range.startTurn).toBe(2);
    expect(p2.meta).toBeUndefined();

    // 再向上取 1 轮：已到第一条真实用户提问，连同开头的本地命令 u0-local 一起返回且 hasMore=false
    const p3 = filterHistoryPage(lines, { turns: 1, before: p2.range.startLine });
    expect(p3.entries.map((e) => e.uuid)).toEqual(['u0-local', 'u1', 'a1']);
    expect(p3.hasMore).toBe(false);
    expect(p3.range.startLine).toBe(1);
    expect(p3.range.startTurn).toBe(0);

    // turns='all' + before=6：一次取回 u3 之前的全部条目
    const rest = filterHistoryPage(lines, { turns: 'all', before: p1.range.startLine });
    expect(rest.entries.map((e) => e.uuid)).toEqual(['u0-local', 'u1', 'a1', 'u2', 'a2']);
    expect(rest.hasMore).toBe(false);
    expect(rest.range.startTurn).toBe(0);
    expect(rest.range.endTurn).toBe(3);
  });
});

describe('DetailScan（会话详情统计）', () => {
  const j = (o: object) => JSON.stringify(o);
  const user = (uuid: string, parentUuid: string | null, content: unknown, extra: object = {}) =>
    j({ type: 'user', uuid, parentUuid, message: { role: 'user', content }, ...extra });
  const asst = (uuid: string, parentUuid: string | null, content: unknown[], extra: object = {}, msgExtra: object = {}) =>
    j({ type: 'assistant', uuid, parentUuid, message: { role: 'assistant', model: 'claude-sonnet-5-5', content, ...msgExtra }, ...extra });

  it('样例与只有一条用户消息：lastPrompt 为 null，HEAD 分支为 null', () => {
    const d = scanDetail(sampleLines);
    expect(d.userMessages).toBe(1);
    expect(d.firstPrompt).toBe('只回复 ok');
    expect(d.lastPrompt).toBeNull();
    expect(d.lastReply).toBe('ok');
    expect(d.toolCalls).toBe(1);
    expect(d.model).toBe('claude-haiku-5-5');
    expect(d.branch).toBeNull();
    expect(d.contextTokens).toBe(2);
    expect(d.createdAt).toBe(Date.parse('2026-11-16T13:07:00.714Z'));
    expect(d.lastMessageAt).toBe(Date.parse('2026-11-16T13:09:00.100Z'));
  });

  it('rewind 分支排除：旧支的用户消息 / 工具 / 回复 / 用量 / 分支全部不计入', () => {
    const lines = [
      user('u1', null, '第一问', { timestamp: '2026-01-01T00:00:00Z', gitBranch: 'main' }),
      asst('a1', 'u1', [{ type: 'text', text: '第一答' }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }],
        { timestamp: '2026-01-01T00:00:01Z', gitBranch: 'main' },
        { usage: { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 300 } }),
      // 被 rewind 废弃的旧支
      user('u2-old', 'a1', '废弃提问', { timestamp: '2026-01-01T00:01:00Z', gitBranch: 'old-branch' }),
      asst('a2-old', 'u2-old', [{ type: 'text', text: '废弃回答' }, { type: 'tool_use', id: 't-old', name: 'Bash', input: {} }],
        { timestamp: '2026-01-01T00:01:05Z', gitBranch: 'old-branch' },
        { model: 'claude-opus-5-5', usage: { input_tokens: 9999 } }),
      // rewind 后从 a1 起的新支
      user('u2-new', 'a1', '新提问', { timestamp: '2026-01-01T00:02:00Z', gitBranch: 'feat/new' }),
      asst('a2-new', 'u2-new', [{ type: 'text', text: '新回答' }],
        { timestamp: '2026-01-01T00:02:05Z', gitBranch: 'feat/new' },
        { usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 } }),
    ];
    const d = scanDetail(lines);
    expect(d).toEqual({
      createdAt: Date.parse('2026-01-01T00:00:00Z'),
      lastMessageAt: Date.parse('2026-01-01T00:02:05Z'),
      userMessages: 2,
      toolCalls: 1,
      firstPrompt: '第一问',
      lastPrompt: '新提问',
      lastReply: '新回答',
      model: 'claude-sonnet-5-5',
      branch: 'feat/new',
      contextTokens: 60,
    });
  });

  it('并行工具的旁支不算废弃，且 tool_use 按 id 去重', () => {
    const lines = [
      user('u1', null, '查两个文件', { timestamp: '2026-01-01T00:00:00Z' }),
      asst('a1', 'u1', [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }], { timestamp: '2026-01-01T00:00:01Z' }),
      // 同一条消息分多行写出，重复出现 t1，外加并行分支 a1b 的 t2
      asst('a1b', 'a1', [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }, { type: 'tool_use', id: 't2', name: 'Grep', input: {} }], { timestamp: '2026-01-01T00:00:02Z' }),
      // 兄弟 tool_result 旁支（非用户输入起点，不算废弃）
      user('tr-side', 'a1', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }], { timestamp: '2026-01-01T00:00:03Z' }),
      asst('a-side', 'tr-side', [{ type: 'tool_use', id: 't3', name: 'Glob', input: {} }], { timestamp: '2026-01-01T00:00:04Z' }),
      // 主链从 a1b 继续
      user('tr-main', 'a1b', [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }], { timestamp: '2026-01-01T00:00:05Z' }),
      asst('a2', 'tr-main', [{ type: 'text', text: '查完了' }], { timestamp: '2026-01-01T00:00:06Z' }),
    ];
    const d = scanDetail(lines);
    expect(d.userMessages).toBe(1);
    expect(d.toolCalls).toBe(3);
    expect(d.lastReply).toBe('查完了');
  });

  it('compact 边界：沿 logicalParentUuid 接上链，且清空之前的 contextTokens', () => {
    const base = [
      user('u1', null, '压缩前问题', { timestamp: '2026-01-01T00:00:00Z' }),
      asst('a1', 'u1', [{ type: 'text', text: '压缩前回答' }],
        { timestamp: '2026-01-01T00:00:05Z' },
        { usage: { input_tokens: 50000, cache_read_input_tokens: 100000 } }),
      // 废弃分支，验证 compact 边界接链后 rewind 过滤仍然生效
      user('u-dead', 'a1', '被回退的问题', { timestamp: '2026-01-01T00:00:10Z' }),
      j({ type: 'system', subtype: 'compact_boundary', uuid: 'cb1', parentUuid: null, logicalParentUuid: 'a1', timestamp: '2026-01-01T00:01:00Z' }),
      user('u-sum', 'cb1', '压缩摘要正文', { isCompactSummary: true, timestamp: '2026-01-01T00:01:01Z' }),
    ];
    const afterCompact = scanDetail(base);
    expect(afterCompact.userMessages).toBe(1);
    expect(afterCompact.firstPrompt).toBe('压缩前问题');
    expect(afterCompact.contextTokens).toBeNull();
    expect(afterCompact.createdAt).toBe(Date.parse('2026-01-01T00:00:00Z'));

    // 压缩后再发一次请求，contextTokens 恢复为新请求的值
    const afterNewReq = scanDetail([
      ...base,
      user('u2', 'u-sum', '压缩后继续', { timestamp: '2026-01-01T00:02:00Z' }),
      asst('a2', 'u2', [{ type: 'text', text: '继续回答' }],
        { timestamp: '2026-01-01T00:02:05Z' },
        { usage: { input_tokens: 1200, cache_creation_input_tokens: 300, cache_read_input_tokens: 500 } }),
    ]);
    expect(afterNewReq.userMessages).toBe(2);
    expect(afterNewReq.firstPrompt).toBe('压缩前问题');
    expect(afterNewReq.lastPrompt).toBe('压缩后继续');
    expect(afterNewReq.contextTokens).toBe(2000);
  });

  it('跳过 <synthetic>、isSidechain 与坏行', () => {
    const lines = [
      'not valid json {',
      '',
      user('u1', null, '你好', { timestamp: '2026-01-01T00:00:00Z', gitBranch: 'dev' }),
      asst('a1', 'u1', [{ type: 'text', text: '正常回复' }],
        { timestamp: '2026-01-01T00:00:01Z' },
        { model: 'claude-opus-5-5', usage: { input_tokens: 500 } }),
      // synthetic 消息：回复、模型、用量均不算
      asst('a-syn', 'a1', [{ type: 'text', text: 'No response requested.' }],
        { timestamp: '2026-01-01T00:00:02Z' },
        { model: '<synthetic>', usage: { input_tokens: 999 } }),
      // sidechain 全部不统计
      user('u-sub', 'a-syn', '子代理问题', { isSidechain: true, timestamp: '2026-01-01T00:05:00Z', gitBranch: 'sub-branch' }),
      asst('a-sub', 'u-sub', [{ type: 'text', text: '子代理回复' }, { type: 'tool_use', id: 't-sub', name: 'Read', input: {} }],
        { isSidechain: true, timestamp: '2026-01-01T00:05:01Z' },
        { model: 'claude-haiku-5-5', usage: { input_tokens: 888 } }),
      // 末尾切换到 detached HEAD
      j({ type: 'system', subtype: 'turn_duration', uuid: 's1', parentUuid: 'a-syn', timestamp: '2026-01-01T00:00:03Z', gitBranch: 'HEAD' }),
    ];
    const d = scanDetail(lines);
    expect(d).toEqual({
      createdAt: Date.parse('2026-01-01T00:00:00Z'),
      lastMessageAt: Date.parse('2026-01-01T00:00:03Z'),
      userMessages: 1,
      toolCalls: 0,
      firstPrompt: '你好',
      lastPrompt: null,
      lastReply: '正常回复',
      model: 'claude-opus-5-5',
      branch: null,
      contextTokens: 500,
    });
  });

  it('执行中插话（queued_command prompt）计为用户消息，系统通知除外；超 240 字单行截断', () => {
    const longPrompt = '甲\n  乙' + '字'.repeat(300);
    const longReply = '第一段' + 'a'.repeat(10);
    const longReply2 = '最终\r\n回复' + '🎉'.repeat(260);
    const lines = [
      user('u1', null, longPrompt, { timestamp: '2026-01-01T00:00:00Z' }),
      asst('a1', 'u1', [{ type: 'text', text: longReply }], { timestamp: '2026-01-01T00:00:01Z' }),
      // 系统通知插话：不算用户消息，但仍保留链节点
      j({
        type: 'attachment', uuid: 'att-note', parentUuid: 'a1', timestamp: '2026-01-01T00:00:02Z',
        attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '<cosyee-delegate-notification>done</cosyee-delegate-notification>' },
      }),
      // 真实用户插话（数组格式）
      j({
        type: 'attachment', uuid: 'att-steer', parentUuid: 'att-note', timestamp: '2026-01-01T00:00:03Z',
        attachment: { type: 'queued_command', commandMode: 'prompt', prompt: [{ type: 'text', text: '先别改，\n讨论一下' }] },
      }),
      asst('a2', 'att-steer', [{ type: 'text', text: '   ' }, { type: 'text', text: longReply2 }], { timestamp: '2026-01-01T00:00:04Z' }),
    ];
    const d = scanDetail(lines);
    expect(d.userMessages).toBe(2);
    expect(d.firstPrompt).not.toContain('\n');
    expect(Array.from(d.firstPrompt!).length).toBe(DETAIL_TEXT_MAX + 1);
    expect(d.firstPrompt!.endsWith('…')).toBe(true);
    expect(d.lastPrompt).toBe('先别改， 讨论一下');
    expect(d.lastReply).not.toContain('\n');
    expect(Array.from(d.lastReply!).length).toBe(DETAIL_TEXT_MAX + 1);
    expect(d.lastReply!.endsWith('…')).toBe(true);
  });

  it('空记录返回全空默认值', () => {
    expect(scanDetail([])).toEqual({
      createdAt: null,
      lastMessageAt: null,
      userMessages: 0,
      toolCalls: 0,
      firstPrompt: null,
      lastPrompt: null,
      lastReply: null,
      model: null,
      branch: null,
      contextTokens: null,
    });
  });
});

describe('实时事件图片裁剪', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  const text = { type: 'text', text: 'hello' };
  const toolResult = (toolUseId: string, content: unknown[]) => ({
    type: 'tool_result',
    tool_use_id: toolUseId,
    content,
  });
  const userEvent = (blocks: unknown[]) => ({
    type: 'user',
    message: { role: 'user', content: blocks },
  });
  const assistantEvent = (id: string, name: string) => ({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name }] },
  });

  it('keepsImages 只保留 MCP 与未知工具', () => {
    expect(keepsImages(undefined)).toBe(true);
    expect(keepsImages('mcp__computer__screenshot')).toBe(true);
    expect(keepsImages('Read')).toBe(false);
  });

  it('dropImages 按工具名省略非 MCP 图片，MCP / 未知工具原样保留', () => {
    const mcp = toolResult('t1', [image]);
    const read = toolResult('t2', [text, image]);
    const unknown = toolResult('t3', [image]);
    const names = (id: string) => ({ t1: 'mcp__x', t2: 'Read' })[id];
    const content = [mcp, read, unknown];
    const out = dropImages(content, names) as typeof content;
    expect(out[0]).toBe(mcp);
    expect(out[1]).toEqual({ ...read, content: [text, { type: 'image', omitted: true }] });
    expect(out[2]).toBe(unknown);
    const noImg = [toolResult('t2', [text])];
    expect(dropImages(noImg, () => 'Read')).toBe(noImg);
    expect(read.content[1]).toBe(image);
  });

  it('EventNameIndex 收集 assistant tool_use，支持覆盖、忽略无关事件并有容量上限', () => {
    const idx = new EventNameIndex();
    idx.observe(assistantEvent('tu1', 'Read'));
    idx.observe({ type: 'user', message: { content: [{ type: 'tool_use', id: 'tu2', name: 'Read' }] } });
    idx.observe({ type: 'assistant', message: { content: [{ type: 'tool_use', id: '', name: 'Read' }, { type: 'text', text: 'x' }] } });
    expect(idx.get('tu1')).toBe('Read');
    expect(idx.get('tu2')).toBeUndefined();
    idx.observe(assistantEvent('tu1', 'mcp__x'));
    expect(idx.get('tu1')).toBe('mcp__x');
    for (let i = 0; i < 4096; i++) idx.observe(assistantEvent(`id-${i}`, 'Read'));
    expect(idx.get('tu1')).toBeUndefined();
    expect(idx.get('id-4095')).toBe('Read');
    idx.clear();
    expect(idx.get('id-4095')).toBeUndefined();
  });

  it('stripEventImages 省略非 MCP 工具结果图片，保留 MCP / 未知工具与用户顶层图片', () => {
    const names = new Map([['t1', 'Read'], ['t2', 'mcp__computer__screenshot']]);
    const readEv = userEvent([toolResult('t1', [text, image])]);
    const readOut = stripEventImages(readEv, names) as typeof readEv;
    expect(readOut).not.toBe(readEv);
    expect(readOut.message.content[0]).toEqual({ type: 'tool_result', tool_use_id: 't1', content: [text, { type: 'image', omitted: true }] });
    expect(readEv.message.content[0]).toEqual(toolResult('t1', [text, image]));

    const mcpEv = userEvent([toolResult('t2', [image])]);
    expect(stripEventImages(mcpEv, names)).toBe(mcpEv);
    const unknownEv = userEvent([toolResult('t-missing', [image])]);
    expect(stripEventImages(unknownEv, names)).toBe(unknownEv);
    const topLevel = userEvent([image, text]);
    expect(stripEventImages(topLevel, names)).toBe(topLevel);
    const asst = assistantEvent('tu9', 'Read');
    expect(stripEventImages(asst, names)).toBe(asst);
    expect(stripEventImages(null, names)).toBeNull();
  });

  it('stripEventImages forceAll 省略全部 tool_result 图片，但仍保留用户顶层贴图', () => {
    const names = new Map([['t1', 'Read'], ['t2', 'mcp__x']]);
    const mcpEv = userEvent([toolResult('t2', [image])]);
    const omitOut = stripEventImages(mcpEv, names, true) as typeof mcpEv;
    expect(omitOut).not.toBe(mcpEv);
    expect(omitOut.message.content[0]).toEqual({ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'image', omitted: true }] });
    expect(mcpEv.message.content[0]).toEqual(toolResult('t2', [image]));
    const topLevel = userEvent([image]);
    expect(stripEventImages(topLevel, names, true)).toBe(topLevel);
    const noImg = userEvent([toolResult('t1', [text])]);
    expect(stripEventImages(noImg, names, true)).toBe(noImg);
  });
});
