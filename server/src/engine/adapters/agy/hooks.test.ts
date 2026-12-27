import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { prepare, register, shapeInput } from './hooks.js';

it('命令结果拆出退出码说明，正文单独截短', () => {
  expect(shapeInput('run_command', {}, 'Command exited with code 0.\n\nCommand output:\nrow 1\n', '')).toEqual({
    head: 'Command exited with code 0.\n\nCommand output:\n', text: 'row 1\n', toolName: 'run_command', exitCode: 0, isError: false });
  expect(shapeInput('run_command', {}, 'Duration: 5s\nCommand exited with code -1.\n\nCommand output:\nbad', undefined)).toEqual({
    head: 'Duration: 5s\nCommand exited with code -1.\n\nCommand output:\n', text: 'bad', toolName: 'run_command', exitCode: -1, isError: true });
  expect(shapeInput('run_command', {}, 'Tool is running as a background task', undefined)).toEqual({
    head: '', text: 'Tool is running as a background task', toolName: 'run_command' });
});

it('外部工具还原真名，Cosyee 自带工具和认不出的不截', () => {
  const call = (ServerName?: string, ToolName?: string) => shapeInput('call_mcp_tool', { ServerName, ToolName }, 'x', undefined);
  expect(call('demo', 'find')).toEqual({ head: '', text: 'x', toolName: 'mcp__demo__find' });
  expect(call('cosyee', 'tool_result_search')).toBeUndefined();
  expect(call('demo')).toBeUndefined();
});

it('已存成文件的结果带出位置；命令自己打印的同样文字不算', () => {
  const saved = 'The output was large and was saved to: file:///C:/a b/output.txt';
  expect(shapeInput('read_file', {}, saved, undefined)).toMatchObject({ storedPath: 'file:///C:/a b/output.txt' });
  expect(shapeInput('run_command', {}, saved, undefined)).not.toHaveProperty('storedPath');
});

it('出错或不是文字的结果不处理', () => {
  expect(shapeInput('read_file', {}, 'partial', 'no such file')).toBeUndefined();
  expect(shapeInput('read_file', {}, { a: 1 }, undefined)).toBeUndefined();
  expect(shapeInput('', {}, 'x', undefined)).toBeUndefined();
});

async function hookHome() {
  const root = mkdtempSync(path.join(tmpdir(), 'cosyee-agy-hook-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'a');
  await prepare(home);
  const run = (script: 'main' | 'tool-guard', input: unknown) => new Promise<unknown>((resolve, reject) => {
    const child = spawn(process.execPath, [`cosyee-${script}.mjs`], { cwd: path.join(root, 'config'), windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot } });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', reject);
    child.on('close', () => { try { resolve(JSON.parse(out)); } catch (e) { reject(e as Error); } });
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
  return { root, home, run };
}

it('不是 Cosyee 开的会话一律放行；Cosyee 的会话连不上宿主时拒绝工具，其他事件不受影响', async () => {
  const { home, run } = await hookHome();
  const id = randomUUID();
  const call = (hookEventName: string, conversationId = id) =>
    run('main', { conversationId, hookEventName, toolCall: { name: 'run_command', args: {} } });
  expect(await call('PreToolUse')).toEqual({});
  expect(await run('main', '不是 JSON')).toEqual({});

  let status = 200;
  let reply: unknown = { decision: 'allow' };
  const server = createServer((_req, res) => { res.statusCode = status; res.end(JSON.stringify(reply)); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${'a'.repeat(64)}`;
  const denied = { decision: 'deny', reason: 'Cosyee permission gateway unavailable.' };
  try {
    await register(home, id, url, 'session');
    expect(await call('PreToolUse')).toEqual({ decision: 'allow' });
    reply = {};
    expect(await call('PreToolUse')).toEqual(denied);
    expect(await call('PostToolUse')).toEqual({});
    status = 500;
    expect(await call('PreToolUse')).toEqual(denied);
    expect(await call('PreToolUse', randomUUID())).toEqual({});
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
  expect(await call('PreToolUse')).toEqual(denied);
  expect(await call('PreInvocation')).toEqual({});
});

it('委派门禁：已登记的会话交给宿主判断，其余只放行默认工具', async () => {
  const { home, run } = await hookHome();
  const id = randomUUID();
  const call = (name?: string, conversationId: string = randomUUID()) => run('tool-guard', { conversationId, toolCall: { name } });
  expect(await call('read_file')).toEqual({ decision: 'allow' });
  expect(await call('mcp_other_write')).toMatchObject({ decision: 'deny' });
  expect(await call()).toMatchObject({ decision: 'deny' });
  expect(await run('tool-guard', '不是 JSON')).toMatchObject({ decision: 'deny' });
  await register(home, id, `http://127.0.0.1:1/${'b'.repeat(64)}`, 'session');
  expect(await call('mcp_other_write', id)).toEqual({ decision: 'allow' });
});

it('会话登记被新的登记换掉后，旧的清理不误删', async () => {
  const { root, home } = await hookHome();
  const id = randomUUID();
  const file = path.join(root, 'config', 'cosyee-main-hooks', id + '.json');
  const first = await register(home, id, 'http://127.0.0.1:1/a', 'session');
  const second = await register(home, id, 'http://127.0.0.1:2/b', 'session');
  await first!();
  expect(existsSync(file)).toBe(true);
  await second!();
  expect(existsSync(file)).toBe(false);
});

it('prepare 保留用户已有 hooks、确保守卫排在主 hook 之前、主 Hook 全匹配 .* 且幂等写入', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cosyee-agy-hook-merge-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'a');
  const configDir = path.join(root, 'config');
  const hooksFile = path.join(configDir, 'hooks.json');
  mkdirSync(configDir, { recursive: true });
  // 模拟旧配置：用户已有自定义 hook，且 cosyeeMain 排在 cosyee-delegate-tools 之前
  writeFileSync(hooksFile, JSON.stringify({
    userCustom: { enabled: true, PreToolUse: [{ matcher: 'bash', hooks: [] }] },
    cosyeeMain: { enabled: true, PreToolUse: [{ matcher: 'old', hooks: [] }] },
  }, null, 2));

  await prepare(home);
  const hooks = JSON.parse(readFileSync(hooksFile, 'utf8'));
  expect(hooks.userCustom).toEqual({ enabled: true, PreToolUse: [{ matcher: 'bash', hooks: [] }] });
  expect(hooks.cosyeeMain.PreToolUse[0].matcher).toBe('.*');
  const keys = Object.keys(hooks);
  expect(keys.indexOf('cosyee-delegate-tools')).toBeGreaterThan(-1);
  expect(keys.indexOf('cosyee-delegate-tools')).toBeLessThan(keys.indexOf('cosyeeMain'));

  // 幂等：内容未变时不重写文件
  utimesSync(hooksFile, new Date(1000), new Date(1000));
  await prepare(home);
  expect(statSync(hooksFile).mtimeMs).toBe(1000);
});

it('prepare 遇到损坏或非对象的 hooks.json 时拒绝覆盖原文件', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cosyee-agy-hook-bad-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'a');
  const configDir = path.join(root, 'config');
  const hooksFile = path.join(configDir, 'hooks.json');
  mkdirSync(configDir, { recursive: true });

  writeFileSync(hooksFile, '{ bad json');
  await expect(prepare(home)).rejects.toThrow();
  expect(readFileSync(hooksFile, 'utf8')).toBe('{ bad json');

  writeFileSync(hooksFile, '[]');
  await expect(prepare(home)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(readFileSync(hooksFile, 'utf8')).toBe('[]');
});

it('环境变量通路：COSYEE_SESSION_ID 缺网关 URL 时主 hook fail-closed；带主网关 URL 时守卫放行', async () => {
  const { root } = await hookHome();
  const runWithEnv = (script: 'main' | 'tool-guard', input: unknown, extraEnv: Record<string, string>) =>
    new Promise<unknown>((resolve, reject) => {
      const child = spawn(process.execPath, [`cosyee-${script}.mjs`], {
        cwd: path.join(root, 'config'),
        windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot, ...extraEnv },
      });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; });
      child.on('error', reject);
      child.on('close', () => { try { resolve(JSON.parse(out)); } catch (e) { reject(e as Error); } });
      child.stdin.end(JSON.stringify(input));
    });

  const payload = { conversationId: randomUUID(), hookEventName: 'PreToolUse', toolCall: { name: 'mcp_other_write', args: {} } };
  expect(await runWithEnv('main', payload, { COSYEE_SESSION_ID: 'sess-1' })).toEqual({
    decision: 'deny',
    reason: 'Cosyee permission gateway unavailable.',
  });
  expect(await runWithEnv('tool-guard', payload, {
    COSYEE_SESSION_ID: 'sess-1',
    COSYEE_AGY_MAIN_HOOK: `http://127.0.0.1:1/${'c'.repeat(64)}`,
  })).toEqual({ decision: 'allow' });
});

it('桌面打包版 execPath 为 Cosyee.exe 时，prepare 写出 PATH 中的 node', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cosyee-agy-nodebin-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  const fakeNode = path.join(binDir, process.platform === 'win32' ? 'node.exe' : 'node');
  writeFileSync(fakeNode, '');
  const origExecPath = process.execPath;
  const origPath = process.env.PATH;
  const origPathWin = process.env.Path;
  Object.defineProperty(process, 'execPath', { value: 'C:\\Program Files\\Cosyee\\Cosyee.exe', configurable: true });
  process.env.PATH = binDir;
  if ('Path' in process.env) process.env.Path = binDir;
  try {
    const home = path.join(root, 'a');
    await prepare(home);
    const hooks = JSON.parse(readFileSync(path.join(root, 'config', 'hooks.json'), 'utf8'));
    const guardCmd = hooks['cosyee-delegate-tools'].PreToolUse[0].hooks[0].command as string;
    const mainCmd = hooks.cosyeeMain.PreToolUse[0].hooks[0].command as string;
    expect(guardCmd).toBe(`"${fakeNode}" ./cosyee-tool-guard.mjs`);
    expect(mainCmd).toBe(`"${fakeNode}" ./cosyee-main.mjs`);
  } finally {
    Object.defineProperty(process, 'execPath', { value: origExecPath, configurable: true });
    if (origPath === undefined) delete process.env.PATH; else process.env.PATH = origPath;
    if (origPathWin === undefined) delete process.env.Path; else process.env.Path = origPathWin;
  }
});

it('首次 prepare 并行清理崩溃残留登记：关端口与损坏的删除，监听中与非 UUID 保留，同进程二次 prepare 不再清理', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cosyee-agy-stale-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'a');
  const hooksDir = path.join(root, 'config', 'cosyee-main-hooks');
  mkdirSync(hooksDir, { recursive: true });

  // 1. 仍在监听的端口
  const aliveServer = createServer((_req, res) => res.end('{}'));
  await new Promise<void>(done => aliveServer.listen(0, '127.0.0.1', done));
  onTestFinished(async () => {
    aliveServer.closeAllConnections();
    await new Promise(done => aliveServer.close(done));
  });
  const alivePort = (aliveServer.address() as AddressInfo).port;

  // 2. 明确已关闭的端口
  const deadServer = createServer();
  await new Promise<void>(done => deadServer.listen(0, '127.0.0.1', done));
  const deadPort = (deadServer.address() as AddressInfo).port;
  await new Promise(done => deadServer.close(done));

  const tok = 'a'.repeat(64);
  const deadFile = path.join(hooksDir, `${randomUUID()}.json`);
  const aliveFile = path.join(hooksDir, `${randomUUID()}.json`);
  const brokenJsonFile = path.join(hooksDir, `${randomUUID()}.json`);
  const badUrlFile = path.join(hooksDir, `${randomUUID()}.json`);
  const nonUuidFile = path.join(hooksDir, 'keep-me.json');

  writeFileSync(deadFile, JSON.stringify({ url: `http://127.0.0.1:${deadPort}/${tok}`, sessionId: 's1' }));
  writeFileSync(aliveFile, JSON.stringify({ url: `http://127.0.0.1:${alivePort}/${tok}`, sessionId: 's2' }));
  writeFileSync(brokenJsonFile, '{not json');
  writeFileSync(badUrlFile, JSON.stringify({ url: 'https://example.com/bad', sessionId: 's3' }));
  writeFileSync(nonUuidFile, '{not uuid');

  await prepare(home);
  expect(existsSync(deadFile)).toBe(false);
  expect(existsSync(aliveFile)).toBe(true);
  expect(existsSync(brokenJsonFile)).toBe(false);
  expect(existsSync(badUrlFile)).toBe(false);
  expect(existsSync(nonUuidFile)).toBe(true);

  // 同进程对同一目录第二次 prepare 不再清理
  const laterDeadFile = path.join(hooksDir, `${randomUUID()}.json`);
  writeFileSync(laterDeadFile, JSON.stringify({ url: `http://127.0.0.1:${deadPort}/${tok}`, sessionId: 's4' }));
  await prepare(home);
  expect(existsSync(laterDeadFile)).toBe(true);
});
