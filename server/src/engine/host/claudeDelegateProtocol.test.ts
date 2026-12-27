import { describe, expect, it } from 'vitest';
import { claudeModelDisplayName, type ApiModelMap, type CliModel } from '@cosyee/shared';
import {
  cachedMappedDelegateModels,
  claudeNativeCompactWindow,
  ClaudeStreamTranslator,
  isAuthRetry,
  kiroModelCheck,
  mapDefaultModel,
  mappedDelegateModels,
  mapSupportsModel,
  parseCompactBoundary,
  resolveClaudeDelegateParams,
} from './claudeDelegateProtocol.js';

describe('ClaudeStreamTranslator（stream-json -> ACP update）', () => {
  it('翻译 init / stream_event（去重）/ tool_use（含 edit locations）/ tool_result / result', () => {
    const tr = new ClaudeStreamTranslator();

    const s1 = tr.push({ type: 'system', subtype: 'init', session_id: 'sid-1', model: 'claude-sonnet-5-5' });
    expect(s1).toEqual({ updates: [], sessionId: 'sid-1', model: 'claude-sonnet-5-5' });

    const s2 = tr.push({
      type: 'stream_event',
      api_message_id: 'm1',
      event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '先看文件' } },
    });
    expect(s2.updates).toEqual([{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先看文件' } }]);

    const s3 = tr.push({
      type: 'stream_event',
      api_message_id: 'm1',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '正在修改' } },
    });
    expect(s3.updates).toEqual([{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在修改' } }]);

    // 同一个 message.id 的 assistant 帧不再重复发 text / thinking，但发出 tool_use
    const s4 = tr.push({
      type: 'assistant',
      message: {
        id: 'm1',
        content: [
          { type: 'thinking', thinking: '先看文件' },
          { type: 'text', text: '正在修改' },
          { type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } },
        ],
      },
    });
    expect(s4.updates).toEqual([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'tu1',
        name: 'Edit',
        title: 'Edit',
        kind: 'edit',
        status: 'in_progress',
        rawInput: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
        locations: [{ path: 'src/a.ts' }],
      },
    ]);

    // tool_result（数组 content + 成功）
    const s5 = tr.push({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'ok' }], is_error: false }],
      },
    });
    expect(s5.updates).toEqual([
      { sessionUpdate: 'tool_call_update', toolCallId: 'tu1', status: 'completed', rawOutput: 'ok' },
    ]);
    expect(tr.toolCalls).toBe(1);

    // 没有 stream_event 的 assistant 帧照常产出文字
    const s6 = tr.push({
      type: 'assistant',
      message: { id: 'm2', content: [{ type: 'text', text: '改完了' }] },
    });
    expect(s6.updates).toEqual([{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '改完了' } }]);

    const s7 = tr.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      session_id: 'sid-1',
      result: '最终答复',
      usage: { input_tokens: 10, output_tokens: 20 },
    });
    expect(s7.result).toEqual({
      stopReason: 'end_turn',
      response: '最终答复',
      usage: { input_tokens: 10, output_tokens: 20 },
      isError: false,
    });
  });

  it('翻译失败的 tool_result 与错误 result', () => {
    const tr = new ClaudeStreamTranslator();
    const u1 = tr.push({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu2', content: 'boom', is_error: true }] },
    });
    expect(u1.updates).toEqual([
      { sessionUpdate: 'tool_call_update', toolCallId: 'tu2', status: 'failed', rawOutput: 'boom' },
    ]);
    const r = tr.push({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['额度不足'] });
    expect(r.result).toMatchObject({ isError: true, errorMessage: '额度不足' });
  });

  it('未知事件类型、工具 kind/locations 映射、tool_result 多种 content、afterToolText 兜底与多条错误 result', () => {
    const tr = new ClaudeStreamTranslator();

    // 未知事件类型静默忽略
    expect(tr.push({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } })).toEqual({ updates: [] });
    expect(tr.push({ type: 'system', subtype: 'status', status: 'requesting' })).toEqual({ updates: [] });
    expect(tr.push({ type: 'unknown_future_event', payload: 123 })).toEqual({ updates: [] });

    // message_start 可提前提取 model，且 stream_event 无 api_message_id 时按 message_start.id 去重
    const ms = tr.push({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm10', model: 'claude-opus-5' } } });
    expect(ms.model).toBe('claude-opus-5');
    tr.push({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '思考' } } });
    tr.push({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '调用前文字' } } });
    const dup = tr.push({
      type: 'assistant',
      message: {
        id: 'm10',
        content: [
          { type: 'thinking', thinking: '思考' },
          { type: 'text', text: '调用前文字' },
          { type: 'tool_use', id: 'tu-w', name: 'Write', input: { file_path: 'src/b.ts' } },
          { type: 'tool_use', id: 'tu-me', name: 'MultiEdit', input: { file_path: 'src/c.ts', edits: [{ old_string: 'x', new_string: 'y' }] } },
          { type: 'tool_use', id: 'tu-nb', name: 'NotebookEdit', input: { notebook_path: 'n.ipynb' } },
          { type: 'tool_use', id: 'tu-ps', name: 'PowerShell', input: { command: 'ls' } },
          { type: 'tool_use', id: 'tu-gr', name: 'Grep', input: { pattern: 'foo' } },
          { type: 'tool_use', id: '', name: '', input: 'not-object' },
        ],
      },
    });
    expect(dup.updates.map((u) => [u.sessionUpdate, u.name, u.kind, u.locations])).toEqual([
      ['tool_call', 'Write', 'edit', [{ path: 'src/b.ts' }]],
      ['tool_call', 'MultiEdit', 'edit', [{ path: 'src/c.ts' }]],
      ['tool_call', 'NotebookEdit', 'edit', [{ path: 'n.ipynb' }]],
      ['tool_call', 'PowerShell', 'execute', undefined],
      ['tool_call', 'Grep', 'search', undefined],
      ['tool_call', 'tool', 'other', undefined],
    ]);

    // tool_result 多种 content 形态
    const trRes = tr.push({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-w', content: null },
          { type: 'tool_result', tool_use_id: 'tu-nb', content: { ok: true } },
          { type: 'tool_result', tool_use_id: 'tu-ps', content: ['line1', { type: 'text', text: 'line2' }] },
        ],
      },
    });
    expect(trRes.updates.map((u) => u.rawOutput)).toEqual(['', '{"ok":true}', 'line1\nline2']);
    expect(tr.toolCalls).toBe(3);

    // 工具后无新文字时，finalText 回退到 allText
    expect(tr.finalText).toBe('调用前文字');

    // 工具后有新文字时，finalText 取工具后的文字
    tr.push({ type: 'assistant', message: { id: 'm11', content: [{ type: 'text', text: '最终总结' }] } });
    expect(tr.finalText).toBe('最终总结');

    // result 文本为空时回退 finalText
    const okRes = tr.push({ type: 'result', subtype: 'success', is_error: false, result: '' });
    expect(okRes.result?.response).toBe('最终总结');

    // 权限拒绝 / 额度用尽 / 登录失效 / 多条错误 result
    const errRes1 = tr.push({ type: 'result', subtype: 'error_max_turns', is_error: false, errors: ['达到最大轮次', '请拆分任务'] });
    expect(errRes1.result).toMatchObject({ isError: true, errorMessage: '达到最大轮次\n请拆分任务' });

    const errRes2 = tr.push({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Invalid API key · Please run /login' });
    expect(errRes2.result).toMatchObject({ isError: true, errorMessage: 'Invalid API key · Please run /login' });
  });

  it('识别主线程 compact_boundary，忽略带 parent_tool_use_id 的子代理 boundary', () => {
    const tr = new ClaudeStreamTranslator();

    const mainStep = tr.push({
      type: 'system',
      subtype: 'compact_boundary',
      session_id: 'sid-cb',
      compact_metadata: { trigger: 'auto', pre_tokens: 192000, post_tokens: 18400, cumulative_dropped_tokens: 173600 },
    });
    expect(mainStep.sessionId).toBe('sid-cb');
    expect(mainStep.compactBoundary).toEqual({ trigger: 'auto', before: 192000, after: 18400 });
    expect(mainStep.updates).toEqual([
      { sessionUpdate: 'compact_boundary', trigger: 'auto', before: 192000, after: 18400 },
    ]);

    const subStep = tr.push({
      type: 'system',
      subtype: 'compact_boundary',
      parent_tool_use_id: 'toolu_sub_1',
      session_id: 'sid-cb',
      compact_metadata: { trigger: 'auto', pre_tokens: 50000, post_tokens: 5000 },
    });
    expect(subStep).toEqual({ updates: [] });
    expect(parseCompactBoundary({ type: 'system', subtype: 'compact_boundary', parent_tool_use_id: 'tu1' })).toBeNull();
  });
});

describe('Claude 委派参数解析', () => {
  it('模型 / 强度回退：配置优先，其次智能体强度，最后主会话', () => {
    expect(
      resolveClaudeDelegateParams({
        defaults: { model: null, effort: null, parentModel: 'opus', parentEffort: 'high' },
      }),
    ).toEqual({ model: 'opus', effort: 'high' });

    expect(
      resolveClaudeDelegateParams({
        defaults: { model: 'haiku', effort: null, parentModel: 'opus', parentEffort: 'high' },
        effort: 'low',
      }),
    ).toEqual({ model: 'haiku', effort: 'low' });

    expect(
      resolveClaudeDelegateParams({
        defaults: { model: 'sonnet', effort: 'max', parentModel: 'opus', parentEffort: 'low' },
        effort: 'medium',
      }),
    ).toEqual({ model: 'sonnet', effort: 'max' });

    // 续接不覆盖模型与强度
    expect(
      resolveClaudeDelegateParams({
        sessionId: 's1',
        defaults: { model: 'sonnet', effort: 'max', parentModel: 'opus', parentEffort: 'low' },
      }),
    ).toEqual({ model: null, effort: null });
  });

  it('claudeNativeCompactWindow：1M 模型设兜底 90%（933000），200k / 未知模型不覆盖用 CLI 默认', () => {
    expect(claudeNativeCompactWindow('sonnet')).toBe(933_000);
    expect(claudeNativeCompactWindow('claude-opus-5-5')).toBe(933_000);
    expect(claudeNativeCompactWindow('claude-sonnet-4-5')).toBeNull();
    expect(claudeNativeCompactWindow('sonnet', KIRO_MAP)).toBeNull(); // Kiro sonnet -> claude-sonnet-4.5 (200k)
    expect(claudeNativeCompactWindow('unknown-model')).toBeNull();
    expect(claudeNativeCompactWindow(null)).toBeNull();
  });
});

// 与线上那个 Kiro 账号同形状的映射：只有 sonnet / haiku 两个别名 + 若干自定义条目
const KIRO_MAP: ApiModelMap = {
  alias: { sonnet: { id: 'claude-sonnet-4.5' }, haiku: { id: 'claude-haiku-4.5' } },
  extra: [{ id: 'claude-sonnet-4' }, { id: 'deepseek-3.2' }, { id: 'qwen3-coder-next' }, { id: 'claude-sonnet-4.5' }],
};
const KIRO_CLI_LIST: CliModel[] = [
  { value: 'default', displayName: 'Default (recommended)' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-4.5', displayName: 'claude-sonnet-4.5', description: 'Custom Sonnet model' },
  { value: 'haiku', resolvedModel: 'claude-haiku-4.5', displayName: 'claude-haiku-4.5', description: 'Custom Haiku model', efforts: ['low', 'high'] },
];

describe('Claude 委派的模型映射（Kiro / 配了映射的 API 账号）', () => {
  it('claudeModelDisplayName：内置名 / Kiro 点号写法 / 连字符与日期 / 第三方原样', () => {
    expect(claudeModelDisplayName('claude-opus-5-5')).toBe('Opus 5.5');
    expect(claudeModelDisplayName('claude-sonnet-4.5')).toBe('Sonnet 4.5');
    expect(claudeModelDisplayName('claude-haiku-4-5-20251001')).toBe('Haiku 4.5');
    expect(claudeModelDisplayName('claude-sonnet-4')).toBe('Sonnet 4');
    expect(claudeModelDisplayName('deepseek-3.2')).toBe('deepseek-3.2');
  });

  it('mappedDelegateModels：只列配过的别名（显示实际模型名）+ extra（实际 id，去重），强度按 CLI 列表', () => {
    const list = mappedDelegateModels(KIRO_MAP, KIRO_CLI_LIST);
    expect(list.map((m) => m.value)).toEqual(['sonnet', 'haiku', 'claude-sonnet-4', 'deepseek-3.2', 'qwen3-coder-next']);
    expect(list.map((m) => m.displayName)).toEqual(['Sonnet 4.5', 'Haiku 4.5', 'claude-sonnet-4', 'deepseek-3.2', 'qwen3-coder-next']);
    // 与前端同一套 effortsFor：sonnet 在 CLI 列表里但没有强度 = 不支持；haiku 用列表里的档位；
    // claude-sonnet-4 经 canonicalModel 归到 sonnet 那项；认不出的第三方模型 = 全部 5 档
    expect(list[0]!.efforts).toEqual([]);
    expect(list[1]!.efforts).toEqual(['low', 'high']);
    expect(list[2]!.efforts).toEqual([]);
    expect(list[3]!.efforts).toHaveLength(5);
    // 映射里的 label 优先
    expect(mappedDelegateModels({ alias: { opus: { id: 'x-opus', label: '我的 Opus' } } }, null)[0]).toMatchObject({ value: 'opus', displayName: '我的 Opus' });
  });

  it('纯映射与运行缓存一致，无安装依赖，Kiro 指定 fallback 时不再推默认别名', () => {
    expect(cachedMappedDelegateModels(undefined, true)).toBeNull();
    expect(cachedMappedDelegateModels({}, false)).toBeNull();
    const models = mappedDelegateModels(KIRO_MAP, null);
    const mapped = cachedMappedDelegateModels(KIRO_MAP, true);
    expect(mapped).toEqual({ models, current: { model: 'sonnet', effort: null }, at: 0 });
    expect(cachedMappedDelegateModels(KIRO_MAP, false)).toEqual({ models, current: null, at: 0 });
    expect(cachedMappedDelegateModels({ ...KIRO_MAP, fallback: 'other' }, true)).toEqual({ models, current: null, at: 0 });
  });

  it('mapSupportsModel / mapDefaultModel', () => {
    expect(mapSupportsModel(KIRO_MAP, 'sonnet')).toBe(true);
    expect(mapSupportsModel(KIRO_MAP, 'claude-haiku-4.5')).toBe(true);
    expect(mapSupportsModel(KIRO_MAP, 'deepseek-3.2')).toBe(true);
    expect(mapSupportsModel(KIRO_MAP, 'sonnet[1m]')).toBe(true);
    expect(mapSupportsModel(KIRO_MAP, 'opus')).toBe(false);
    expect(mapSupportsModel(KIRO_MAP, 'claude-opus-5-5')).toBe(false);
    expect(mapDefaultModel(KIRO_MAP)).toBe('sonnet');
    expect(mapDefaultModel({ alias: { haiku: { id: 'h' } }, extra: [{ id: 'e' }] })).toBe('haiku');
    expect(mapDefaultModel({ extra: [{ id: 'e' }] })).toBe('e');
  });

  it('kiroModelCheck：路线选了没有的模型报错；跟随主会话的模型没有时换默认；没模型时补默认', () => {
    expect(kiroModelCheck(KIRO_MAP, { model: 'opus', effort: null })).toMatchObject({
      error: 'opus',
      available: ['sonnet', 'haiku', 'claude-sonnet-4', 'deepseek-3.2', 'qwen3-coder-next'],
    });
    const ok = kiroModelCheck(KIRO_MAP, { model: 'deepseek-3.2', effort: null });
    expect(ok.model).toBeNull();
    expect(ok.error).toBeUndefined();
    const parent = kiroModelCheck(KIRO_MAP, { model: null, effort: null, parentModel: 'opus' });
    expect(parent.model).toBe('sonnet');
    expect(parent.error).toBeUndefined();
    expect(kiroModelCheck(KIRO_MAP, { model: null, effort: null, parentModel: 'haiku' }).model).toBeNull();
    expect(kiroModelCheck(KIRO_MAP, undefined).model).toBe('sonnet');
    // 配了兜底（ANTHROPIC_DEFAULT_MODEL）时不补默认；没映射时不介入
    expect(kiroModelCheck({ ...KIRO_MAP, fallback: 'claude-haiku-4.5' }, undefined).model).toBeNull();
    expect(kiroModelCheck(undefined, { model: 'opus', effort: null })).toEqual({ model: null, available: [] });
  });

  it('isAuthRetry：只认 401/403 的第 2 次及以后重试', () => {
    const r = (attempt: number, error_status: number) => ({ type: 'system', subtype: 'api_retry', attempt, error_status });
    expect(isAuthRetry(r(1, 401))).toBe(false);
    expect(isAuthRetry(r(2, 401))).toBe(true);
    expect(isAuthRetry(r(3, 403))).toBe(true);
    expect(isAuthRetry(r(5, 429))).toBe(false);
    expect(isAuthRetry(r(5, 529))).toBe(false);
    expect(isAuthRetry({ type: 'system', subtype: 'init' })).toBe(false);
  });
});
