import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { SessionKind } from '@cosyee/shared';
import { sessionCallerOf } from '../../browser/caller.js';
import { createCodexDriver } from '../adapters/codex/driver.js';
import type { DriverContext, DriverStart } from '../contract.js';
import { testSessionSpec } from '../testing/specFixture.js';
import { localSpawn } from './localProcess.js';

const KEYS = ['COSYEE_SESSION_ID', 'COSYEE_TASK_ID', 'COSYEE_BROWSER_CALLER'];
const PREFIX = 'shell_environment_policy.set.';
const isIdentity = (key: string) => KEYS.includes(key.toUpperCase());

// 假 app-server：把自己实际拿到的环境和线程配置写进文件，其余请求按最小协议应答
const source = String.raw`
const fs = require('fs');
const write = m => process.stdout.write(JSON.stringify(m) + '\n');
require('readline').createInterface({ input: process.stdin }).on('close', () => process.exit(0)).on('line', line => {
  const m = JSON.parse(line);
  if (m.id == null) return;
  if (m.method === 'thread/start') fs.writeFileSync(process.env.TEST_CODEX_SEEN, JSON.stringify({ env: process.env, config: m.params.config }));
  write({ id: m.id, result: {
    initialize: { userAgent: 'codex/0.177.1' }, 'config/read': { config: {} }, 'thread/start': { thread: { id: 't1' }, model: 'm' },
  }[m.method] || {} });
});
`;

let root = '';
let saved: [string, string][] = [];
const closing: (() => Promise<unknown>)[] = [];
const clearIdentity = () => { for (const key of Object.keys(process.env)) if (isIdentity(key)) delete process.env[key]; };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codex-identity-'));
  saved = Object.entries(process.env).filter(([key]) => isIdentity(key)) as [string, string][];
  clearIdentity();
  process.env.TEST_CODEX_SEEN = path.join(root, 'seen.json');
});
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
  clearIdentity();
  for (const [key, value] of saved) process.env[key] = value;
  delete process.env.TEST_CODEX_SEEN;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** 经真实驱动和真实 localSpawn 启动假 Codex 子进程，返回子进程自己看到的环境与线程配置 */
async function start(o: { sessionId: string; kind: SessionKind; parent?: DriverStart['parent'] }) {
  const win = process.platform === 'win32';
  const script = path.join(root, 'codex.cjs'), command = path.join(root, win ? 'codex.cmd' : 'codex');
  fs.writeFileSync(script, source);
  fs.writeFileSync(command, win ? `@"${process.execPath}" "%~dp0codex.cjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const unused = async () => { throw new Error('unused'); };
  const ctx: DriverContext = {
    workDir: root, machine: 'local', platform: process.platform, log() {},
    cli: { command, version: '0.177.1' },
    host: { async call() { return []; }, api: unused, callTool: unused },
    fetch: unused,
    spawn: localSpawn({} as never, () => undefined, undefined, 'codex'),
  };
  const driver = createCodexDriver(ctx);
  closing.push(async () => driver.dispose?.());
  const session = await driver.start({
    account: { accountId: 'a', home, env: {} }, cwd: root, systemPrompt: '',
    resources: { revision: '1', skills: [], mcp: [], tools: {}, cosyeeTools: [] },
    sessionId: o.sessionId, parent: o.parent,
    spec: testSessionSpec('codex', o.kind, {
      sessionId: o.sessionId, parent: o.parent, unattended: o.kind !== 'chat',
    }),
  }, () => {});
  closing.push(() => session.close());
  const seen = JSON.parse(fs.readFileSync(process.env.TEST_CODEX_SEEN!, 'utf8')) as {
    env: Record<string, string>; config: Record<string, unknown>;
  };
  const env = (name: string) => Object.entries(seen.env).find(([key]) => key.toUpperCase() === name)?.[1];
  return { home, env, inherited: Object.keys(seen.env).filter(isIdentity),
    identity: Object.fromEntries(KEYS.map(key => [key, seen.config[PREFIX + key]])) };
}

const variants: [string, string[]][] = [
  ['标准键名', KEYS],
  ['大小写不同的键名', ['Cosyee_Session_Id', 'cosyee_task_id', 'Cosyee_Browser_Caller']],
];

it.each(variants)('主会话：服务进程带旧身份（%s）时 Codex 子进程不继承，自己的身份仍经线程配置传入', async (_name, keys) => {
  for (const key of keys) process.env[key] = 'stale-' + key;
  expect(Object.keys(process.env).filter(isIdentity).sort()).toEqual([...keys].sort());
  const seen = await start({ sessionId: 'own', kind: 'chat' });
  expect(seen.inherited).toEqual([]);
  expect(seen.identity).toEqual({ COSYEE_SESSION_ID: 'own', COSYEE_TASK_ID: undefined, COSYEE_BROWSER_CALLER: sessionCallerOf('own') });
  expect(seen.env('CODEX_HOME')).toBe(path.resolve(seen.home));
  const hostPath = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')![1];
  expect(hostPath).toBeTruthy();
  expect(seen.env('PATH')).toBe(hostPath);
});

it.each(variants)('无父会话委派：服务进程带旧身份（%s）时进程环境和线程配置都没有会话号', async (_name, keys) => {
  for (const key of keys) process.env[key] = 'stale-' + key;
  const seen = await start({ sessionId: 'own', kind: 'delegate', parent: { taskId: 'run_1' } });
  expect(seen.inherited).toEqual([]);
  expect(seen.identity).toEqual({ COSYEE_SESSION_ID: undefined, COSYEE_TASK_ID: 'run_1', COSYEE_BROWSER_CALLER: 'run_1' });
});
