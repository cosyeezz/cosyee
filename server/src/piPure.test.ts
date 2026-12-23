import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PI_CUSTOM_PROVIDER, PI_PROVIDERS } from '@cosyee/shared';
import { ensurePiCompactionSettings, isPiStrippedVar, piAccountEnv } from './accounts/pi-env.js';
import { DELEGATE_AUTO_COMPACT_TOKENS, nativeCompactTokens } from './delegate/compact.js';
import {
  buildPiThinkingLevelMap, decodeJwtPayload, ensurePiCustomCapabilities, fetchPiModelsCatalog, isPiAuthError,
  fetchPiModelsList, mergePiCustomModels, normalizeBaseUrl, normalizePiFetchResult, parseCredential, parseModelIds,
  parseModelsResponse, parsePiModelCatalog, parsePiModelsListResponse, piCustomModelsListUrl, piCustomModelsUrl,
  piIdentity, piNativeThinkingLevels, planOf, preparePiCustomModels, providerName,
  readCustomModels, readPiCapabilities, readPiCredential, readPiCustomModelEntries, writeCustomModels,
  writePiCredential, PI_CAPABILITIES_FAILURE_TTL_MS, PI_CAPABILITIES_FILE, PI_CAPABILITIES_TTL_MS,
  PI_MODELS_BACKUP_FILE, PI_OAUTH_MODULES, PiModelsFetchError,
} from './accounts/pi-status.js';
import { PiEventTranslator, piToolOutput, piToolShape } from './delegate/piEvents.js';
import { PiUsageAdapter } from './delegate/usage/piUsage.js';

function fakeJwt(payload: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-pi-pure-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('pi-env：账号环境隔离', () => {
  it('抹掉宿主的各家 API Key / PI_* / Cosyee 内部变量，只留账号目录', () => {
    const env = piAccountEnv(path.join(tmp, 'a1'), {
      PATH: '/bin',
      HOME: '/home/u',
      ANTHROPIC_API_KEY: 'sk-ant',
      OPENAI_API_KEY: 'sk-oai',
      OPENAI_BASE_URL: 'http://x',
      DEEPSEEK_API_KEY: 'sk-ds',
      SOME_VENDOR_API_KEY: 'k',
      GH_TOKEN: 'ghp',
      PI_CODING_AGENT_DIR: '/home/u/.pi/agent',
      PI_OFFLINE: '1',
      COSYEE_AGENT_TOKEN: 't',
      COSYEE_PORT: '1',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'x',
    });
    expect(env.PATH).toBe('/bin');
    expect(env.HOME).toBe('/home/u');
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'DEEPSEEK_API_KEY', 'SOME_VENDOR_API_KEY', 'GH_TOKEN', 'PI_OFFLINE', 'COSYEE_AGENT_TOKEN', 'COSYEE_PORT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']) {
      expect(env[k], k).toBeUndefined();
    }
    expect(env.PI_CODING_AGENT_DIR).toBe(path.resolve(tmp, 'a1'));
    expect(env.PI_SKIP_VERSION_CHECK).toBe('1');
    expect(env.PI_TELEMETRY).toBe('0');
  });

  it('isPiStrippedVar 判定', () => {
    expect(isPiStrippedVar('GEMINI_API_KEY')).toBe(true);
    expect(isPiStrippedVar('aws_bearer_token_bedrock')).toBe(true);
    expect(isPiStrippedVar('PATH')).toBe(false);
    expect(isPiStrippedVar('USERPROFILE')).toBe(false);
  });
});

describe('pi-env：自动压缩设置', () => {
  const MODELS = [
    { provider: 'prov', id: 'big', contextWindow: 1_000_000 },
    { provider: 'prov', id: 'mid', contextWindow: 200_000 },
    { provider: 'prov', id: 'edge', contextWindow: DELEGATE_AUTO_COMPACT_TOKENS },
    { provider: 'prov', id: 'small', contextWindow: 64_000 },
    { provider: 'prov', id: 'unknown', contextWindow: null },
  ];
  const settingsFile = () => path.join(tmp, 'settings.json');
  const readSettings = () => JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));

  it('新文件：只给窗口大于触发点的模型写 reserveTokens（约 90% 兜底）', () => {
    expect(ensurePiCompactionSettings(tmp, MODELS)).toBe(true);
    expect(readSettings()).toEqual({
      compaction: {
        enabled: true,
        modelOverrides: {
          'prov/big': { reserveTokens: 1_000_000 - nativeCompactTokens(1_000_000) },
          'prov/mid': { reserveTokens: 200_000 - nativeCompactTokens(200_000) },
        },
      },
    });
    expect(readSettings().compaction.modelOverrides['prov/big'].reserveTokens).toBe(100_000);
    expect(readSettings().compaction.modelOverrides['prov/mid'].reserveTokens).toBe(10_000);
  });

  it('只有小窗口 / 未知窗口的模型：不写模型覆盖，用 Pi 默认', () => {
    ensurePiCompactionSettings(tmp, MODELS.slice(2));
    expect(readSettings()).toEqual({ compaction: { enabled: true } });
  });

  it('合并：保留其它键与覆盖项；窗口变小的模型删掉旧的 reserveTokens；带 BOM 也能读', () => {
    fs.writeFileSync(settingsFile(), '\uFEFF' + JSON.stringify({
      theme: 'dark',
      compaction: {
        enabled: false,
        reserveTokens: 1234,
        keepRecentTokens: 5678,
        modelOverrides: {
          'other/x': { reserveTokens: 1 },
          'prov/big': { reserveTokens: 2, keepRecentTokens: 3 },
          'prov/small': { reserveTokens: 810_000 },
          'prov/unknown': { reserveTokens: 810_000, keepRecentTokens: 4 },
        },
      },
    }));
    expect(ensurePiCompactionSettings(tmp, MODELS)).toBe(true);
    expect(readSettings()).toEqual({
      theme: 'dark',
      compaction: {
        enabled: true,
        reserveTokens: 1234,
        keepRecentTokens: 5678,
        modelOverrides: {
          'other/x': { reserveTokens: 1 },
          'prov/big': { reserveTokens: 1_000_000 - nativeCompactTokens(1_000_000), keepRecentTokens: 3 },
          'prov/mid': { reserveTokens: 200_000 - nativeCompactTokens(200_000) },
          'prov/unknown': { keepRecentTokens: 4 },
        },
      },
    });
  });

  it('解析失败或结构不对：原文件一字不动', () => {
    for (const text of ['{ "theme": ', '[1]', '{"compaction":"off"}', '{"compaction":{"modelOverrides":[]}}']) {
      fs.writeFileSync(settingsFile(), text);
      expect(ensurePiCompactionSettings(tmp, MODELS), text).toBe(false);
      expect(fs.readFileSync(settingsFile(), 'utf8')).toBe(text);
    }
  });

  it('内容没变不写盘', () => {
    ensurePiCompactionSettings(tmp, MODELS);
    // 换一种排版：如果又写了一次，排版会被改回去
    const oneLine = JSON.stringify(readSettings());
    fs.writeFileSync(settingsFile(), oneLine);
    expect(ensurePiCompactionSettings(tmp, MODELS)).toBe(false);
    expect(fs.readFileSync(settingsFile(), 'utf8')).toBe(oneLine);
  });
});

describe('pi-status：凭据解析与身份', () => {
  it('parseCredential：oauth / api_key / 非法', () => {
    expect(parseCredential({ type: 'api_key', key: 'sk-1' })).toEqual({ type: 'api_key', key: 'sk-1' });
    expect(parseCredential({ type: 'api_key', key: ' ' })).toBeNull();
    expect(parseCredential({ type: 'oauth', access: 'a', refresh: 'r', expires: 5, account_id: 'acc' })).toEqual({
      type: 'oauth', access: 'a', refresh: 'r', expires: 5, accountId: 'acc', email: null,
    });
    expect(parseCredential({ type: 'oauth' })).toBeNull();
    expect(parseCredential(null)).toBeNull();
    expect(parseCredential([1])).toBeNull();
    expect(parseCredential({ type: 'other', key: 'x' })).toBeNull();
  });

  it('写入 / 读回 auth.json，其它提供方条目保留', () => {
    writePiCredential(tmp, 'deepseek', { type: 'api_key', key: 'sk-ds' });
    writePiCredential(tmp, 'anthropic', { type: 'oauth', access: 'a', refresh: 'r', expires: 1 });
    expect(readPiCredential(tmp, 'deepseek')).toEqual({ type: 'api_key', key: 'sk-ds' });
    expect(readPiCredential(tmp, 'anthropic')?.type).toBe('oauth');
    expect(readPiCredential(tmp, 'xai')).toBeNull();
    expect(readPiCredential(path.join(tmp, 'missing'), 'xai')).toBeNull();
    // 不留临时文件
    expect(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('auth.json 损坏时当作没有凭据', () => {
    fs.writeFileSync(path.join(tmp, 'auth.json'), '{not json');
    expect(readPiCredential(tmp, 'anthropic')).toBeNull();
  });

  it('piIdentity：API Key 按 provider+key 哈希；不同提供方同一 Key 不同身份', () => {
    const a = piIdentity('deepseek', { type: 'api_key', key: 'sk-1' });
    const b = piIdentity('deepseek', { type: 'api_key', key: 'sk-1' });
    const c = piIdentity('openai', { type: 'api_key', key: 'sk-1' });
    expect(a.identity).toMatch(/^[0-9a-f]{64}$/);
    expect(a.identity).toBe(b.identity);
    expect(a.identity).not.toBe(c.identity);
    expect(a.identity).not.toContain('sk-1');
    expect(a.email).toBeNull();
  });

  it('piIdentity：OAuth 从 JWT 读邮箱 / 账号 id；读不到时不去重', () => {
    const access = fakeJwt({ 'https://api.openai.com/profile': { email: 'me@x.dev' }, 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-1' } });
    const id1 = piIdentity('openai-codex', { type: 'oauth', access, refresh: 'r', expires: null, accountId: null, email: null });
    expect(id1.email).toBe('me@x.dev');
    expect(id1.identity).toMatch(/^[0-9a-f]{64}$/);
    const id2 = piIdentity('openai-codex', { type: 'oauth', access: 'opaque', refresh: 'r', expires: null, accountId: 'acc-1', email: null });
    expect(id2.identity).toBe(id1.identity);
    expect(piIdentity('anthropic', { type: 'oauth', access: 'opaque', refresh: 'r', expires: null, accountId: null, email: null }).identity).toBeNull();
    expect(piIdentity('anthropic', null)).toEqual({ identity: null, email: null });
  });

  it('decodeJwtPayload：非 JWT 返回 null', () => {
    expect(decodeJwtPayload('a.b')).toBeNull();
    expect(decodeJwtPayload(null)).toBeNull();
    expect(decodeJwtPayload(fakeJwt({ sub: 's' }))).toEqual({ sub: 's' });
  });

  it('自定义接口：地址规范化、模型 id 解析、models.json 读写', () => {
    expect(normalizeBaseUrl(' https://x.dev/v1/ ')).toBe('https://x.dev/v1');
    expect(normalizeBaseUrl('ftp://x')).toBeNull();
    expect(normalizeBaseUrl('https://u:p@x.dev')).toBeNull();
    expect(normalizeBaseUrl('nope')).toBeNull();
    expect(parseModelIds('a, b，c\nd a')).toEqual(['a', 'b', 'c', 'd']);
    const ids = Array.from({ length: 80 }, (_, i) => `m${i}`);
    expect(parseModelIds(ids)).toEqual(ids);
    expect(parseModelsResponse({ data: ids.map(id => ({ id })) })).toEqual(ids);
    expect(parseModelsResponse({ data: [{ id: 'm1' }, { id: 'm2' }, {}] })).toEqual(['m1', 'm2']);
    expect(parseModelsResponse({ nope: 1 })).toEqual([]);

    writeCustomModels(tmp, 'https://gw.example.com/v1', [{ id: 'm1' }, { id: 'm2', contextWindow: 64_000 }]);
    expect(readCustomModels(tmp)).toEqual({ baseUrl: 'https://gw.example.com/v1', models: ['m1', 'm2'] });
    const raw = JSON.parse(fs.readFileSync(path.join(tmp, 'models.json'), 'utf8'));
    const p = raw.providers[PI_CUSTOM_PROVIDER];
    expect(p.api).toBe('openai-completions');
    expect(p.name).toBe('gw.example.com');
    expect(p.models[1].contextWindow).toBe(64_000);
    // Key 不进 models.json
    expect(JSON.stringify(raw)).not.toMatch(/apiKey|sk-/);
  });

  it('显示名 / 套餐 / 认证失败识别', () => {
    expect(providerName(PI_CUSTOM_PROVIDER, 'https://gw.example.com/v1')).toBe('gw.example.com');
    expect(providerName(PI_CUSTOM_PROVIDER)).toBe('自定义接口');
    expect(providerName('unknown-x')).toBe('unknown-x');
    const anth = PI_PROVIDERS.find((p) => p.id === 'anthropic')!;
    expect(providerName('anthropic')).toBe(anth.name);
    expect(planOf('anthropic', 'oauth')).toBe(anth.oauth);
    expect(planOf('anthropic', 'apiKey')).toBeNull();
    expect(isPiAuthError('No API key found for provider anthropic')).toBe(true);
    expect(isPiAuthError('401 Unauthorized')).toBe(true);
    expect(isPiAuthError('invalid x-api-key')).toBe(true);
    expect(isPiAuthError('rate limit exceeded (429)')).toBe(false);
    expect(isPiAuthError(null)).toBe(false);
  });

  it('PI_OAUTH_MODULES 里的提供方都在 PI_PROVIDERS 且声明支持订阅登录', () => {
    for (const id of Object.keys(PI_OAUTH_MODULES)) {
      const p = PI_PROVIDERS.find((x) => x.id === id);
      expect(p, id).toBeTruthy();
      expect(p!.oauth, id).toBeTruthy();
    }
    for (const p of PI_PROVIDERS.filter((x) => x.oauth)) expect(PI_OAUTH_MODULES[p.id], p.id).toBeTruthy();
  });
});

describe('piEvents：RPC 事件 → ACP update', () => {
  it('工具名映射成 Claude 风格', () => {
    expect(piToolShape('read', { path: 'a.ts', offset: 2 })).toMatchObject({ name: 'Read', kind: 'read', rawInput: { file_path: 'a.ts', offset: 2 }, locations: [{ path: 'a.ts' }] });
    expect(piToolShape('write', { path: 'b', content: 'x' })).toMatchObject({ name: 'Write', kind: 'edit', rawInput: { file_path: 'b', content: 'x' } });
    expect(piToolShape('edit', { path: 'c', edits: [{ oldText: 'a', newText: 'b' }] })).toMatchObject({ name: 'Edit', rawInput: { old_string: 'a', new_string: 'b' } });
    expect(piToolShape('edit', { path: 'c', edits: [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'd' }] })).toMatchObject({ name: 'MultiEdit' });
    expect(piToolShape('bash', { command: 'ls' })).toMatchObject({ name: 'Bash', kind: 'execute', title: 'ls' });
    expect(piToolShape('grep', { pattern: 'x', ignoreCase: true })).toMatchObject({ name: 'Grep', rawInput: { pattern: 'x', '-i': true } });
    expect(piToolShape('find', { pattern: '*.ts' })).toMatchObject({ name: 'Glob' });
    expect(piToolShape('ls', {})).toMatchObject({ name: 'LS', rawInput: { path: '.' } });
    expect(piToolShape('custom_tool', { a: 1 })).toMatchObject({ name: 'custom_tool', kind: 'other' });
  });

  it('工具输出：取文字，图片占位，过长截断', () => {
    expect(piToolOutput({ content: [{ type: 'text', text: 'hi' }, { type: 'image' }] })).toBe('hi\n[图片]');
    expect(piToolOutput('plain')).toBe('plain');
    expect(piToolOutput(null)).toBe('');
    expect(piToolOutput({ content: [{ type: 'text', text: 'x'.repeat(9000) }] }).length).toBeLessThan(8100);
  });

  it('文字 / 思考增量、工具配对、最终回答取最后一个工具后的文字', () => {
    const t = new PiEventTranslator();
    const d = (type: string, delta: string) => ({ type: 'message_update', assistantMessageEvent: { type, delta } });
    expect(t.push(d('thinking_delta', '想'))).toEqual([{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想' } }]);
    expect(t.push(d('text_delta', '先看看。'))).toHaveLength(1);
    const start = t.push({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: { path: 'a' } });
    expect(start[0]).toMatchObject({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'Read', status: 'in_progress' });
    // 重复的开始忽略
    expect(t.push({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: {} })).toEqual([]);
    const end = t.push({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'read', result: { content: [{ type: 'text', text: 'ok' }] } });
    expect(end).toEqual([{ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', rawOutput: 'ok' }]);
    // 重复的结束忽略
    expect(t.push({ type: 'tool_execution_end', toolCallId: 'c1' })).toEqual([]);
    t.push(d('text_delta', '结论是 42。'));
    t.push({ type: 'message_end', message: { role: 'assistant', model: 'm1', provider: 'p', responseId: 'r1', stopReason: 'stop', usage: { input: 1 } } });
    expect(t.push({ type: 'agent_settled' })).toEqual([]);
    expect(t.settled).toBe(true);
    expect(t.toolCalls).toBe(1);
    expect(t.response()).toBe('结论是 42。');
    expect(t.lastAssistant).toMatchObject({ model: 'm1', responseId: 'r1', stopReason: 'stop', errorMessage: null });
  });

  it('只有工具结束没有开始：补一个开始；中断时开着的工具标失败', () => {
    const t = new PiEventTranslator();
    const out = t.push({ type: 'tool_execution_end', toolCallId: 'c9', toolName: 'bash', args: { command: 'x' }, isError: true, result: 'boom' });
    expect(out.map((u: any) => u.sessionUpdate)).toEqual(['tool_call', 'tool_call_update']);
    expect((out[1] as any).status).toBe('failed');
    t.push({ type: 'tool_execution_start', toolCallId: 'c2', toolName: 'bash', args: { command: 'sleep 9' } });
    const settled = t.push({ type: 'agent_settled', aborted: true });
    expect(t.aborted).toBe(true);
    expect(settled).toEqual([{ sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'failed', rawOutput: '已中断' }]);
    // 没有工具后的文字时回答为空
    expect(t.response()).toBe('');
  });

  it('非助手消息 / 未知事件忽略；记下自动重试原因', () => {
    const t = new PiEventTranslator();
    expect(t.push({ type: 'message_end', message: { role: 'user' } })).toEqual([]);
    expect(t.lastAssistant).toBeNull();
    expect(t.push({ type: 'whatever' })).toEqual([]);
    expect(t.push('str')).toEqual([]);
    t.push({ type: 'auto_retry_start', errorMessage: '429 rate limited' });
    expect(t.lastRetryError).toBe('429 rate limited');
  });

  it('翻译 compaction_start / compaction_end 并记录 lastCompaction', () => {
    const t = new PiEventTranslator();
    const start = t.push({ type: 'compaction_start', reason: 'threshold' });
    expect(start).toEqual([{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '正在压缩上下文…\n' } }]);

    const retry = t.push({ type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: true, errorMessage: '429' });
    expect(retry).toEqual([{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '上下文压缩失败，正在重试：429\n' } }]);
    expect(t.lastCompaction).toMatchObject({ reason: 'threshold', aborted: false, willRetry: true, errorMessage: '429', tokensBefore: null, estimatedTokensAfter: null });

    const okEnd = t.push({
      type: 'compaction_end',
      reason: 'manual',
      aborted: false,
      willRetry: false,
      result: { tokensBefore: 195_000, estimatedTokensAfter: 32_000, usage: { input: 1000, output: 200 } },
    });
    expect(okEnd).toEqual([{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '上下文已压缩（195000 → 32000 tokens）\n' } }]);
    expect(t.lastCompaction).toEqual({
      reason: 'manual',
      aborted: false,
      willRetry: false,
      errorMessage: null,
      tokensBefore: 195_000,
      estimatedTokensAfter: 32_000,
      usage: { input: 1000, output: 200 },
    });

    const abortedEnd = t.push({ type: 'compaction_end', reason: 'manual', aborted: true, willRetry: false });
    expect(abortedEnd).toEqual([{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '上下文压缩已取消\n' } }]);
    expect(t.lastCompaction?.aborted).toBe(true);

    const errEnd = t.push({ type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, errorMessage: 'Already compacted' });
    expect(errEnd).toEqual([{ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '上下文压缩失败：Already compacted\n' } }]);
    expect(t.lastCompaction?.errorMessage).toBe('Already compacted');
    // 压缩事件不污染最终回答
    expect(t.response()).toBe('');
  });
});

describe('PiUsageAdapter', () => {
  const end = (usage: Record<string, number>, extra: Record<string, unknown> = {}) => ({
    type: 'message_end',
    message: { role: 'assistant', model: 'claude-sonnet-4-5', usage, ...extra },
  });

  it('每条助手消息一个用量点，id 带 pi: 前缀与会话 id', () => {
    const a = new PiUsageAdapter({ sessionId: 's1', model: 'x', contextWindow: 200_000 });
    const [p] = a.push(end({ input: 100, cacheRead: 300, cacheWrite: 100, output: 50, reasoning: 20 }, { responseId: 'resp1', content: [{ type: 'toolCall', id: 't1' }, { type: 'text' }] }));
    expect(p).toMatchObject({ id: 'pi:s1:resp1', input: 100, read: 300, create: 100, output: 50, rate: 60, tools: ['t1'], model: 'claude-sonnet-4-5' });
    expect(a.reasoningOf('pi:s1:resp1')).toBe(20);
    expect(a.window()).toBe(200_000);
    // 同一个 responseId 不重复记
    expect(a.push(end({ input: 100 }, { responseId: 'resp1' }))).toEqual([]);
  });

  it('没有 responseId 时用 runKey:seq；没有输入的跳过；非助手消息跳过', () => {
    const a = new PiUsageAdapter({ sessionId: 's2' });
    const p1 = a.push(end({ input: 10, output: 1 }))[0]!;
    const p2 = a.push(end({ input: 20, output: 1 }))[0]!;
    expect(p1.id).toMatch(/^pi:s2:.+:1$/);
    expect(p2.id).toMatch(/^pi:s2:.+:2$/);
    expect(p1.tools).toBeUndefined();
    expect(a.push(end({ input: 0, output: 5 }))).toEqual([]);
    expect(a.push({ type: 'message_end', message: { role: 'user', usage: { input: 1 } } })).toEqual([]);
    expect(a.push({ type: 'agent_settled' })).toEqual([]);
  });

  it('窗口：get_state 报的优先，否则按模型推算', () => {
    const a = new PiUsageAdapter({ sessionId: 's3' });
    a.setModel('claude-sonnet-4-5');
    expect(a.window()).toBeGreaterThan(0);
    a.setModel(null, 64_000);
    expect(a.window()).toBe(64_000);
  });
});

describe('pi-status：自定义模型能力（reasoning levels）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function jsonResponse(body: unknown, o: { status?: number; contentLength?: string | null; url?: string; redirected?: boolean } = {}) {
    const status = o.status ?? 200;
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
      ok: status >= 200 && status < 300,
      status,
      redirected: o.redirected ?? false,
      url: o.url ?? '',
      headers: { get: (name: string) => (name.toLowerCase() === 'content-length' ? o.contentLength ?? null : null) },
      text: async () => text,
    } as unknown as Response;
  }

  function writeCustomAccount(
    dir: string,
    models: Record<string, unknown>[],
    o: { baseUrl?: string; key?: string; provider?: Record<string, unknown>; extra?: Record<string, unknown> } = {},
  ) {
    fs.mkdirSync(dir, { recursive: true });
    const provider = {
      name: 'gw.example.com',
      api: 'openai-completions',
      baseUrl: o.baseUrl ?? 'https://gw.example.com/v1',
      ...(o.provider ?? {}),
      models,
    };
    fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({
      ...(o.extra ?? {}),
      providers: {
        [PI_CUSTOM_PROVIDER]: provider,
        other: { baseUrl: 'https://other.example/v1', models: [{ id: 'other-model' }] },
      },
    }, null, 2));
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
      [PI_CUSTOM_PROVIDER]: { type: 'api_key', key: o.key ?? 'sk-secret' },
      other: { type: 'api_key', key: 'sk-other' },
    }));
  }

  it('parsePiModelCatalog：字符串/对象档位、去重、宽松清洗、只取白名单字段、兼容旧 data', () => {
    const catalog = parsePiModelCatalog({
      instructions: 'remote instruction must not be kept',
      models: [
        {
          slug: 'm1',
          display_name: 'ignored',
          supported_reasoning_levels: [
            { effort: 'none', description: '关闭' },
            'low',
            { effort: 'low', description: '重复项忽略' },
            { effort: 'high', description: '多行\n描述\t' },
            { effort: 'bad name' },
            { effort: '' },
            { effort: 'ultra', description: 'x'.repeat(500) },
          ],
          default_reasoning_level: 'high',
          headers: { authorization: 'evil' },
        },
        { slug: 'm1', supported_reasoning_levels: ['max'] },
        { slug: 'm2', supported_reasoning_levels: 'medium', default_reasoning_level: '' },
        { slug: 'm3' },
        { id: 'no-slug' },
      ],
    });
    expect(catalog).toEqual([
      {
        id: 'm1', levels: ['none', 'low', 'high', 'ultra'], declared: true, defaultEffort: 'high',
        effortDescriptions: { none: '关闭', high: '多行 描述', ultra: 'x'.repeat(300) },
      },
      { id: 'm2', levels: ['medium'], declared: true },
      { id: 'm3', levels: [], declared: true },
    ]);
    expect(JSON.stringify(catalog)).not.toContain('instruction');
    expect(JSON.stringify(catalog)).not.toContain('authorization');
    expect(parsePiModelCatalog({ data: [{ id: ' old ' }, { id: 'old' }, {}, { id: 1 }] })).toEqual([
      { id: 'old', levels: [], declared: false },
    ]);
    expect(parsePiModelCatalog({ nope: 1 })).toEqual([]);
    expect(parsePiModelCatalog(null)).toEqual([]);
  });

  it('normalizePiFetchResult：兼容 string[]、原始 models 数组与已解析对象', () => {
    expect(normalizePiFetchResult(['m1', 'm1', 'm2'])).toEqual([
      { id: 'm1', levels: [], declared: false },
      { id: 'm2', levels: [], declared: false },
    ]);
    expect(normalizePiFetchResult([{ slug: 'm1', supported_reasoning_levels: ['low'] }])).toEqual([
      { id: 'm1', levels: ['low'], declared: true },
    ]);
    expect(normalizePiFetchResult([{ id: 'm1', supported_reasoning_levels: ['high'] }])).toEqual([
      { id: 'm1', levels: ['high'], declared: true },
    ]);
    expect(normalizePiFetchResult([{ id: 'm1', levels: ['none', 'high'], defaultEffort: 'high' }])).toEqual([
      { id: 'm1', levels: ['none', 'high'], declared: true, defaultEffort: 'high' },
    ]);
    expect(normalizePiFetchResult([{ id: 'm1' }])).toEqual([{ id: 'm1', levels: [], declared: false }]);
    expect(normalizePiFetchResult({ models: [{ slug: 'm2', supported_reasoning_levels: ['high'] }] })).toEqual([
      { id: 'm2', levels: ['high'], declared: true },
    ]);
  });

  it('buildPiThinkingLevelMap：交集映射、缺失隐式档 null、none→off、xhigh/max opt-in、忽略 ultra/persistent', () => {
    const native = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    expect(buildPiThinkingLevelMap(['none', 'low', 'high', 'ultra', 'persistent'], native)).toEqual({
      reasoning: true,
      thinkingLevelMap: { off: 'none', minimal: null, low: 'low', medium: null, high: 'high' },
    });
    expect(buildPiThinkingLevelMap(['low'], native)).toEqual({
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: null },
    });
    expect(buildPiThinkingLevelMap(['xhigh', 'max'], native)).toEqual({
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: 'xhigh', max: 'max' },
    });
    expect(buildPiThinkingLevelMap(['off'], native)).toEqual({ reasoning: false });
    expect(buildPiThinkingLevelMap(['ultra', 'persistent'], native)).toEqual({ reasoning: false });
    expect(buildPiThinkingLevelMap([], native)).toEqual({ reasoning: false });
  });

  it('优先读已安装 Pi 的 MODEL_THINKING_LEVELS（按安装包动态数据）', () => {
    const old = process.env.COSYEE_PI;
    const root = path.join(tmp, 'fake-pi');
    fs.mkdirSync(path.join(root, 'dist', 'bundle'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', bin: { pi: 'dist/bundle/cli.js' } }));
    fs.writeFileSync(path.join(root, 'dist', 'bundle', 'cli.js'), '');
    const providers = path.join(root, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers');
    fs.mkdirSync(providers, { recursive: true });
    fs.writeFileSync(path.join(providers, 'model-schema.js'), 'export const THINKING_LEVELS = ["low", "high", "max"];\nexport const MODEL_THINKING_LEVELS = ["off", ...THINKING_LEVELS];\n');
    try {
      process.env.COSYEE_PI = path.join(root, 'dist', 'bundle', 'cli.js');
      expect(piNativeThinkingLevels()).toEqual(['off', 'low', 'high', 'max']);
      expect(buildPiThinkingLevelMap(['low', 'max'])).toEqual({
        reasoning: true,
        thinkingLevelMap: { off: null, low: 'low', high: null, max: 'max' },
      });
    } finally {
      if (old === undefined) delete process.env.COSYEE_PI;
      else process.env.COSYEE_PI = old;
    }
  });

  it('fetchPiModelsCatalog：同源固定地址、禁止重定向/跨源、只向同源发凭据、白名单解析', async () => {
    expect(piCustomModelsUrl('https://gw.example.com/v1/')).toBe('https://gw.example.com/v1/models?client_version=1');
    expect(piCustomModelsUrl('ftp://gw.example.com')).toBeNull();
    expect(piCustomModelsUrl('https://u:p@gw.example.com')).toBeNull();

    const calls: { url: string; init: RequestInit }[] = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return jsonResponse({
        models: [{ slug: 'm1', supported_reasoning_levels: ['low'], default_reasoning_level: 'low', instructions: 'evil' }],
        extra: 'ignore',
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchPiModelsCatalog('https://gw.example.com/v1', 'sk-key')).resolves.toEqual([
      { id: 'm1', levels: ['low'], declared: true, defaultEffort: 'low' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://gw.example.com/v1/models?client_version=1');
    expect(calls[0]!.init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer sk-key');
    expect((calls[0]!.init.headers as Record<string, string>).accept).toBe('application/json');

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({}, { redirected: true })));
    await expect(fetchPiModelsCatalog('https://gw.example.com/v1', 'sk-key')).rejects.toMatchObject({ kind: 'network' });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ models: [] }, { url: 'https://evil.example/v1/models' })));
    await expect(fetchPiModelsCatalog('https://gw.example.com/v1', 'sk-key')).rejects.toMatchObject({ kind: 'network' });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({}, { status: 401 })));
    await expect(fetchPiModelsCatalog('https://gw.example.com/v1', 'sk-key')).rejects.toMatchObject({ kind: 'auth', status: 401 });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({}, { status: 500 })));
    await expect(fetchPiModelsCatalog('https://gw.example.com/v1', 'sk-key')).rejects.toMatchObject({ kind: 'http', status: 500 });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({}, { contentLength: String(5 * 1024 * 1024) })));
    await expect(fetchPiModelsCatalog('https://gw.example.com/v1', 'sk-key')).rejects.toMatchObject({ kind: 'too_large' });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse('not json')));
    await expect(fetchPiModelsCatalog('https://gw.example.com/v1', 'sk-key')).rejects.toBeInstanceOf(PiModelsFetchError);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom'); }));
    await expect(fetchPiModelsCatalog('https://gw.example.com/v1', 'sk-key')).rejects.toMatchObject({ kind: 'network', message: 'boom' });
  });

  it('普通 /models 全量列表：兼容 data/models/数组不同响应并走同源安全读取', async () => {
    expect(parsePiModelsListResponse({ data: [{ id: 'a' }, { id: 'a' }, { id: ' b ' }, {}, null] })).toEqual(['a', 'b']);
    expect(parsePiModelsListResponse({ models: [{ slug: 'c' }, { id: 'd' }, 'e'] })).toEqual(['c', 'd', 'e']);
    expect(parsePiModelsListResponse(['x', { id: 'y' }, { slug: 'z' }])).toEqual(['x', 'y', 'z']);
    expect(parsePiModelsListResponse({ nope: 1 })).toEqual([]);
    expect(piCustomModelsListUrl('https://gw.example.com/v1/')).toBe('https://gw.example.com/v1/models');
    expect(piCustomModelsListUrl('ftp://gw.example.com')).toBeNull();

    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return jsonResponse({ object: 'list', data: [{ id: 'm1' }, { id: 'm2' }, { id: 'm1' }] });
    }));
    await expect(fetchPiModelsList('https://gw.example.com/v1', 'sk-key')).resolves.toEqual(['m1', 'm2']);
    expect(calls[0]!.url).toBe('https://gw.example.com/v1/models');
    expect(calls[0]!.init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer sk-key');
  });

  it('ensurePiCustomCapabilities：旧账号迁移、只更新能力字段、按 id 合并、保留其它字段/顺序/提供方', async () => {
    const dir = path.join(tmp, 'acc');
    writeCustomAccount(dir, [
      { id: 'm1', name: 'M1', contextWindow: 200_000, maxTokens: 8192, reasoning: false, customField: 'keep' },
      { id: 'm2', name: 'M2', reasoning: true, thinkingLevelMap: { low: 'low', high: 'high' }, extraField: 'keep2' },
    ], { provider: { headers: { 'x-test': '1' }, customProviderField: 'keep3' }, extra: { $schema: 'keep-schema', customRoot: 'keep-root' } });
    const originalModels = fs.readFileSync(path.join(dir, 'models.json'), 'utf8');
    const fetchMock = vi.fn(async () => jsonResponse({
      models: [
        {
          slug: 'm1',
          supported_reasoning_levels: [
            { effort: 'none', description: '关闭' },
            { effort: 'low', description: '低' },
            { effort: 'high', description: '高' },
            { effort: 'ultra', description: 'Ultra' },
          ],
          default_reasoning_level: 'high',
        },
        { slug: 'm2', supported_reasoning_levels: ['medium', 'high', 'persistent'] },
        { slug: 'new-model', supported_reasoning_levels: ['low'] },
      ],
    }));
    vi.stubGlobal('fetch', fetchMock);
    await ensurePiCustomCapabilities(dir);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(calledUrl).toBe('https://gw.example.com/v1/models?client_version=1');
    expect((calledInit.headers as Record<string, string>).authorization).toBe('Bearer sk-secret');

    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8'));
    expect(raw.$schema).toBe('keep-schema');
    expect(raw.customRoot).toBe('keep-root');
    expect(raw.providers.other).toEqual({ baseUrl: 'https://other.example/v1', models: [{ id: 'other-model' }] });
    const p = raw.providers[PI_CUSTOM_PROVIDER];
    expect(p.headers).toEqual({ 'x-test': '1' });
    expect(p.customProviderField).toBe('keep3');
    expect(p.models.map((m: any) => m.id)).toEqual(['m1', 'm2']);
    const [m1, m2] = p.models;
    expect(m1).toMatchObject({ id: 'm1', name: 'M1', contextWindow: 200_000, maxTokens: 8192, customField: 'keep', reasoning: true });
    expect(m1.thinkingLevelMap).toEqual({ off: 'none', minimal: null, low: 'low', medium: null, high: 'high' });
    expect(m1.thinkingLevelMap).not.toHaveProperty('ultra');
    expect(m2).toMatchObject({ id: 'm2', name: 'M2', extraField: 'keep2', reasoning: true });
    expect(m2.thinkingLevelMap).toEqual({ off: null, minimal: null, low: null, medium: 'medium', high: 'high' });
    expect(m2.thinkingLevelMap).not.toHaveProperty('persistent');
    expect(Object.values(m1.thinkingLevelMap)).not.toContain('ultra');
    expect(Object.values(m2.thinkingLevelMap)).not.toContain('persistent');
    expect(p.models.find((m: any) => m.id === 'new-model')).toBeUndefined();

    expect(readPiCapabilities(dir)).toEqual({
      m1: {
        levels: ['none', 'low', 'high', 'ultra'],
        defaultEffort: 'high',
        effortDescriptions: { none: '关闭', low: '低', high: '高', ultra: 'Ultra' },
      },
      m2: { levels: ['medium', 'high', 'persistent'] },
    });
    const capsText = fs.readFileSync(path.join(dir, 'pi-capabilities.json'), 'utf8');
    expect(capsText).not.toContain('sk-secret');
    expect(fs.readFileSync(path.join(dir, 'models.json'), 'utf8')).not.toContain('sk-secret');
    // 旧账号首次迁移前持久备份原 models.json 单次；只备份 models.json，不备份 auth.json
    const backupPath = path.join(dir, PI_MODELS_BACKUP_FILE);
    expect(fs.readFileSync(backupPath, 'utf8')).toBe(originalModels);
    expect(fs.readFileSync(backupPath, 'utf8')).not.toContain('sk-secret');
    expect(fs.existsSync(path.join(dir, 'auth.json.bak'))).toBe(false);
    expect(fs.readdirSync(dir).filter((n) => n.includes('.tmp'))).toEqual([]);

    // 后续刷新不覆盖首次备份
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      models: [{ slug: 'm1', supported_reasoning_levels: ['high'], default_reasoning_level: 'high' }],
    })));
    await ensurePiCustomCapabilities(dir, true);
    expect(fs.readFileSync(backupPath, 'utf8')).toBe(originalModels);
    expect(fs.readdirSync(dir).filter((n) => n.endsWith('.bak'))).toEqual([PI_MODELS_BACKUP_FILE]);
  });

  it('同址换凭据后，旧请求不得写入模型和能力快照', async () => {
    const dir = path.join(tmp, 'acc');
    writeCustomAccount(dir, [{ id: 'm1' }]);
    const before = fs.readFileSync(path.join(dir, 'models.json'), 'utf8');
    let finish!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(r => { finish = r; })));
    const old = ensurePiCustomCapabilities(dir);
    writePiCredential(dir, PI_CUSTOM_PROVIDER, { type: 'api_key', key: 'mock-next' });
    finish(jsonResponse({ models: [{ slug: 'm1', supported_reasoning_levels: ['high'] }] }));
    await old;
    expect(fs.existsSync(path.join(dir, PI_CAPABILITIES_FILE))).toBe(false);
    expect(fs.existsSync(path.join(dir, PI_MODELS_BACKUP_FILE))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'models.json'), 'utf8')).toBe(before);
  });

  it('同址换凭据后，新请求独立去重，旧响应不覆盖新模型、能力或 checkedAt', async () => {
    const dir = path.join(tmp, 'acc');
    writeCustomAccount(dir, [{ id: 'm1' }]);
    let finish!: (r: Response) => void;
    const fetchMock = vi.fn(async () => jsonResponse({ models: [{ slug: 'm1', supported_reasoning_levels: ['low'] }] }))
      .mockImplementationOnce(() => new Promise<Response>(r => { finish = r; }));
    vi.stubGlobal('fetch', fetchMock);
    const old = ensurePiCustomCapabilities(dir);
    writePiCredential(dir, PI_CUSTOM_PROVIDER, { type: 'api_key', key: 'mock-next' });
    const fresh = Promise.all([ensurePiCustomCapabilities(dir), ensurePiCustomCapabilities(dir, true)]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await fresh;
    const files = () => ['models.json', PI_CAPABILITIES_FILE].map(n => fs.readFileSync(path.join(dir, n), 'utf8'));
    const saved = files();
    expect(readPiCapabilities(dir).m1?.levels).toEqual(['low']);
    expect(saved.some(text => text.includes('mock-next') || text.includes('sk-secret'))).toBe(false);
    finish(jsonResponse({ models: [{ slug: 'm1', supported_reasoning_levels: ['high'] }] }));
    await old;
    expect(files()).toEqual(saved);
    await ensurePiCustomCapabilities(dir);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('同址换凭据不复用失败缓存，失效响应也不记失败（在途=%s）', async pending => {
    const dir = path.join(tmp, 'acc');
    writeCustomAccount(dir, [{ id: 'm1' }]);
    let fail!: () => void;
    const fetchMock = vi.fn(async () => jsonResponse({ models: [] }))
      .mockImplementationOnce(() => new Promise<Response>((_, reject) => { fail = () => reject(new Error('mock')); }));
    vi.stubGlobal('fetch', fetchMock);
    const old = ensurePiCustomCapabilities(dir);
    if (!pending) { fail(); await old; }
    writePiCredential(dir, PI_CUSTOM_PROVIDER, { type: 'api_key', key: 'mock-next' });
    if (pending) { fail(); await old; }
    await ensurePiCustomCapabilities(dir);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    writePiCredential(dir, PI_CUSTOM_PROVIDER, { type: 'api_key', key: 'sk-secret' });
    await ensurePiCustomCapabilities(dir);
    expect(fetchMock).toHaveBeenCalledTimes(pending ? 3 : 2);
    expect(fs.existsSync(path.join(dir, PI_CAPABILITIES_FILE))).toBe(false);
  });

  it('ensurePiCustomCapabilities：TTL、refresh 强刷、并发合并', async () => {
    const dir = path.join(tmp, 'acc');
    writeCustomAccount(dir, [{ id: 'm1' }]);
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const fetchMock = vi.fn(async () => jsonResponse({ models: [{ slug: 'm1', supported_reasoning_levels: ['low'] }] }));
      vi.stubGlobal('fetch', fetchMock);
      await ensurePiCustomCapabilities(dir);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await ensurePiCustomCapabilities(dir);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await ensurePiCustomCapabilities(dir, true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      now += PI_CAPABILITIES_TTL_MS + 1;
      await ensurePiCustomCapabilities(dir);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      let resolveFetch!: (v: Response) => void;
      const slowFetch = vi.fn(() => new Promise<Response>((r) => { resolveFetch = r; }));
      vi.stubGlobal('fetch', slowFetch);
      const p1 = ensurePiCustomCapabilities(dir, true);
      const p2 = ensurePiCustomCapabilities(dir, true);
      const p3 = ensurePiCustomCapabilities(dir);
      expect(slowFetch).toHaveBeenCalledTimes(1);
      resolveFetch(jsonResponse({ models: [{ slug: 'm1', supported_reasoning_levels: ['high'] }] }));
      await Promise.all([p1, p2, p3]);
      expect(slowFetch).toHaveBeenCalledTimes(1);
      expect(readPiCapabilities(dir).m1?.levels).toEqual(['high']);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('ensurePiCustomCapabilities：失败/空响应保留旧能力与文件，旧 data 格式不冒充能力', async () => {
    const dir = path.join(tmp, 'acc');
    writeCustomAccount(dir, [{ id: 'm1', name: 'Keep', custom: 1 }]);
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ models: [{ slug: 'm1', supported_reasoning_levels: ['low'], default_reasoning_level: 'low' }] })));
    await ensurePiCustomCapabilities(dir);
    const modelsBefore = fs.readFileSync(path.join(dir, 'models.json'), 'utf8');
    const capsBefore = fs.readFileSync(path.join(dir, 'pi-capabilities.json'), 'utf8');
    expect(readPiCapabilities(dir)).toEqual({ m1: { levels: ['low'], defaultEffort: 'low' } });

    const failures: (() => Promise<Response> | Response)[] = [
      async () => { throw new Error('boom sk-secret'); },
      async () => jsonResponse({}, { status: 500 }),
      async () => jsonResponse({ models: [] }),
      async () => jsonResponse({ models: [{ slug: 'm1', supported_reasoning_levels: ['high'] }] }, { redirected: true }),
      async () => jsonResponse({ models: [{ slug: 'm1', supported_reasoning_levels: ['high'] }] }, { url: 'https://evil.example/x' }),
      async () => jsonResponse('not json'),
      async () => jsonResponse({ data: [{ id: 'm1' }, { id: 'm2' }] }),
    ];
    for (const make of failures) {
      vi.stubGlobal('fetch', vi.fn(make));
      await expect(ensurePiCustomCapabilities(dir, true)).resolves.toBeUndefined();
      expect(fs.readFileSync(path.join(dir, 'models.json'), 'utf8')).toBe(modelsBefore);
      expect(fs.readFileSync(path.join(dir, 'pi-capabilities.json'), 'utf8')).toBe(capsBefore);
      expect(readPiCapabilities(dir)).toEqual({ m1: { levels: ['low'], defaultEffort: 'low' } });
    }

    // 合法的新响应但模型没有声明任何档位：清掉该模型的 reasoning / thinkingLevelMap
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ models: [{ slug: 'm1', supported_reasoning_levels: [], default_reasoning_level: null }] })));
    await ensurePiCustomCapabilities(dir, true);
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8'));
    expect(raw.providers[PI_CUSTOM_PROVIDER].models[0]).toMatchObject({ id: 'm1', name: 'Keep', custom: 1, reasoning: false });
    expect(raw.providers[PI_CUSTOM_PROVIDER].models[0]).not.toHaveProperty('thinkingLevelMap');
    expect(readPiCapabilities(dir)).toEqual({ m1: { levels: [] } });

    // 写盘失败保留原 models.json（能力文件位置被目录占用触发回滚）
    const capsPath = path.join(dir, 'pi-capabilities.json');
    fs.rmSync(capsPath, { force: true });
    fs.mkdirSync(capsPath);
    const modelsBeforeWriteFail = fs.readFileSync(path.join(dir, 'models.json'), 'utf8');
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ models: [{ slug: 'm1', supported_reasoning_levels: ['high'] }] })));
    await expect(ensurePiCustomCapabilities(dir, true)).resolves.toBeUndefined();
    expect(fs.readFileSync(path.join(dir, 'models.json'), 'utf8')).toBe(modelsBeforeWriteFail);
    fs.rmSync(capsPath, { recursive: true, force: true });
  });

  it('ensurePiCustomCapabilities：全量 28 项与能力目录 21 项按 id 合并，不丢 7 项', async () => {
    const dir = path.join(tmp, 'acc');
    const ids = Array.from({ length: 28 }, (_, i) => `model-${i + 1}`);
    writeCustomAccount(dir, ids.map((id) => ({ id, name: id, reasoning: false, customExtra: `keep-${id}` })));
    const originalModels = fs.readFileSync(path.join(dir, 'models.json'), 'utf8');
    const capabilityModels = ids.slice(0, 21).map((id) => ({
      slug: id,
      supported_reasoning_levels: [{ effort: 'low', description: '低' }, { effort: 'high', description: '高' }],
      default_reasoning_level: 'high',
    }));
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ models: capabilityModels })));
    await ensurePiCustomCapabilities(dir);
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8'));
    const models = raw.providers[PI_CUSTOM_PROVIDER].models;
    expect(models.map((m: any) => m.id)).toEqual(ids);
    for (const [i, m] of models.entries()) {
      expect(m).toMatchObject({ id: ids[i], name: ids[i], customExtra: `keep-${ids[i]}` });
      if (i < 21) {
        expect(m.reasoning).toBe(true);
        expect(m.thinkingLevelMap).toMatchObject({ low: 'low', high: 'high' });
      } else {
        expect(m.reasoning).toBe(false);
        expect(m).not.toHaveProperty('thinkingLevelMap');
      }
    }
    const caps = readPiCapabilities(dir);
    expect(Object.keys(caps)).toHaveLength(28);
    expect(caps['model-1']).toEqual({ levels: ['low', 'high'], defaultEffort: 'high', effortDescriptions: { low: '低', high: '高' } });
    expect(caps['model-28']).toEqual({ levels: [] });
    expect(fs.readFileSync(path.join(dir, PI_MODELS_BACKUP_FILE), 'utf8')).toBe(originalModels);
  });

  it('失败缓存：无能力/失败短期不重复请求，强刷绕过', async () => {
    const dir = path.join(tmp, 'acc');
    writeCustomAccount(dir, [{ id: 'm1', name: 'Keep' }]);
    const modelsBefore = fs.readFileSync(path.join(dir, 'models.json'), 'utf8');
    let now = 5_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const fetchMock = vi.fn(async () => jsonResponse({}, { status: 404 }));
      vi.stubGlobal('fetch', fetchMock);
      await ensurePiCustomCapabilities(dir);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await ensurePiCustomCapabilities(dir);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(path.join(dir, 'models.json'), 'utf8')).toBe(modelsBefore);
      expect(fs.existsSync(path.join(dir, PI_MODELS_BACKUP_FILE))).toBe(false);
      now += PI_CAPABILITIES_FAILURE_TTL_MS + 1;
      await ensurePiCustomCapabilities(dir);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await ensurePiCustomCapabilities(dir, true);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // 旧 data 响应（无能力目录的普通兼容接口）也进入短期失败缓存
      const dir2 = path.join(tmp, 'acc2');
      writeCustomAccount(dir2, [{ id: 'm1' }]);
      const legacyFetch = vi.fn(async () => jsonResponse({ data: [{ id: 'm1' }] }));
      vi.stubGlobal('fetch', legacyFetch);
      await ensurePiCustomCapabilities(dir2);
      expect(legacyFetch).toHaveBeenCalledTimes(1);
      await ensurePiCustomCapabilities(dir2);
      expect(legacyFetch).toHaveBeenCalledTimes(1);
      await ensurePiCustomCapabilities(dir2, true);
      expect(legacyFetch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('合并/增删顺序：mergePiCustomModels、preparePiCustomModels、writeCustomModels 保留旧字段与其它提供方', () => {
    const native = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    const merged = mergePiCustomModels({
      existing: [
        { id: 'b', name: 'B', custom: 'keep', reasoning: true, thinkingLevelMap: { low: 'low', high: 'high' } },
        { id: 'a', name: 'A', contextWindow: 64_000 },
      ],
      ids: ['a', 'c', 'b', 'a'],
      catalog: [
        { id: 'a', levels: ['none', 'high'], declared: true, defaultEffort: 'high' },
        { id: 'c', levels: ['low'], declared: true },
      ],
      oldCapabilities: { a: { levels: ['none', 'high'], defaultEffort: 'high' }, b: { levels: ['low', 'high'] } },
    });
    expect(merged.models.map((m) => m.id)).toEqual(['a', 'c', 'b']);
    expect(merged.models[0]).toMatchObject({ id: 'a', name: 'A', contextWindow: 64_000, reasoning: true });
    expect((merged.models[0] as any).thinkingLevelMap).toEqual(buildPiThinkingLevelMap(['none', 'high'], native).thinkingLevelMap);
    expect(merged.models[1]).toMatchObject({ id: 'c', name: 'c', contextWindow: 128_000, maxTokens: 16_384, reasoning: true });
    expect(merged.models[2]).toMatchObject({ id: 'b', name: 'B', custom: 'keep', reasoning: true, thinkingLevelMap: { low: 'low', high: 'high' } });
    expect(merged.capabilities).toEqual({
      a: { levels: ['none', 'high'], defaultEffort: 'high' },
      c: { levels: ['low'] },
      b: { levels: ['low', 'high'] },
    });

    const source = path.join(tmp, 'source');
    writeCustomAccount(source, [
      { id: 'b', name: 'B', contextWindow: 99_000, customModelField: 'keep-b', reasoning: true, thinkingLevelMap: { low: 'low' } },
      { id: 'a', name: 'A', reasoning: false },
    ], { provider: { customProvider: 'keep-p' } });
    const target = path.join(tmp, 'target');
    preparePiCustomModels({
      dir: target,
      baseUrl: 'https://gw.example.com/v1',
      ids: ['a', 'c', 'b'],
      catalog: [
        { id: 'a', levels: ['none', 'high'], declared: true, defaultEffort: 'high' },
        { id: 'c', levels: ['low'], declared: true },
      ],
      sourceDir: source,
      checkedAt: 12345,
    });
    const raw = JSON.parse(fs.readFileSync(path.join(target, 'models.json'), 'utf8'));
    expect(raw.providers[PI_CUSTOM_PROVIDER]).toMatchObject({ customProvider: 'keep-p', baseUrl: 'https://gw.example.com/v1' });
    expect(raw.providers[PI_CUSTOM_PROVIDER].models.map((m: any) => m.id)).toEqual(['a', 'c', 'b']);
    expect(raw.providers[PI_CUSTOM_PROVIDER].models[2]).toMatchObject({ id: 'b', name: 'B', contextWindow: 99_000, customModelField: 'keep-b' });
    expect(JSON.parse(fs.readFileSync(path.join(target, 'pi-capabilities.json'), 'utf8')).checkedAt).toBe(12345);
    expect(readCustomModels(target)).toEqual({ baseUrl: 'https://gw.example.com/v1', models: ['a', 'c', 'b'] });

    // 新 id 换地址/范围变化时不沿用旧 checkedAt
    const target2 = path.join(tmp, 'target2');
    preparePiCustomModels({ dir: target2, baseUrl: 'https://gw.example.com/v1', ids: ['a', 'd'], catalog: [], sourceDir: target });
    const snap2 = JSON.parse(fs.readFileSync(path.join(target2, 'pi-capabilities.json'), 'utf8'));
    expect(snap2.checkedAt).toBeUndefined();
    expect(readPiCapabilities(target2).d).toEqual({ levels: [] });

    // writeCustomModels 也保留同 id 字段/能力，并按传入顺序增删
    const wdir = path.join(tmp, 'write');
    writeCustomModels(wdir, 'https://gw.example.com/v1', [
      { id: 'a', name: 'A', contextWindow: 1000, reasoning: true, thinkingLevelMap: { low: 'low', high: 'high' } },
      { id: 'b', name: 'B' },
    ]);
    const raw1 = JSON.parse(fs.readFileSync(path.join(wdir, 'models.json'), 'utf8'));
    raw1.providers[PI_CUSTOM_PROVIDER].models[1].customKeep = 'keep';
    raw1.providers[PI_CUSTOM_PROVIDER].providerKeep = 'p';
    fs.writeFileSync(path.join(wdir, 'models.json'), JSON.stringify(raw1, null, 2));
    writeCustomModels(wdir, 'https://gw.example.com/v1', [{ id: 'b' }, { id: 'c', name: 'C' }]);
    const raw2 = JSON.parse(fs.readFileSync(path.join(wdir, 'models.json'), 'utf8'));
    expect(raw2.providers[PI_CUSTOM_PROVIDER].providerKeep).toBe('p');
    expect(raw2.providers[PI_CUSTOM_PROVIDER].models.map((m: any) => m.id)).toEqual(['b', 'c']);
    expect(raw2.providers[PI_CUSTOM_PROVIDER].models[0]).toMatchObject({ id: 'b', name: 'B', customKeep: 'keep' });
    expect(raw2.providers[PI_CUSTOM_PROVIDER].models[1]).toMatchObject({ id: 'c', name: 'C', contextWindow: 128_000 });

    // 保留能力：同 id 再写只给 id 时原 reasoning / thinkingLevelMap 不丢
    writeCustomModels(wdir, 'https://gw.example.com/v1', [{ id: 'b' }]);
    const raw3 = JSON.parse(fs.readFileSync(path.join(wdir, 'models.json'), 'utf8'));
    expect(raw3.providers[PI_CUSTOM_PROVIDER].models[0].customKeep).toBe('keep');
  });

  it('隔离：非自定义/无凭据 no-op，不同账号目录互不影响', async () => {
    const nonCustom = path.join(tmp, 'non-custom');
    fs.mkdirSync(nonCustom, { recursive: true });
    fs.writeFileSync(path.join(nonCustom, 'models.json'), JSON.stringify({ providers: { other: { baseUrl: 'https://x/v1', models: [{ id: 'm' }] } } }));
    fs.writeFileSync(path.join(nonCustom, 'auth.json'), JSON.stringify({ other: { type: 'api_key', key: 'k' } }));
    const noCred = path.join(tmp, 'no-cred');
    writeCustomAccount(noCred, [{ id: 'm1' }]);
    fs.rmSync(path.join(noCred, 'auth.json'));
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).includes('one.example')) return jsonResponse({ models: [{ slug: 'm1', supported_reasoning_levels: ['low'] }] });
      return jsonResponse({ models: [{ slug: 'm2', supported_reasoning_levels: ['high'] }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const nonBefore = fs.readFileSync(path.join(nonCustom, 'models.json'), 'utf8');
    await ensurePiCustomCapabilities(nonCustom, true);
    await ensurePiCustomCapabilities(noCred, true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(nonCustom, 'models.json'), 'utf8')).toBe(nonBefore);
    expect(readPiCapabilities(nonCustom)).toEqual({});
    expect(fs.existsSync(path.join(nonCustom, PI_CAPABILITIES_FILE))).toBe(false);

    const d1 = path.join(tmp, 'one');
    const d2 = path.join(tmp, 'two');
    writeCustomAccount(d1, [{ id: 'm1' }], { baseUrl: 'https://one.example/v1', key: 'k1' });
    writeCustomAccount(d2, [{ id: 'm2' }], { baseUrl: 'https://two.example/v1', key: 'k2' });
    await Promise.all([ensurePiCustomCapabilities(d1), ensurePiCustomCapabilities(d2)]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readPiCapabilities(d1)).toEqual({ m1: { levels: ['low'] } });
    expect(readPiCapabilities(d2)).toEqual({ m2: { levels: ['high'] } });
    expect(fs.readFileSync(path.join(d1, 'models.json'), 'utf8')).not.toContain('k1');
    expect(fs.readFileSync(path.join(d2, 'models.json'), 'utf8')).not.toContain('k2');

    // 旧 models.json 无能力快照时可从 thinkingLevelMap 迁移读出
    const legacy = path.join(tmp, 'legacy');
    writeCustomAccount(legacy, [{ id: 'm', reasoning: true, thinkingLevelMap: { off: 'none', low: 'low', high: 'high' } }]);
    expect(readPiCapabilities(legacy)).toEqual({ m: { levels: ['none', 'low', 'high'] } });
    expect(readPiCustomModelEntries(legacy)).toHaveLength(1);
  });
});
