import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { delegateQuota } from './delegate/quota.js';
import { setClaudeRateLimitListener } from './ledger/collect/claudeSnapshots.js';
import { setLedgerSink } from './ledger/sink.js';
import { BackendError } from './delegate/backend.js';
import { resetProxyRuntimeForTest, setProxyRuntime } from './proxy/runtime.js';
import { NATIVE_SUBAGENT_TOOLS } from './delegate/mcp.js';
import { claudeModelDisplayName, type ApiModelMap, type CachePoint, type CliModel } from '@cosyee/shared';
import type { ApiConfig } from './accounts/api-config.js';
import { buildClaudeCompactArgs, buildClaudeDelegateArgs, ClaudeBackend } from './delegate/claudeBackend.js';
import {
  cachedMappedDelegateModels,
  CLAUDE_DELEGATE_DISALLOWED_TOOLS,
  claudeNativeCompactWindow,
  ClaudeStreamTranslator,
  isAuthRetry,
  kiroModelCheck,
  mapDefaultModel,
  mappedDelegateModels,
  mapSupportsModel,
  parseCompactBoundary,
  resolveClaudeDelegateParams,
} from './delegate/parse/claude.js';
import type { Json } from './transcript.js';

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

  it('buildClaudeDelegateArgs：新会话 / 续接 / 只读权限 / 禁止 Agent 与噪声工具 / --disable-slash-commands', () => {
    const a = buildClaudeDelegateArgs(
      {
        systemPrompt: 'sys prompt',
        defaults: { model: null, effort: null, parentModel: 'sonnet', parentEffort: 'medium' },
      },
      'claude',
    );
    expect(a).toContain('-p');
    expect(a).toContain('--disable-slash-commands');
    expect(a).toContain('--disallowedTools');
    expect(a).not.toContain('--tools');
    const disallowed = a[a.indexOf('--disallowedTools') + 1]!.split(',');
    expect(disallowed).toEqual([...NATIVE_SUBAGENT_TOOLS, ...CLAUDE_DELEGATE_DISALLOWED_TOOLS]);
    for (const t of [
      'Workflow', 'ScheduleWakeup', 'ReportFindings', 'Skill',
      'CronCreate', 'CronDelete', 'CronList', 'DesignSync',
      'EnterWorktree', 'ExitWorktree', 'McpTaskCheck', 'PushNotification', 'RemoteTrigger',
    ]) {
      expect(disallowed).toContain(t);
    }
    expect(disallowed).not.toContain('Bash');
    expect(disallowed).not.toContain('PowerShell');
    expect(disallowed).not.toContain('ToolSearch');
    expect(disallowed).not.toContain('TaskStop');
    expect(disallowed).not.toContain('Monitor');
    expect(a[a.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
    expect(a[a.indexOf('--model') + 1]).toBe('sonnet');
    expect(a[a.indexOf('--effort') + 1]).toBe('medium');
    // 追加提示词直接传调用方的系统提示（不再前置 role）
    const sysArg = a[a.indexOf('--append-system-prompt') + 1]!;
    expect(sysArg).toBe('sys prompt');

    // 只读不切权限模式：照样 bypassPermissions，只靠提示词约束
    const ro = buildClaudeDelegateArgs({ readOnly: true } as never, 'claude');
    expect(ro[ro.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
    expect(ro).toContain('--allow-dangerously-skip-permissions');

    const resume = buildClaudeDelegateArgs({ sessionId: 'sid-9', systemPrompt: 'updated sys' }, 'claude');
    expect(resume).toContain('--disable-slash-commands');
    expect(resume[resume.indexOf('--resume') + 1]).toBe('sid-9');
    expect(resume[resume.indexOf('--append-system-prompt') + 1]).toBe('updated sys');
    expect(resume).not.toContain('--model');

    const resumeNoPrompt = buildClaudeDelegateArgs({ sessionId: 'sid-9' }, 'claude');
    expect(resumeNoPrompt).not.toContain('--append-system-prompt');

    // compact 参数复用主构造逻辑：含 --resume，去掉 --disable-slash-commands
    const compactArgs = buildClaudeCompactArgs('sid-9', 'claude', '/tmp/s.json');
    expect(compactArgs).toContain('-p');
    expect(compactArgs).toContain('--disallowedTools');
    expect(compactArgs).not.toContain('--disable-slash-commands');
    expect(compactArgs[compactArgs.indexOf('--resume') + 1]).toBe('sid-9');
    expect(compactArgs[compactArgs.indexOf('--settings') + 1]).toBe('/tmp/s.json');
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
    const backend = new ClaudeBackend({
      claudePath: null,
      apiConfigFor: () => ({ baseUrl: '', apiKey: '', authType: 'apiKey', models: KIRO_MAP }),
    });
    expect(backend.cachedModels('api')).toEqual(cachedMappedDelegateModels(KIRO_MAP, false));
    expect(backend.available()).toBe(false);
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

describe('ClaudeBackend.run / models / available', () => {
  let tmp: string;
  let fakeBin: string;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-claude-backend-'));
    const js = path.join(tmp, 'fake-claude.cjs');
    fs.writeFileSync(
      js,
      String.raw`
let prompt = '';
process.stdin.on('data', (d) => { prompt += d.toString('utf8'); });
process.stdin.on('end', () => {
  if (prompt === 'HANG') {
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-hang', model: 'claude-sonnet-5-5' }) + '\n');
    setInterval(() => {}, 1000);
    return;
  }
  if (prompt === 'AUTH_RETRY' || prompt === 'AUTH_RETRY_THEN_OK') {
    // 模拟 CLI 对 401 的退避重试：每 50ms 一条 api_retry，10 次后才以错误结束
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-auth', model: 'claude-sonnet-4.5' }) + '\n');
    let n = 0;
    const t = setInterval(() => {
      n++;
      if (prompt === 'AUTH_RETRY_THEN_OK' && n === 3) {
        clearInterval(t);
        process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', session_id: 'sid-auth', result: 'refreshed-ok' }) + '\n');
        return;
      }
      if (n > 10) {
        clearInterval(t);
        process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, session_id: 'sid-auth', result: 'API Error: 401 No available credentials' }) + '\n');
        return;
      }
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'api_retry', attempt: n, max_retries: 10, retry_delay_ms: 50, error_status: 401, error: 'authentication_failed' }) + '\n');
    }, 50);
    return;
  }
  if (prompt === 'FAIL') {
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-fail', model: 'claude-sonnet-5-5' }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'sid-fail', result: '模拟失败' }) + '\n');
    return;
  }
  if (prompt === 'CHUNKED_NOISE') {
    // 非 JSON 日志行 + 分块半行（含多字节中文在字节边界切断）+ \r\n + 超长行 + 最后一行无换行
    process.stdout.write('WARNING: non-json noise line\r\n');
    process.stdout.write('[1,2,3]\n');
    const initBuf = Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-chunk', model: 'claude-sonnet-5-5' }) + '\r\n', 'utf8');
    process.stdout.write(initBuf.subarray(0, 15));
    setTimeout(() => {
      process.stdout.write(initBuf.subarray(15));
      const big = '中'.repeat(40_000);
      const textBuf = Buffer.from(JSON.stringify({ type: 'stream_event', api_message_id: 'mc', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '你好世界' + big } } }) + '\n', 'utf8');
      // 故意在 UTF-8 多字节字符中间切开
      const mid = textBuf.indexOf(Buffer.from('你好世界', 'utf8')) + 2;
      process.stdout.write(textBuf.subarray(0, mid));
      setTimeout(() => {
        process.stdout.write(textBuf.subarray(mid));
        // 最后一行不带换行符，靠 flush() 消费
        process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', session_id: 'sid-chunk', result: '' }));
      }, 15);
    }, 15);
    return;
  }
  if (prompt === 'EXIT_ZERO_EMPTY') {
    process.exit(0);
  }
  if (prompt === 'EXIT_ZERO_NO_RESULT') {
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-nores', model: 'claude-sonnet-5-5' }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: '仅 assistant 文本' }] } }) + '\n');
    process.exit(0);
  }
  if (prompt === 'EXIT_NONZERO') {
    process.stderr.write('fatal: auth expired');
    process.exit(42);
  }
  if (prompt === 'AUTO_COMPACT_IN_RUN') {
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-ac', model: 'claude-sonnet-5-5' }) + '\n');
    process.stdout.write(JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      session_id: 'sid-ac',
      compact_metadata: { trigger: 'auto', pre_tokens: 900100, post_tokens: 42000 },
    }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', session_id: 'sid-ac', result: 'after-auto-compact' }) + '\n');
    return;
  }
  if (prompt.startsWith('/compact')) {
    const si = process.argv.indexOf('--settings');
    const settingsFile = si >= 0 ? process.argv[si + 1] : null;
    const meta = {
      prompt,
      args: process.argv.slice(2),
      configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
      hasSettings: !!settingsFile,
    };
    if (process.env.TEST_COMPACT_META_FILE) {
      require('fs').writeFileSync(process.env.TEST_COMPACT_META_FILE, JSON.stringify(meta), 'utf8');
    }
    if (prompt.includes('CASE_HANG')) {
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'status', status: 'compacting' }) + '\n');
      setInterval(() => {}, 1000);
      return;
    }
    if (prompt.includes('CASE_SUBAGENT_ONLY')) {
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-cmp', model: 'claude-sonnet-5-5' }) + '\n');
      process.stdout.write(JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        parent_tool_use_id: 'toolu_sub_99',
        session_id: 'sid-cmp',
        compact_metadata: { trigger: 'manual', pre_tokens: 9000, post_tokens: 1000 },
      }) + '\n');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, local_command: 'compact', result: '' }) + '\n');
      return;
    }
    if (prompt.includes('CASE_NO_BOUNDARY')) {
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-cmp', model: 'claude-sonnet-5-5' }) + '\n');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, local_command: 'compact', result: "/compact isn't available in this environment." }) + '\n');
      return;
    }
    if (prompt.includes('CASE_NONZERO')) {
      process.stdout.write(JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        session_id: 'sid-cmp',
        compact_metadata: { trigger: 'manual', pre_tokens: 18723, post_tokens: 1642 },
      }) + '\n');
      process.stderr.write('compact crashed');
      process.exit(7);
    }
    // 正常压缩：含 --resume 回放的旧 assistant 文本 + compact_boundary + result 用量
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'status', status: 'compacting' }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'assistant', message: { id: 'old-m1', content: [{ type: 'text', text: 'replayed history' }] } }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'status', compact_result: 'success' }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-cmp', model: 'claude-sonnet-5-5' }) + '\n');
    process.stdout.write(JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      session_id: 'sid-cmp',
      compact_metadata: { trigger: 'manual', pre_tokens: 18723, post_tokens: 1642, cumulative_dropped_tokens: 17081, duration_ms: 1200 },
    }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'summary...' } }) + '\n');
    const resultMsg = prompt.includes('CASE_USAGE_FALLBACK')
      ? {
          type: 'result',
          subtype: 'success',
          is_error: false,
          local_command: 'compact',
          uuid: 'u-fb',
          result: JSON.stringify(meta),
          usage: { input_tokens: 12000, cache_creation_input_tokens: 300, cache_read_input_tokens: 4000, output_tokens: 900 },
        }
      : {
          type: 'result',
          subtype: 'success',
          is_error: false,
          local_command: 'compact',
          uuid: 'u-mu',
          result: JSON.stringify(meta),
          modelUsage: {
            'claude-sonnet-5-5': {
              inputTokens: 18000,
              cacheCreationInputTokens: 500,
              cacheReadInputTokens: 200,
              outputTokens: 1600,
              contextWindow: 1000000,
            },
          },
        };
    process.stdout.write(JSON.stringify(resultMsg) + '\n');
    return;
  }
  if (prompt.startsWith('ENV_AND_ECHO:')) {
    // settings 文件在进程退出后会被删掉，要在运行期间读出内容
    const si = process.argv.indexOf('--settings');
    const settingsFile = si >= 0 ? process.argv[si + 1] : null;
    const settings = settingsFile ? JSON.parse(require('fs').readFileSync(settingsFile, 'utf8')) : null;
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-env', model: 'claude-sonnet-5-5' }) + '\n');
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      stop_reason: 'end_turn',
      session_id: 'sid-env',
      result: JSON.stringify({
        prompt,
        args: process.argv.slice(2),
        settingsFile,
        settings,
        configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
        claudeCodeLeak: process.env.CLAUDECODE ?? process.env.CLAUDE_CODE_ENTRYPOINT ?? null,
        browserCaller: process.env.COSYEE_BROWSER_CALLER ?? null,
        taskId: process.env.COSYEE_TASK_ID ?? null,
        sessionId: process.env.COSYEE_SESSION_ID ?? null,
      }),
    }) + '\n');
    return;
  }
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-ok', model: 'claude-haiku-5-5' }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'stream_event', api_message_id: 'm1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'echo:' + prompt } } }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } }] } }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file content', is_error: false }] } }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', session_id: 'sid-ok', result: 'done:' + prompt, usage: { input_tokens: 3, output_tokens: 7 } }) + '\n');
});
`,
    );
    if (process.platform === 'win32') {
      fakeBin = path.join(tmp, 'fake-claude.cmd');
      fs.writeFileSync(fakeBin, `@"${process.execPath}" "%~dp0fake-claude.cjs" %*\r\n`);
    } else {
      fakeBin = path.join(tmp, 'fake-claude.sh');
      fs.writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
    }
  });

  afterAll(async () => {
    // Windows 上 taskkill 异步结束进程，给一点时间释放 tmp 目录句柄
    for (let i = 0; i < 10; i++) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  });

  it('available 与 models', async () => {
    expect(new ClaudeBackend({ claudePath: null }).available()).toBe(false);
    const b = new ClaudeBackend({ claudePath: fakeBin });
    expect(b.available()).toBe(true);
    const list = await b.models();
    expect(list.models.map((m) => m.value)).toEqual(['opus', 'sonnet', 'fable', 'haiku']);
  });

  it('models：配了映射的账号只列映射里的模型，Kiro 报告默认模型；没映射 / 读不到配置仍是四个别名', async () => {
    const kiroCfg: ApiConfig = {
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'k',
      authType: 'apiKey',
      models: KIRO_MAP,
      kiro: { method: 'kiroCli', credentialId: 1, keyId: 1 },
    };
    const calls: [string, boolean][] = [];
    const b = new ClaudeBackend({
      claudePath: fakeBin,
      subagentAccountId: () => 'kiro1',
      apiConfigFor: (id) =>
        id === 'kiro1' ? kiroCfg : id === 'api1' ? { baseUrl: '', apiKey: 'k', authType: 'apiKey', models: { alias: { opus: { id: 'glm-5' } } } } : null,
      cliModelList: async (id, refresh) => {
        calls.push([id, refresh]);
        return id === 'kiro1' ? KIRO_CLI_LIST : null;
      },
    });
    expect(b.cachedModels('kiro1')).toEqual(cachedMappedDelegateModels(KIRO_MAP, true));
    expect(b.cachedModels('default')).toBeNull();
    expect(calls).toEqual([]);
    const k = await b.models({ cwd: tmp, refresh: true });
    expect(calls).toEqual([['kiro1', true]]);
    expect(k.models.map((m) => [m.value, m.displayName])).toEqual([
      ['sonnet', 'Sonnet 4.5'],
      ['haiku', 'Haiku 4.5'],
      ['claude-sonnet-4', 'claude-sonnet-4'],
      ['deepseek-3.2', 'deepseek-3.2'],
      ['qwen3-coder-next', 'qwen3-coder-next'],
    ]);
    expect(k.current).toEqual({ model: 'sonnet', effort: null });
    const a = await b.models({ cwd: tmp, accountId: 'api1' });
    expect(a.models.map((m) => [m.value, m.displayName, m.efforts.length])).toEqual([['opus', 'glm-5', 5]]);
    expect(a.current).toBeNull();
    const d = await b.models({ cwd: tmp, accountId: 'default' });
    expect(d.models.map((m) => m.value)).toEqual(['opus', 'sonnet', 'fable', 'haiku']);
    // cliModelList / apiConfigFor 抛错时不影响列模型
    const bad = new ClaudeBackend({
      claudePath: fakeBin,
      apiConfigFor: () => { throw new Error('x'); },
      cliModelList: async () => { throw new Error('y'); },
    });
    expect((await bad.models({ cwd: tmp, accountId: 'kiro1' })).models.map((m) => m.value)).toEqual(['opus', 'sonnet', 'fable', 'haiku']);
  });

  describe('Kiro / API 账号', () => {
    let kiroDir: string;
    let apiDir: string;
    const kiro: ApiConfig = {
      baseUrl: 'http://127.0.0.1:1', apiKey: 'test-key', authType: 'apiKey',
      kiro: { method: 'kiroCli', credentialId: 1, keyId: 1 },
    };
    const apiConfigFor = (id: string) => id === 'kiro1' ? { ...kiro, models: KIRO_MAP } : null;
    beforeAll(() => {
      kiroDir = fs.mkdtempSync(path.join(tmp, 'kiro-'));
      apiDir = fs.mkdtempSync(path.join(tmp, 'api-'));
      const base = { baseUrl: 'http://127.0.0.1:1', apiKey: 'test-key', authType: 'apiKey' };
      fs.writeFileSync(path.join(kiroDir, 'cosyee-api.json'), JSON.stringify(kiro));
      fs.writeFileSync(path.join(apiDir, 'cosyee-api.json'), JSON.stringify(base));
    });
    const modelArg = (response: string) => {
      const args = (JSON.parse(response) as { args: string[] }).args;
      const i = args.indexOf('--model');
      return i >= 0 ? args[i + 1] : null;
    };

    it('路线选了账号没有的模型：不启进程立即失败，replyIsError，带可用模型列表', async () => {
      let spawned = 0;
      const finished: string[] = [];
      const b = new ClaudeBackend({
        claudePath: fakeBin,
        apiConfigFor,
        prepareAccount: (id) => ({ id, dir: null, mainDir: kiroDir }),
        finishAccount: (id) => { finished.push(id); },
        accountLabel: () => 'me@example',
        spawn: (() => { spawned++; throw new Error('不该启进程'); }) as never,
      });
      const t0 = Date.now();
      const err = await b
        .run({ cwd: tmp, prompt: 'hi', routeAccountId: 'kiro1', defaults: { model: 'opus', effort: null }, signal: new AbortController().signal })
        .catch((e: unknown) => e);
      expect(Date.now() - t0).toBeLessThan(1000);
      expect(err).toBeInstanceOf(BackendError);
      const be = err as BackendError;
      expect(be.message).toBe('Kiro 账号 me@example 没有 opus 模型（可用：sonnet、haiku、claude-sonnet-4、deepseek-3.2、qwen3-coder-next）');
      expect(be.replyIsError).toBe(true);
      expect(be.accountId).toBe('kiro1');
      expect(be.sessionId).toBeUndefined();
      expect(spawned).toBe(0);
      expect(finished).toEqual(['kiro1']);
      expect(b.runningCount()).toBe(0);
    });

    it('没指定模型 / 跟随主会话的模型账号没有：传账号默认模型；支持的模型原样传；续接不改', async () => {
      const b = new ClaudeBackend({ claudePath: fakeBin, apiConfigFor, prepareAccount: (id) => ({ id, dir: null, mainDir: kiroDir }) });
      const run = async (extra: Record<string, unknown>) =>
        modelArg((await b.run({ cwd: tmp, prompt: 'ENV_AND_ECHO:x', routeAccountId: 'kiro1', signal: new AbortController().signal, ...extra })).response);
      expect(await run({})).toBe('sonnet');
      expect(await run({ defaults: { model: null, effort: null, parentModel: 'claude-opus-5-5' } })).toBe('sonnet');
      expect(await run({ defaults: { model: null, effort: null, parentModel: 'haiku' } })).toBe('haiku');
      expect(await run({ defaults: { model: 'deepseek-3.2', effort: null } })).toBe('deepseek-3.2');
      expect(await run({ sessionId: 's1', accountId: 'kiro1', defaults: { model: 'opus', effort: null } })).toBeNull();
    });

    it('委派任务的 id 注入 COSYEE_BROWSER_CALLER（内置浏览器每个委派一个独立会话）；没有 taskId 不注入', async () => {
      const b = new ClaudeBackend({ claudePath: fakeBin });
      const caller = async (extra: Record<string, unknown>) =>
        (JSON.parse((await b.run({ cwd: tmp, prompt: 'ENV_AND_ECHO:x', signal: new AbortController().signal, ...extra })).response) as { browserCaller: string | null }).browserCaller;
      expect(await caller({ taskId: 'dlg_0123456789abcdef01234567' })).toMatch(/^[A-Za-z0-9_-]{1,24}$/);
      expect(await caller({ taskId: 'dlg_abc' })).toBe('dlg_abc');
      expect(await caller({})).toBeNull();
    });

    it('委派任务注入 COSYEE_TASK_ID（= taskId）与 COSYEE_SESSION_ID（= 父会话 id），上报时据此定位', async () => {
      const b = new ClaudeBackend({ claudePath: fakeBin });
      const ids = async (extra: Record<string, unknown>) =>
        JSON.parse((await b.run({ cwd: tmp, prompt: 'ENV_AND_ECHO:x', signal: new AbortController().signal, ...extra })).response) as { taskId: string | null; sessionId: string | null };
      expect(await ids({ taskId: 'dlg_abc', parentSessionId: 'sess-1' })).toMatchObject({ taskId: 'dlg_abc', sessionId: 'sess-1' });
      expect(await ids({})).toMatchObject({ taskId: null, sessionId: null });
    });

    it('Claude 直连委派用空值覆盖共享设置中的代理变量', async () => {
      const b = new ClaudeBackend({ claudePath: fakeBin });
      try {
        setProxyRuntime({ mode: 'kernel', gatewayPort: 3128, directBackends: ['claude'] });
        const res = await b.run({ cwd: tmp, prompt: 'ENV_AND_ECHO:x', signal: new AbortController().signal });
        expect(JSON.parse(res.response).settings.env).toMatchObject({
          HTTPS_PROXY: '', http_proxy: '', ALL_PROXY: '', no_proxy: '', NODE_USE_ENV_PROXY: '',
        });
      } finally {
        resetProxyRuntimeForTest();
      }
    });

    it('每次都带 --settings 设原生兜底自动压缩（1M 模型设 90% 窗口，200k/未知模型用 CLI 默认；API 账号合并接入环境变量），退出后删掉文件', async () => {
      const run = async (mainDir: string | null, defaults?: { model: string | null; effort: null }) => {
        const b = new ClaudeBackend({
          claudePath: fakeBin,
          ...(mainDir ? { prepareAccount: (id: string) => ({ id, dir: null, mainDir }) } : {}),
        });
        const res = await b.run({
          cwd: tmp,
          prompt: 'ENV_AND_ECHO:x',
          ...(mainDir ? { routeAccountId: 'a1' } : {}),
          ...(defaults ? { defaults } : {}),
          signal: new AbortController().signal,
        });
        return JSON.parse(res.response) as { settingsFile: string; settings: { env?: Record<string, string>; autoCompactEnabled: boolean } };
      };

      // 未知模型：不覆盖 CLAUDE_CODE_AUTO_COMPACT_WINDOW，沿用 CLI 默认
      const subDefault = await run(null);
      expect(subDefault.settings).toEqual({ env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, autoCompactEnabled: true, autoMemoryEnabled: false, outputStyle: 'default' });
      expect(fs.existsSync(subDefault.settingsFile)).toBe(false);

      // 1M 模型：触发点 = 900k，CLAUDE_CODE_AUTO_COMPACT_WINDOW = 933000
      const sub1m = await run(null, { model: 'sonnet', effort: null });
      expect(sub1m.settings).toEqual({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '933000', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, autoCompactEnabled: true, autoMemoryEnabled: false, outputStyle: 'default' });
      expect(fs.existsSync(sub1m.settingsFile)).toBe(false);

      // 200k 模型：190k + 33k >= 200k，不覆盖沿用 CLI 默认
      const sub200k = await run(null, { model: 'claude-sonnet-4-5', effort: null });
      expect(sub200k.settings).toEqual({ env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, autoCompactEnabled: true, autoMemoryEnabled: false, outputStyle: 'default' });

      // API 账号：合并接入环境变量，1M 模型同时带兜底窗口
      const api = await run(apiDir, { model: 'sonnet', effort: null });
      expect(api.settings.autoCompactEnabled).toBe(true);
      expect(api.settings.env).toMatchObject({
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '933000',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
        ANTHROPIC_API_KEY: 'test-key',
      });
      expect(fs.existsSync(api.settingsFile)).toBe(false);
    });

    it.each(['run', 'compact'] as const)('%s 在启动前捕获代次，迟到事件只写历史', async method => {
      const listener = vi.fn(), snapshot = vi.fn();
      const quota = vi.spyOn(delegateQuota, 'noteClaudeRateLimitEvent').mockReturnValue(null);
      setClaudeRateLimitListener(listener);
      setLedgerSink({ record: vi.fn(), snapshot });
      try {
        for (const mode of ['当前', '重登', '停用', '启动时未知', '启动读取异常', '无注入']) {
          let generation: number | undefined = mode === '启动时未知' ? undefined : 1;
          let started = false;
          const read = vi.fn(() => {
            if (!started && mode === '启动读取异常') throw new Error('unavailable');
            return generation;
          });
          const backend = new ClaudeBackend({
            claudePath: fakeBin,
            prepareAccount: id => ({ id, dir: null, mainDir: null }),
            apiConfigFor: () => null,
            claudeGeneration: mode === '无注入' ? undefined : read,
            spawn: () => {
              started = true;
              if (mode === '重登' || mode.startsWith('启动')) generation = 2;
              if (mode === '停用') generation = undefined;
              const child = Object.assign(new EventEmitter(), {
                stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
              });
              queueMicrotask(() => {
                const emit = (value: unknown) => child.stdout.write(JSON.stringify(value) + '\n');
                emit({ type: 'system', subtype: 'init', session_id: 'test' });
                emit({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.25 } });
                if (method === 'compact') emit({ type: 'system', subtype: 'compact_boundary' });
                emit({ type: 'result', subtype: 'success', result: 'done' });
                child.emit('close', 0, null);
              });
              return child as never;
            },
          });
          const args = { cwd: tmp, sessionId: 'test', accountId: 'chosen', signal: new AbortController().signal };
          if (method === 'run') expect((await backend.run({ ...args, prompt: 'test' })).response).toBe('done');
          else expect((await backend.compact(args)).ok).toBe(true);
          if (mode !== '无注入') expect(read).toHaveBeenCalledWith('chosen');
          const live = mode === '当前' || mode === '无注入';
          expect(listener, mode).toHaveBeenCalledTimes(live ? 1 : 0);
          expect(quota, mode).toHaveBeenCalledTimes(live ? 1 : 0);
          expect(snapshot, mode).toHaveBeenCalledTimes(1);
          expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({ account: 'chosen', percent: 25 }));
          listener.mockClear();
          quota.mockClear();
          snapshot.mockClear();
        }
      } finally {
        quota.mockRestore();
        setClaudeRateLimitListener(null);
        setLedgerSink(null);
      }
    });

    it('普通 API 账号不做模型预检（没配的别名是直通）', async () => {
      const b = new ClaudeBackend({ claudePath: fakeBin, prepareAccount: (id) => ({ id, dir: null, mainDir: apiDir }) });
      const res = await b.run({ cwd: tmp, prompt: 'ENV_AND_ECHO:x', routeAccountId: 'api1', defaults: { model: 'opus', effort: null }, signal: new AbortController().signal });
      expect(modelArg(res.response)).toBe('opus');
    });

    it('Kiro / API 账号收到第 2 次 401 重试就杀进程失败（不等 CLI 重试 10 次）', async () => {
      const cases = [
        ['kiro1', kiroDir, 'Kiro 账号 kiro1@example 的请求被 kiro.rs 拒绝（401）'],
        ['api1', apiDir, 'API 账号 api1@example 认证失败（401）'],
      ] as const;
      for (const [id, dir, prefix] of cases) {
        const finished: string[] = [];
        const b = new ClaudeBackend({
          claudePath: fakeBin,
          prepareAccount: (aid) => ({ id: aid, dir: null, mainDir: dir }),
          finishAccount: (aid) => { finished.push(aid); },
          accountLabel: (aid) => `${aid}@example`,
        });
        const updates: Json[] = [];
        const err = await b
          .run({ cwd: tmp, prompt: 'AUTH_RETRY', routeAccountId: id, defaults: { model: 'sonnet', effort: null }, signal: new AbortController().signal, onUpdate: (u) => updates.push(u) })
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(BackendError);
        const be = err as BackendError;
        expect(be.message.startsWith(prefix)).toBe(true);
        expect(be.message).toContain('claude-sonnet-4.5');
        // 不是 CLI 跑满 10 次后的那条 result 报错
        expect(be.message).not.toContain('No available credentials');
        expect(be.replyIsError).toBe(true);
        expect(be.sessionId).toBe('sid-auth');
        expect(be.accountId).toBe(id);
        expect(finished).toEqual([id]);
        expect(b.runningCount()).toBe(0);
      }
    });

    it('订阅账号的 401 重试不拦（CLI 会刷新 OAuth 令牌后成功）', async () => {
      const b = new ClaudeBackend({ claudePath: fakeBin });
      const res = await b.run({ cwd: tmp, prompt: 'AUTH_RETRY_THEN_OK', account: { id: 'default', dir: null }, signal: new AbortController().signal });
      expect(res.response).toBe('refreshed-ok');
    });
  });

  it('正常执行：通过 stdin 传 prompt，上报 session / model / updates 与最终结果', async () => {
    const b = new ClaudeBackend({ claudePath: fakeBin });
    const updates: Json[] = [];
    let gotSession: [string, string | undefined] | null = null;
    let gotModel: { model: string; effort?: string | null } | null = null;
    const res = await b.run({
      cwd: tmp,
      prompt: 'hello',
      account: { id: 'default', dir: null },
      defaults: { model: 'haiku', effort: 'low' },
      signal: new AbortController().signal,
      onSession: (sid, acc) => { gotSession = [sid, acc]; },
      onModel: (m) => { gotModel = m; },
      onUpdate: (u) => updates.push(u),
    });
    expect(gotSession).toEqual(['sid-ok', 'default']);
    expect(gotModel).toEqual({ model: 'claude-haiku-5-5', effort: 'low' });
    expect(updates.map((u) => u.sessionUpdate)).toEqual(['agent_message_chunk', 'tool_call', 'tool_call_update']);
    expect(res).toEqual({
      stopReason: 'end_turn',
      response: 'done:hello',
      sessionId: 'sid-ok',
      accountId: 'default',
      toolCalls: 1,
      usage: { input_tokens: 3, output_tokens: 7 },
    });
  });

  it('错误 result 抛 BackendError 并保留 sessionId / accountId', async () => {
    const b = new ClaudeBackend({ claudePath: fakeBin });
    await expect(
      b.run({
        cwd: tmp,
        prompt: 'FAIL',
        account: { id: 'default', dir: null },
        signal: new AbortController().signal,
      }),
    ).rejects.toSatisfy((e: unknown) => e instanceof BackendError && e.message === '模拟失败' && e.sessionId === 'sid-fail' && e.accountId === 'default');
  });

  it('signal 中止时杀掉进程并抛 已取消', async () => {
    const b = new ClaudeBackend({ claudePath: fakeBin });
    const ac = new AbortController();
    const p = b.run({
      cwd: tmp,
      prompt: 'HANG',
      account: { id: 'default', dir: null },
      signal: ac.signal,
      onSession: () => ac.abort(),
    });
    await expect(p).rejects.toThrow('已取消');
  });

  it('分块/半行/多字节切断/非 JSON 噪声/超长行/末尾无换行 都能正确解析', async () => {
    const b = new ClaudeBackend({ claudePath: fakeBin });
    const res = await b.run({
      cwd: tmp,
      prompt: 'CHUNKED_NOISE',
      account: { id: 'default', dir: null },
      signal: new AbortController().signal,
    });
    expect(res.sessionId).toBe('sid-chunk');
    expect(res.response.startsWith('你好世界')).toBe(true);
    expect(res.response.length).toBe(4 + 40_000);
  });

  it('进程生命周期：找不到可执行文件 / 预取消 / 退出码 0 空输出 / 退出码 0 无 result / 非零退出码带 stderr', async () => {
    const missing = new ClaudeBackend({ claudePath: null });
    await expect(
      missing.run({ cwd: tmp, prompt: 'hi', signal: new AbortController().signal }),
    ).rejects.toThrow('未安装 Claude CLI');

    const enoent = new ClaudeBackend({ claudePath: path.join(tmp, 'definitely-not-exists-claude.exe') });
    await expect(
      enoent.run({ cwd: tmp, prompt: 'hi', signal: new AbortController().signal }),
    ).rejects.toSatisfy((e: unknown) => e instanceof BackendError && e.message.includes('无法启动 Claude 委派进程'));

    const ac = new AbortController();
    ac.abort();
    const b = new ClaudeBackend({ claudePath: fakeBin });
    await expect(b.run({ cwd: tmp, prompt: 'hi', signal: ac.signal })).rejects.toThrow('已取消');

    await expect(
      b.run({ cwd: tmp, prompt: 'EXIT_ZERO_EMPTY', signal: new AbortController().signal }),
    ).rejects.toSatisfy((e: unknown) => e instanceof BackendError && e.message.includes('退出码 0'));

    const noRes = await b.run({ cwd: tmp, prompt: 'EXIT_ZERO_NO_RESULT', signal: new AbortController().signal });
    expect(noRes).toMatchObject({ sessionId: 'sid-nores', response: '仅 assistant 文本', stopReason: 'end_turn' });

    await expect(
      b.run({ cwd: tmp, prompt: 'EXIT_NONZERO', signal: new AbortController().signal }),
    ).rejects.toSatisfy((e: unknown) => e instanceof BackendError && e.message.includes('退出码 42') && e.message.includes('fatal: auth expired'));
  });

  it('多任务并行执行、特殊字符 prompt（stdin）、独立 CLAUDE_CONFIG_DIR（含空格中文）与 signal 监听器清理', async () => {
    const subDir = path.join(tmp, '独立 空间 中文');
    fs.mkdirSync(subDir, { recursive: true });
    const finished: string[] = [];
    const b = new ClaudeBackend({
      claudePath: fakeBin,
      subagentAccountId: () => 'sub1',
      prepareAccount: (id) => ({ id, dir: subDir, mainDir: null }),
      finishAccount: (id) => finished.push(id),
    });

    const specialPrompts = [
      'ENV_AND_ECHO:line1\nline2 "quoted" \'single\' %PATH% ^caret & pipe | > < 中文',
      'ENV_AND_ECHO:task-2-parallel',
      'ENV_AND_ECHO:task-3-parallel',
    ];

    const listenerCounts: { add: number; remove: number }[] = [];
    const results = await Promise.all(
      specialPrompts.map((p) => {
        const ac = new AbortController();
        const count = { add: 0, remove: 0 };
        listenerCounts.push(count);
        const origAdd = ac.signal.addEventListener.bind(ac.signal);
        const origRem = ac.signal.removeEventListener.bind(ac.signal);
        ac.signal.addEventListener = ((...a: Parameters<typeof origAdd>) => {
          count.add++;
          return origAdd(...a);
        }) as typeof origAdd;
        ac.signal.removeEventListener = ((...a: Parameters<typeof origRem>) => {
          count.remove++;
          return origRem(...a);
        }) as typeof origRem;
        return b.run({ cwd: tmp, prompt: p, signal: ac.signal });
      }),
    );

    expect(finished).toEqual(['sub1', 'sub1', 'sub1']);
    for (let i = 0; i < results.length; i++) {
      const payload = JSON.parse(results[i]!.response) as { prompt: string; configDir: string | null; claudeCodeLeak: string | null };
      expect(payload.prompt).toBe(specialPrompts[i]);
      expect(payload.configDir).toBe(subDir);
      expect(payload.claudeCodeLeak).toBeNull();
      expect(listenerCounts[i]!.add).toBe(1);
      expect(listenerCounts[i]!.remove).toBe(1);
    }
  });

  it('prepareAccount 返回 null 或抛错时抛 BackendError 且不启进程', async () => {
    const bMissing = new ClaudeBackend({
      claudePath: fakeBin,
      prepareAccount: () => null,
    });
    await expect(
      bMissing.run({ cwd: tmp, prompt: 'hi', signal: new AbortController().signal }),
    ).rejects.toSatisfy((e: unknown) => e instanceof BackendError && e.message.includes('子代理账号不存在'));

    await expect(
      bMissing.run({ cwd: tmp, prompt: 'hi', sessionId: 's1', accountId: 'acc1', signal: new AbortController().signal }),
    ).rejects.toSatisfy((e: unknown) => e instanceof BackendError && e.message.includes('账号已移除') && e.sessionId === 's1');

    const bThrow = new ClaudeBackend({
      claudePath: fakeBin,
      prepareAccount: () => { throw new Error('同步凭据失败'); },
    });
    await expect(
      bThrow.run({ cwd: tmp, prompt: 'hi', signal: new AbortController().signal }),
    ).rejects.toSatisfy((e: unknown) => e instanceof BackendError && e.message.includes('同步凭据失败'));
  });

  it('runningCount 按 accountId 准确统计运行中子进程，正常/错误/中止/启动失败后均归零', async () => {
    const b = new ClaudeBackend({ claudePath: fakeBin });
    expect(b.runningCount()).toBe(0);
    expect(b.runningCount('accA')).toBe(0);

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let seen1 = false;
    let seen2 = false;
    const p1 = b.run({
      cwd: tmp,
      prompt: 'HANG',
      account: { id: 'accA', dir: null },
      signal: ac1.signal,
      onSession: () => { seen1 = true; },
    });
    const p2 = b.run({
      cwd: tmp,
      prompt: 'HANG',
      account: { id: 'accB', dir: null },
      signal: ac2.signal,
      onSession: () => { seen2 = true; },
    });
    for (let i = 0; i < 100 && (!seen1 || !seen2); i++) await new Promise((r) => setTimeout(r, 20));
    expect(b.runningCount('accA')).toBe(1);
    expect(b.runningCount('accB')).toBe(1);
    expect(b.runningCount()).toBe(2);

    ac1.abort();
    await expect(p1).rejects.toThrow('已取消');
    expect(b.runningCount('accA')).toBe(0);
    expect(b.runningCount('accB')).toBe(1);
    expect(b.runningCount()).toBe(1);

    ac2.abort();
    await expect(p2).rejects.toThrow('已取消');
    expect(b.runningCount('accB')).toBe(0);
    expect(b.runningCount()).toBe(0);

    // ENOENT 与同步抛错不泄漏计数
    const bad = new ClaudeBackend({ claudePath: path.join(tmp, 'no-such-claude-bin') });
    await expect(bad.run({ cwd: tmp, prompt: 'hi', account: { id: 'accC', dir: null }, signal: new AbortController().signal })).rejects.toThrow();
    expect(bad.runningCount('accC')).toBe(0);

    const syncErr = new ClaudeBackend({
      claudePath: fakeBin,
      spawn: () => { throw new Error('sync boom'); },
    });
    await expect(syncErr.run({ cwd: tmp, prompt: 'hi', account: { id: 'accD', dir: null }, signal: new AbortController().signal })).rejects.toThrow();
    expect(syncErr.runningCount('accD')).toBe(0);
  });

  it('正常轮中发生原生自动压缩时，经 onUpdate 与 onWarn 透出 compact_boundary', async () => {
    const b = new ClaudeBackend({ claudePath: fakeBin });
    const updates: Json[] = [];
    const warns: string[] = [];
    const res = await b.run({
      cwd: tmp,
      prompt: 'AUTO_COMPACT_IN_RUN',
      signal: new AbortController().signal,
      onUpdate: (u) => updates.push(u),
      onWarn: (m) => warns.push(m),
    });
    expect(res.response).toBe('after-auto-compact');
    expect(updates).toContainEqual({ sessionUpdate: 'compact_boundary', trigger: 'auto', before: 900100, after: 42000 });
    expect(warns.some((w) => w.includes('900100') && w.includes('42000'))).toBe(true);
  });

  describe('ClaudeBackend.compact', () => {
    it('成功压缩：不含 --disable-slash-commands、带 --resume、正确账号环境、识别 boundary 与用量上报', async () => {
      const subDir = path.join(tmp, 'compact-sub');
      fs.mkdirSync(subDir, { recursive: true });
      const metaFile = path.join(tmp, 'compact-meta.json');
      const prevMetaEnv = process.env.TEST_COMPACT_META_FILE;
      process.env.TEST_COMPACT_META_FILE = metaFile;
      const finished: string[] = [];
      const b = new ClaudeBackend({
        claudePath: fakeBin,
        prepareAccount: (id) => ({ id, dir: subDir, mainDir: null }),
        finishAccount: (id) => finished.push(id),
      });

      try {
        const updates: Json[] = [];
        const usages: Array<{ pt: CachePoint; win: number | null }> = [];
        const res = await b.compact({
          cwd: tmp,
          sessionId: 'sid-target',
          accountId: 'acc1',
          instructions: '  保留文件路径与关键结论  ',
          signal: new AbortController().signal,
          onUpdate: (u) => updates.push(u),
          onUsage: (pt, win) => usages.push({ pt, win }),
        });

        expect(res).toEqual({ ok: true, before: 18723, after: 1642 });
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as {
          prompt: string;
          args: string[];
          configDir: string | null;
          hasSettings: boolean;
        };
        expect(meta.prompt).toBe('/compact 保留文件路径与关键结论');
        expect(meta.configDir).toBe(subDir);
        expect(meta.hasSettings).toBe(true);
        expect(meta.args).toContain('--resume');
        expect(meta.args[meta.args.indexOf('--resume') + 1]).toBe('sid-target');
        expect(meta.args).not.toContain('--disable-slash-commands');
        expect(meta.args).toContain('--settings');
        expect(updates).toEqual([{ sessionUpdate: 'compact_boundary', trigger: 'manual', before: 18723, after: 1642 }]);
        expect(usages).toHaveLength(1);
        expect(usages[0]!.win).toBe(1_000_000);
        expect(usages[0]!.pt).toMatchObject({
          input: 18000,
          create: 500,
          read: 200,
          output: 1600,
          model: 'claude-sonnet-5-5',
        });
        expect(finished).toEqual(['acc1']);
        expect(b.runningCount()).toBe(0);
      } finally {
        if (prevMetaEnv === undefined) delete process.env.TEST_COMPACT_META_FILE;
        else process.env.TEST_COMPACT_META_FILE = prevMetaEnv;
      }
    });

    it('result 只有 usage（无 modelUsage）时回退读取 usage 并按 init model 推算窗口', async () => {
      const b = new ClaudeBackend({ claudePath: fakeBin });
      const usages: Array<{ pt: CachePoint; win: number | null }> = [];
      const res = await b.compact({
        cwd: tmp,
        sessionId: 'sid-fb',
        accountId: 'default',
        instructions: 'CASE_USAGE_FALLBACK',
        signal: new AbortController().signal,
        onUsage: (pt, win) => usages.push({ pt, win }),
      });
      expect(res).toEqual({ ok: true, before: 18723, after: 1642 });
      expect(usages).toHaveLength(1);
      expect(usages[0]!.win).toBe(1_000_000);
      expect(usages[0]!.pt).toMatchObject({ input: 12000, create: 300, read: 4000, output: 900, model: 'claude-sonnet-5-5' });
    });

    it('子代理 boundary（parent_tool_use_id 非空）不算，无主线程 boundary 与非零退出码均返回 ok:false', async () => {
      const b = new ClaudeBackend({ claudePath: fakeBin });

      const subOnly = await b.compact({
        cwd: tmp,
        sessionId: 'sid-1',
        accountId: 'default',
        instructions: 'CASE_SUBAGENT_ONLY',
        signal: new AbortController().signal,
      });
      expect(subOnly.ok).toBe(false);
      expect(subOnly.detail).toContain('compact_boundary');

      const noBoundary = await b.compact({
        cwd: tmp,
        sessionId: 'sid-1',
        accountId: 'default',
        instructions: 'CASE_NO_BOUNDARY',
        signal: new AbortController().signal,
      });
      expect(noBoundary.ok).toBe(false);
      expect(noBoundary.detail).toContain("isn't available");

      const nonZero = await b.compact({
        cwd: tmp,
        sessionId: 'sid-1',
        accountId: 'default',
        instructions: 'CASE_NONZERO',
        signal: new AbortController().signal,
      });
      expect(nonZero.ok).toBe(false);
      expect(nonZero.detail).toContain('退出码 7');
      expect(nonZero.detail).toContain('compact crashed');
      expect(b.runningCount()).toBe(0);
    });

    it('signal 取消时 killTree 并抛 已取消，runningCount 归零', async () => {
      const killed: number[] = [];
      const b = new ClaudeBackend({
        claudePath: fakeBin,
        kill: (pid) => {
          killed.push(pid);
          try {
            process.kill(pid);
          } catch { /* ignore */ }
        },
      });
      const ac = new AbortController();
      const p = b.compact({
        cwd: tmp,
        sessionId: 'sid-hang',
        accountId: 'default',
        instructions: 'CASE_HANG',
        signal: ac.signal,
      });
      for (let i = 0; i < 100 && b.runningCount() === 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(b.runningCount()).toBe(1);
      ac.abort();
      await expect(p).rejects.toThrow('已取消');
      expect(killed.length).toBe(1);
      expect(b.runningCount()).toBe(0);
    });
  });
});
