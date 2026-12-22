import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withEffectiveModels, type ApiConfig } from '../accounts/api-config.js';
import { setClaudeApiResolver } from '../claude/bin.js';
import { createClaudeRunner, type ClaudeTranslateDeps } from '../translate/claudeRunner.js';
import { ClaudeBackend } from './claudeBackend.js';

const kiro: ApiConfig = {
  authType: 'apiKey', apiKey: 'synthetic', baseUrl: '',
  kiro: { method: 'kiroCli', credentialId: 1, keyId: 1 },
  models: { alias: { haiku: { id: 'claude-haiku-4-5' } } },
};
const groups = { kiro: { models: { alias: { sonnet: { id: 'claude-sonnet-5-5' } } } } };
const route = { backend: 'claude', group: 'kiro', model: null } as const;
let cwd: string;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runtime-'));
  fs.mkdirSync(path.join(cwd, 'selected'));
  fs.writeFileSync(path.join(cwd, 'selected', 'cosyee-api.json'), JSON.stringify(kiro));
});
afterEach(() => {
  setClaudeApiResolver(null);
  fs.rmSync(cwd, { recursive: true, force: true });
});

function runtime(resolve: NonNullable<ClaudeTranslateDeps['apiConfigFor']>, retryAuth = false) {
  const apiConfigFor = vi.fn(resolve);
  setClaudeApiResolver(resolve);
  const finish = vi.fn();
  const prepare = (id: string) => ({ id, dir: cwd, mainDir: path.join(cwd, id) });
  let model: string | null = null;
  let window: string | undefined;
  const spawn = vi.fn((_: string, args: string[]) => {
    model = args.includes('--model') ? args[args.indexOf('--model') + 1]! : null;
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]!, 'utf8'));
    window = settings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough() });
    queueMicrotask(() => proc.emit('spawn'));
    proc.stdin.once('finish', () => {
      if (retryAuth) proc.stdout.write('{"type":"system","subtype":"api_retry","error_status":401,"attempt":2}\n');
      proc.stdout.write('{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"manual"}}\n');
      proc.stdout.write('{"type":"result","subtype":"success","is_error":false,"result":"ok"}\n');
      proc.emit('close', 0, null);
    });
    return proc;
  });
  const deps: ClaudeTranslateDeps = {
    claudePath: () => 'mock', candidates: () => ['selected'], cwd: () => cwd,
    prepare, finish, apiConfigFor, spawn: spawn as never,
  };
  const backend = new ClaudeBackend({
    claudePath: 'mock', prepareAccount: prepare, finishAccount: finish, apiConfigFor, spawn: deps.spawn,
  });
  const opts = { cwd, accountId: 'selected', sessionId: 'saved', signal: new AbortController().signal };
  return { deps, backend, opts, finish, spawn, apiConfigFor, model: () => model, window: () => window };
}

it.each([true, false])('压缩窗口使用生效映射，不改变续接模型，自定义 %s', async custom => {
  const h = runtime(id => id === 'selected' ? withEffectiveModels({ ...kiro, modelsCustom: custom }, groups) : null);
  expect((await h.backend.compact(h.opts)).ok).toBe(true);
  expect(h.apiConfigFor).toHaveBeenCalledWith('selected');
  expect(h.model()).toBeNull();
  expect(h.window()).toBe(custom ? undefined : '933000');
});

it('解析返回 null 时不从旧文件恢复 Kiro 类型和模型，保留订阅的认证重试', async () => {
  const h = runtime(() => null, true);
  await expect(h.backend.run({ ...h.opts, prompt: 'test' })).resolves.toMatchObject({ response: 'ok' });
  expect((await h.backend.compact(h.opts)).ok).toBe(true);
  createClaudeRunner(h.deps, route).dispose();
  expect(h.model()).toBeNull();
  expect(h.apiConfigFor.mock.calls).toEqual([['selected'], ['selected'], ['selected']]);
});

it('翻译在启动前拒绝组映射未提供的模型，默认使用组模型', () => {
  const h = runtime(id => id === 'selected' ? withEffectiveModels(kiro, groups) : null);
  expect(() => createClaudeRunner(h.deps, { ...route, model: 'haiku' })).toThrow('没有 haiku 模型');
  expect(h.spawn).not.toHaveBeenCalled();
  expect(h.finish).toHaveBeenCalledWith('selected');
  createClaudeRunner(h.deps, route).dispose();
  expect(h.model()).toBe('sonnet');
});

it.each(['api', 'claude'] as const)('非 Kiro 翻译保留 %s 路线模型', group => {
  const h = runtime(() => group === 'api' ? { ...kiro, kiro: undefined } : null);
  createClaudeRunner(h.deps, { ...route, group, model: 'opus' }).dispose();
  expect(h.apiConfigFor).toHaveBeenCalledWith('selected');
  expect(h.model()).toBe('opus');
});

it('解析异常不启动、不回显原错，结束已准备的账号', async () => {
  const h = runtime(() => { throw new Error('private-detail'); });
  expect(() => createClaudeRunner(h.deps, route)).toThrow(/^Claude 账号配置不可用$/);
  await expect(h.backend.run({ ...h.opts, prompt: 'test' })).rejects.toThrow(/^Claude 账号配置不可用$/);
  expect(await h.backend.compact(h.opts)).toEqual({ ok: false, detail: 'Claude 账号配置不可用' });
  expect(h.spawn).not.toHaveBeenCalled();
  expect(h.finish).toHaveBeenCalledTimes(3);
});
