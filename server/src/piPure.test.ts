import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PI_CUSTOM_PROVIDER, PI_PROVIDERS } from '@cosyee/shared';
import { ensurePiCompactionSettings, isPiStrippedVar, piAccountEnv } from './accounts/pi-env.js';
import { DELEGATE_AUTO_COMPACT_TOKENS, nativeCompactTokens } from './delegate/compact.js';
import {
  decodeJwtPayload, isPiAuthError, normalizeBaseUrl, parseCredential, parseModelIds, parseModelsResponse, piIdentity,
  planOf, providerName, readCustomModels, readPiCredential, writeCustomModels, writePiCredential, PI_OAUTH_MODULES,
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
    expect(parseModelIds(Array.from({ length: 80 }, (_, i) => `m${i}`))).toHaveLength(50);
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
