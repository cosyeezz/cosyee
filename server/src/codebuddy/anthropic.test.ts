// Anthropic Messages ⇄ CodeBuddy 上游事件的转换：请求整理、SSE 序列、错误映射。纯函数，不碰网络。
import { describe, expect, it } from 'vitest';
import {
  AnthropicMessageCollector,
  AnthropicRequestError,
  AnthropicSseWriter,
  MAX_TOOLS,
  anthropicError,
  estimateTokens,
  failureFromEvents,
  resolveModel,
  toNative,
} from './anthropic.js';
import type { NativeModel, NativeStreamEvent, NativeTokenUsage } from './native/contracts.js';

const mk = (id: string, over: Partial<NativeModel> = {}): NativeModel => ({
  id,
  name: id.toUpperCase(),
  input: ['text', 'image'],
  maxOutputTokens: 8000,
  thinking: { supported: true, levels: { off: 'off', low: 'low', medium: 'medium', high: 'high' } },
  ...over,
});
const FLASH = mk('glm-5.3-flash');
const MAIN = mk('glm-5.2');
const TEXT_ONLY = mk('text-only', { input: ['text'] });
const MODELS = [MAIN, FLASH, TEXT_ONLY];

const schema = { type: 'object', properties: {} };
const tool = (name: string) => ({ name, description: `d-${name}`, input_schema: schema });
const usage: NativeTokenUsage = { input: 11, output: 22, cacheRead: 3, cacheWrite: 0, totalTokens: 33 };

function req(extra: Record<string, unknown> = {}) {
  return { model: 'glm-5.2', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }], ...extra };
}

describe('resolveModel', () => {
  it('id 与名称不区分大小写', () => {
    expect(resolveModel('GLM-5.2', MODELS)).toBe(MAIN);
    expect(resolveModel('TEXT-ONLY', MODELS)).toBe(TEXT_ONLY);
  });
  it('末尾的 [1m] 后缀先剥掉再匹配', () => {
    expect(resolveModel('text-only[1m]', MODELS)).toBe(TEXT_ONLY);
    expect(resolveModel('TEXT-ONLY[1M]', MODELS)).toBe(TEXT_ONLY);
  });
  it('claude-* 用主力模型，haiku 档用快模型', () => {
    expect(resolveModel('claude-sonnet-4-5', MODELS)).toBe(MAIN);
    expect(resolveModel('claude-3-5-haiku-latest', MODELS)).toBe(FLASH);
    expect(resolveModel(undefined, MODELS)).toBe(MAIN);
  });
  it('默认模型不在目录里退回第一个，目录为空报 500', () => {
    expect(resolveModel('x', [TEXT_ONLY])).toBe(TEXT_ONLY);
    expect(() => resolveModel('x', [])).toThrow(AnthropicRequestError);
    try {
      resolveModel('x', []);
    } catch (e) {
      expect((e as AnthropicRequestError).status).toBe(500);
    }
  });
});

describe('toNative：消息', () => {
  it('system（字符串与 text 块数组）、多轮、字符串 content', () => {
    const a = toNative(req({ system: 'be brief' }), MODELS);
    expect(a.context.systemPrompt).toBe('be brief');
    const b = toNative(
      req({
        system: [
          { type: 'text', text: 'A' },
          { type: 'text', text: 'B' },
        ],
        messages: [
          { role: 'user', content: 'q1' },
          { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
          { role: 'user', content: [{ type: 'text', text: 'q2' }] },
        ],
      }),
      MODELS,
    );
    expect(b.context.systemPrompt).toBe('A\n\nB');
    expect(b.context.messages).toEqual([
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
      { role: 'user', content: 'q2' },
    ]);
    expect(toNative(req(), MODELS).context.systemPrompt).toBeUndefined();
  });

  it('tool_use / tool_result 往返，结果排在同一条 user 消息文字之前', () => {
    const n = toNative(
      req({
        messages: [
          { role: 'user', content: 'run it' },
          { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { cmd: 'ls' } }] },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'and then?' },
              { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'file.txt' }], is_error: false },
            ],
          },
        ],
      }),
      MODELS,
    );
    expect(n.context.messages).toEqual([
      { role: 'user', content: 'run it' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'ok' },
          { type: 'toolCall', id: 'toolu_1', name: 'Bash', arguments: { cmd: 'ls' } },
        ],
      },
      { role: 'toolResult', toolCallId: 'toolu_1', toolName: 'Bash', isError: false, content: 'file.txt' },
      { role: 'user', content: 'and then?' },
    ]);
  });

  it('is_error 的 tool_result 保留错误标记', () => {
    const n = toNative(
      req({
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'boom', is_error: true }] },
        ],
      }),
      MODELS,
    );
    expect(n.context.messages[1]).toMatchObject({ role: 'toolResult', isError: true, content: 'boom' });
  });

  it('缺少 tool_result 的调用补一条错误结果（下一条 user 消息前、结尾处都补）', () => {
    const n = toNative(
      req({
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }, { type: 'tool_use', id: 't2', name: 'Read', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'r2' }, { type: 'text', text: 'next' }] },
          { role: 'assistant', content: [{ type: 'tool_use', id: 't3', name: 'Grep', input: {} }] },
        ],
      }),
      MODELS,
    );
    const m = n.context.messages;
    expect(m.map((x) => x.role)).toEqual(['assistant', 'toolResult', 'toolResult', 'user', 'assistant', 'toolResult']);
    expect(m[1]).toMatchObject({ toolCallId: 't2', content: 'r2', isError: false });
    expect(m[2]).toMatchObject({ toolCallId: 't1', toolName: 'Bash', isError: true });
    expect(m[5]).toMatchObject({ toolCallId: 't3', toolName: 'Grep', isError: true });
    expect(typeof (m[2] as { content: unknown }).content).toBe('string');
  });

  it('孤立的 tool_result 变成普通文字，不让请求失败', () => {
    const n = toNative(
      req({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'nope', content: 'stray output' }, { type: 'text', text: 'ask' }] }] }),
      MODELS,
    );
    expect(n.context.messages).toEqual([{ role: 'user', content: 'stray output\nask' }]);
  });

  it('tool_use 的 id / 名称非法或重复报 400', () => {
    const bad = (id: string, name: string) =>
      toNative(req({ messages: [{ role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] }] }), MODELS);
    expect(() => bad('bad id!', 'Bash')).toThrow(AnthropicRequestError);
    expect(() => bad('t1', 'bad name')).toThrow(AnthropicRequestError);
    expect(() =>
      toNative(
        req({ messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'd', name: 'A', input: {} }, { type: 'tool_use', id: 'd', name: 'A', input: {} }] }] }),
        MODELS,
      ),
    ).toThrow(/tool_use/);
  });

  it('messages 为空 / role 非法 / 请求体不是对象报 400', () => {
    expect(() => toNative(req({ messages: [] }), MODELS)).toThrow(AnthropicRequestError);
    expect(() => toNative(req({ messages: [{ role: 'tool', content: 'x' }] }), MODELS)).toThrow(/role/);
    expect(() => toNative([], MODELS)).toThrow(AnthropicRequestError);
    expect(() => toNative(null, MODELS)).toThrow(AnthropicRequestError);
  });

  it('图片：支持图片的模型原样带上，不支持 / 格式不对的变占位文字', () => {
    const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
    const ok = toNative(req({ messages: [{ role: 'user', content: [{ type: 'text', text: 'see' }, img] }] }), MODELS);
    expect(ok.context.messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'see' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      ],
    });
    const noImg = toNative(req({ model: 'text-only', messages: [{ role: 'user', content: [img] }] }), MODELS);
    expect(noImg.context.messages[0]).toEqual({ role: 'user', content: '[图片已省略：当前模型不支持图片输入]' });
    for (const source of [
      { type: 'url', url: 'http://x/y.png' },
      { type: 'base64', media_type: 'image/svg+xml', data: 'AAAA' },
      { type: 'base64', media_type: 'image/png', data: 'not base64!' },
    ]) {
      const n = toNative(req({ messages: [{ role: 'user', content: [{ type: 'image', source }] }] }), MODELS);
      expect(n.context.messages[0]).toEqual({ role: 'user', content: '[图片已省略：格式或大小不受支持]' });
    }
  });

  it('tool_result 里带图片时结果内容是块数组', () => {
    const n = toNative(
      req({
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 't1',
                content: [{ type: 'text', text: 'shot' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } }],
              },
            ],
          },
        ],
      }),
      MODELS,
    );
    expect(n.context.messages[1]).toMatchObject({
      role: 'toolResult',
      content: [
        { type: 'text', text: 'shot' },
        { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' },
      ],
    });
  });

  it('thinking 块只带原文（丢签名），redacted_thinking 丢掉，空思考丢掉', () => {
    const n = toNative(
      req({
        messages: [
          { role: 'user', content: 'q' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'hmm', signature: 'sig' },
              { type: 'thinking', thinking: '', signature: 's' },
              { type: 'redacted_thinking', data: 'zzz' },
              { type: 'text', text: 'a' },
            ],
          },
        ],
      }),
      MODELS,
    );
    expect(n.context.messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'hmm' },
        { type: 'text', text: 'a' },
      ],
    });
  });
});

describe('toNative：thinking / 采样 / max_tokens', () => {
  it('thinking 预算映射到模型支持的档位', () => {
    expect(toNative(req({ thinking: { type: 'enabled', budget_tokens: 1024 } }), MODELS).options.reasoning).toBe('low');
    expect(toNative(req({ thinking: { type: 'enabled', budget_tokens: 8000 } }), MODELS).options.reasoning).toBe('medium');
    expect(toNative(req({ thinking: { type: 'enabled', budget_tokens: 32000 } }), MODELS).options.reasoning).toBe('high');
    expect(toNative(req({ thinking: { type: 'adaptive' } }), MODELS).options.reasoning).toBe('high');
    expect(toNative(req({ thinking: { type: 'disabled' } }), MODELS).options.reasoning).toBe('off');
    expect(toNative(req(), MODELS).options.reasoning).toBeUndefined();
  });
  it('模型缺的档位取最近一档，不支持思考的模型不传', () => {
    const m = mk('glm-5.2', { thinking: { supported: true, levels: { low: 'low', high: 'high' } } });
    expect(toNative(req({ thinking: { type: 'enabled', budget_tokens: 8000 } }), [m]).options.reasoning).toBe('high');
    const none = mk('glm-5.2', { thinking: { supported: false } });
    expect(toNative(req({ thinking: { type: 'enabled', budget_tokens: 8000 } }), [none]).options.reasoning).toBeUndefined();
  });

  it('max_tokens 截到模型上限；无效值不传；模型没有上限时原样', () => {
    expect(toNative(req({ max_tokens: 64000 }), MODELS).options.maxTokens).toBe(8000);
    expect(toNative(req({ max_tokens: 50 }), MODELS).options.maxTokens).toBe(50);
    expect(toNative(req({ max_tokens: 0 }), MODELS).options.maxTokens).toBeUndefined();
    expect(toNative(req({ max_tokens: 1.5 }), MODELS).options.maxTokens).toBeUndefined();
    const open = mk('glm-5.2', { maxOutputTokens: undefined });
    expect(toNative(req({ max_tokens: 64000 }), [open]).options.maxTokens).toBe(64000);
  });

  it('temperature / top_p / stop_sequences', () => {
    const n = toNative(req({ temperature: 0.5, top_p: 0.9, stop_sequences: ['a', '', 5, 'b', 'c', 'd', 'e'] }), MODELS);
    expect(n.options.temperature).toBe(0.5);
    expect(n.options.samplingParams).toEqual({ top_p: 0.9, stop: ['a', 'b', 'c', 'd'] });
    const bad = toNative(req({ temperature: 9, top_p: 2 }), MODELS);
    expect(bad.options.temperature).toBeUndefined();
    expect(bad.options.samplingParams).toBeUndefined();
  });

  it('stream 标志与 validateToolInput 原样放行参数', () => {
    expect(toNative(req({ stream: true }), MODELS).stream).toBe(true);
    expect(toNative(req(), MODELS).stream).toBe(false);
    const call = { id: 'a', name: 'b', arguments: { x: 1 } };
    expect(toNative(req(), MODELS).options.validateToolInput?.({ name: 'b', description: '', parameters: {} }, call)).toBe(call.arguments);
  });
});

describe('toNative：工具与 tool_choice', () => {
  it('跳过没有 input_schema / 名字非法 / 重复的工具', () => {
    const n = toNative(
      req({ tools: [tool('Bash'), { name: 'web_search', type: 'web_search_20250305' }, tool('bad name'), tool('Bash'), tool('Read')] }),
      MODELS,
    );
    expect(n.context.tools?.map((t) => t.name)).toEqual(['Bash', 'Read']);
    expect(n.context.tools?.[0]).toEqual({ name: 'Bash', description: 'd-Bash', parameters: schema });
  });

  it('超过 128 个时保留内置工具、先丢 mcp__*，且保持原顺序', () => {
    const tools = [tool('mcp__a__first')];
    for (let i = 0; i < 100; i++) tools.push(tool(`Builtin${i}`));
    for (let i = 0; i < 60; i++) tools.push(tool(`mcp__s__t${i}`));
    tools.push(tool('Last'));
    const n = toNative(req({ tools }), MODELS);
    const names = n.context.tools!.map((t) => t.name);
    expect(names).toHaveLength(MAX_TOOLS);
    expect(names.filter((x) => !x.startsWith('mcp__'))).toHaveLength(101);
    expect(names).toContain('Last');
    expect(names).toContain('Builtin99');
    // 被保留的 mcp 工具是靠前的 27 个：mcp__a__first 与 mcp__s__t0..t25
    expect(names.filter((x) => x.startsWith('mcp__'))).toHaveLength(27);
    expect(names).toContain('mcp__a__first');
    expect(names).not.toContain('mcp__s__t59');
    expect(names[0]).toBe('mcp__a__first');
    expect(n.droppedTools).toBe(tools.length - MAX_TOOLS);
  });

  it('内置工具本身超过 128 个时截到 128', () => {
    const tools = Array.from({ length: 140 }, (_, i) => tool(`T${i}`));
    const n = toNative(req({ tools }), MODELS);
    expect(n.context.tools).toHaveLength(MAX_TOOLS);
    expect(n.droppedTools).toBe(12);
  });

  it('tool_choice 映射', () => {
    const t = [tool('Bash'), tool('Read')];
    const choice = (c: unknown, tools: unknown = t) => toNative(req({ tools, tool_choice: c }), MODELS).options.toolChoice;
    expect(choice({ type: 'auto' })).toBe('auto');
    expect(choice({ type: 'any' })).toBe('required');
    expect(choice({ type: 'none' })).toBe('none');
    expect(choice({ type: 'tool', name: 'Read' })).toEqual({ type: 'function', function: { name: 'Read' } });
    expect(choice({ type: 'tool', name: 'Missing' })).toBeUndefined();
    expect(choice({ type: 'auto' }, [])).toBeUndefined();
    expect(choice({ type: 'none' }, [])).toBe('none');
    expect(toNative(req({ tools: t }), MODELS).options.toolChoice).toBeUndefined();
  });
});

describe('estimateTokens', () => {
  it('按字符粗估，至少 1', () => {
    expect(estimateTokens({})).toBeGreaterThanOrEqual(1);
    expect(estimateTokens(null)).toBeGreaterThanOrEqual(1);
    const small = estimateTokens(req());
    const big = estimateTokens(req({ system: 'x'.repeat(4000) }));
    expect(big).toBeGreaterThan(small + 900);
  });
});

// ───────────── SSE ─────────────

function sse() {
  const chunks: string[] = [];
  const w = new AnthropicSseWriter((c) => chunks.push(c), 'glm-5.2', 'msg_test');
  const events = () =>
    chunks.map((c) => {
      const m = /^event: (\S+)\ndata: (.*)\n\n$/s.exec(c)!;
      return { event: m[1]!, data: JSON.parse(m[2]!) };
    });
  return { w, chunks, events, names: () => events().map((e) => e.event) };
}
const toolEnd = (id: string, name: string, args: Record<string, unknown>): NativeStreamEvent => ({ type: 'tool-end', call: { id, name, arguments: args } });

describe('AnthropicSseWriter', () => {
  it('首个内容事件之前不写任何字节（committed=false）', () => {
    const { w, chunks } = sse();
    for (const ev of [
      { type: 'start' },
      { type: 'response-id', id: 'r' },
      { type: 'thinking-level', level: 'low' },
      { type: 'usage', state: 'partial' },
      { type: 'thinking', delta: '' },
      { type: 'tool-delta', id: 't', delta: '{' },
    ] as NativeStreamEvent[]) {
      w.push(ev);
    }
    expect(w.committed).toBe(false);
    expect(chunks).toEqual([]);
  });

  it('文本 + 工具调用流的事件顺序', () => {
    const { w, events, names } = sse();
    w.push({ type: 'start' });
    w.push({ type: 'text', delta: 'Hel' });
    expect(w.committed).toBe(true);
    w.push({ type: 'text', delta: 'lo' });
    w.push({ type: 'tool-start', id: 'toolu_1', name: 'Bash' });
    w.push({ type: 'tool-delta', id: 'toolu_1', delta: '{"cmd"' });
    w.push(toolEnd('toolu_1', 'Bash', { cmd: 'ls' }));
    w.push({ type: 'usage', state: 'complete', counts: usage });
    w.push({ type: 'done', reason: 'toolUse' });
    expect(names()).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    const ev = events();
    expect(ev[0]!.data.message).toMatchObject({ id: 'msg_test', model: 'glm-5.2', role: 'assistant', content: [], stop_reason: null });
    expect(ev[1]!.data).toMatchObject({ index: 0, content_block: { type: 'text', text: '' } });
    expect(ev[2]!.data.delta).toEqual({ type: 'text_delta', text: 'Hel' });
    expect(ev[3]!.data.delta).toEqual({ type: 'text_delta', text: 'lo' });
    expect(ev[4]!.data).toEqual({ type: 'content_block_stop', index: 0 });
    expect(ev[5]!.data).toMatchObject({ index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } });
    expect(ev[6]!.data).toMatchObject({ index: 1, delta: { type: 'input_json_delta', partial_json: '{"cmd":"ls"}' } });
    expect(ev[7]!.data).toEqual({ type: 'content_block_stop', index: 1 });
    expect(ev[8]!.data).toMatchObject({
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 },
    });
  });

  it('thinking 与 text 各自成块，块下标递增', () => {
    const { w, events } = sse();
    w.push({ type: 'thinking', delta: 'a' });
    w.push({ type: 'thinking', delta: 'b' });
    w.push({ type: 'text', delta: 'x' });
    w.push({ type: 'done', reason: 'stop' });
    const ev = events();
    expect(ev.map((e) => e.event)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    expect(ev[1]!.data).toMatchObject({ index: 0, content_block: { type: 'thinking' } });
    expect(ev[2]!.data.delta).toEqual({ type: 'thinking_delta', thinking: 'a' });
    expect(ev[5]!.data).toMatchObject({ index: 1, content_block: { type: 'text' } });
    expect(ev[8]!.data.delta.stop_reason).toBe('end_turn');
  });

  it('只有 tool-start 就提交（写 message_start），但没有工具块', () => {
    const { w, names } = sse();
    w.push({ type: 'tool-start', id: 't', name: 'Bash' });
    expect(w.committed).toBe(true);
    expect(names()).toEqual(['message_start']);
  });

  it('done 的 length 映射为 max_tokens；没有 usage 时用 0', () => {
    const { w, events } = sse();
    w.push({ type: 'done', reason: 'length' });
    const last = events().find((e) => e.event === 'message_delta')!;
    expect(last.data.delta.stop_reason).toBe('max_tokens');
    expect(last.data.usage).toEqual({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  });

  it('committed 之后 fail 写 error 事件，并先关掉打开的块', () => {
    const { w, events, names } = sse();
    w.push({ type: 'text', delta: 'partial' });
    w.fail({ message: 'quota gone', category: 'quota' });
    expect(names()).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'error']);
    expect(events().at(-1)!.data).toEqual({ type: 'error', error: { type: 'rate_limit_error', message: 'quota gone' } });
  });
});

describe('AnthropicMessageCollector', () => {
  it('把事件聚合成完整 message', () => {
    const c = new AnthropicMessageCollector('glm-5.2', 'msg_c');
    expect(c.committed).toBe(false);
    expect(c.done).toBe(false);
    c.push({ type: 'thinking', delta: 'th' });
    c.push({ type: 'thinking', delta: 'ink' });
    c.push({ type: 'text', delta: 'He' });
    c.push({ type: 'text', delta: 'llo' });
    c.push(toolEnd('t1', 'Bash', { a: 1 }));
    c.push({ type: 'usage', state: 'complete', counts: usage });
    c.push({ type: 'done', reason: 'toolUse' });
    expect(c.done).toBe(true);
    expect(c.message()).toEqual({
      id: 'msg_c',
      type: 'message',
      role: 'assistant',
      model: 'glm-5.2',
      content: [
        { type: 'thinking', thinking: 'think', signature: '' },
        { type: 'text', text: 'Hello' },
        { type: 'tool_use', id: 't1', name: 'Bash', input: { a: 1 } },
      ],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 },
    });
  });
});

describe('失败映射', () => {
  it('failureFromEvents 取分类、状态码、业务码', () => {
    expect(failureFromEvents({ category: 'quota', status: 429, businessCode: 6004, extra: 1 }, 'm')).toEqual({
      message: 'm',
      category: 'quota',
      status: 429,
      businessCode: 6004,
    });
    expect(failureFromEvents(undefined, 'm')).toEqual({ message: 'm' });
    expect(failureFromEvents({ category: 1, status: '429' }, 'm')).toEqual({ message: 'm' });
  });

  it('额度用尽 → 429 rate_limit_error', () => {
    expect(anthropicError({ message: 'x', category: 'quota' })).toEqual({ status: 429, body: { type: 'error', error: { type: 'rate_limit_error', message: 'x' } } });
  });
  it('上下文超限 → 400，文案以 "prompt is too long" 开头', () => {
    const e = anthropicError({ message: 'context 300k > 200k', category: 'context' });
    expect(e.status).toBe(400);
    expect(e.body.error.type).toBe('invalid_request_error');
    expect(e.body.error.message.startsWith('prompt is too long')).toBe(true);
    expect(e.body.error.message).toContain('context 300k > 200k');
  });
  it('permission → 400', () => {
    expect(anthropicError({ message: 'nope', category: 'permission' })).toMatchObject({ status: 400, body: { error: { type: 'invalid_request_error', message: 'nope' } } });
  });
  it('上游 auth 失败 → 500 api_error（不能回 401）', () => {
    const e = anthropicError({ message: 'token invalid', category: 'auth', status: 401 });
    expect(e.status).toBe(500);
    expect(e.body.error.type).toBe('api_error');
    expect(e.body.error.message).toContain('token invalid');
    expect(e.body.error.message).toContain('重新登录');
  });
  it('其它错误 → 500 api_error', () => {
    expect(anthropicError({ message: 'boom' })).toEqual({ status: 500, body: { type: 'error', error: { type: 'api_error', message: 'boom' } } });
  });
});

describe('Claude Code 新版请求字段', () => {
  it('对话中间的 system 消息并进前一条 user 消息，前面不是 user 时单独成一条 user', () => {
    const n = toNative({
      model: 'claude-opus-5-5',
      max_tokens: 100,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'system', content: [{ type: 'text', text: '# Environment' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        { role: 'system', content: 'later note' },
      ],
    }, MODELS);
    const msgs = n.context.messages;
    expect(msgs).toHaveLength(3);
    expect(msgs[0]).toEqual({ role: 'user', content: 'hi\n\n<system-reminder>\n# Environment\n</system-reminder>' });
    expect(msgs[2]).toEqual({ role: 'user', content: '<system-reminder>\nlater note\n</system-reminder>' });
  });

  it('thinking adaptive 按 output_config.effort 选档，没有 effort 时用 high', () => {
    const base = { model: 'claude-opus-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'x' }], thinking: { type: 'adaptive' } };
    expect(toNative({ ...base, output_config: { effort: 'low' } }, MODELS).options.reasoning).toBe('low');
    expect(toNative({ ...base, output_config: { effort: 'medium' } }, MODELS).options.reasoning).toBe('medium');
    expect(toNative({ ...base, output_config: { effort: 'max' } }, MODELS).options.reasoning).toBe('high');
    expect(toNative(base, MODELS).options.reasoning).toBe('high');
  });
});

describe('system 计费元数据', () => {
  it('去掉 x-anthropic-billing-header 块，其余系统提示保留', () => {
    const n = toNative({
      model: 'claude-opus-5-5',
      max_tokens: 100,
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1; cc_entrypoint=sdk-cli;' },
        { type: 'text', text: 'You are Claude Code.' },
      ],
      messages: [{ role: 'user', content: 'x' }],
    }, MODELS);
    expect(n.context.systemPrompt).toBe('You are Claude Code.');
    expect(toNative({ model: 'm', max_tokens: 1, system: 'x-anthropic-billing-header: a=b;', messages: [{ role: 'user', content: 'x' }] }, MODELS).context.systemPrompt).toBeUndefined();
  });

  it('改写开头的 DeepSeek Harness 身份句（dsh，上游 11128），大小写 / 多空格也改，中间出现的不动', () => {
    const sp = (system: string) => toNative({ model: 'm', max_tokens: 1, system, messages: [{ role: 'user', content: 'x' }] }, MODELS).context.systemPrompt;
    expect(sp('You are an AI agent powered by DeepSeek Harness.\n\nYou are a coding agent powered by the deepseek-v4.1-flash model.')).toBe(
      'You are an AI agent.\n\nYou are a coding agent powered by the deepseek-v4.1-flash model.',
    );
    expect(sp(' You are an AI agent  powered by deepseek harness.')).toBe(' You are an AI agent.');
    expect(sp('Intro. You are an AI agent powered by DeepSeek Harness.')).toBe('Intro. You are an AI agent powered by DeepSeek Harness.');
  });

  it('改写开头的 Claude Code 官方身份句（上游 11128），中间出现的不动', () => {
    const id = "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.";
    const n = toNative({
      model: 'claude-opus-5-5',
      max_tokens: 100,
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1;' },
        { type: 'text', text: id },
        { type: 'text', text: `main prompt. ${id}` },
      ],
      messages: [{ role: 'user', content: 'x' }],
    }, MODELS);
    const sp = n.context.systemPrompt!;
    expect(sp.startsWith('You are Claude Code, an interactive CLI coding agent, running within the Claude Agent SDK.')).toBe(true);
    expect(sp).toContain(`main prompt. ${id}`);
    expect(toNative({ model: 'm', max_tokens: 1, system: id, messages: [{ role: 'user', content: 'x' }] }, MODELS).context.systemPrompt)
      .toBe('You are Claude Code, an interactive CLI coding agent, running within the Claude Agent SDK.');
  });
});
