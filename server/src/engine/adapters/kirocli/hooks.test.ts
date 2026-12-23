import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import type { Json } from '../acp/rpc.js';
import { pipeServer, run, type Answer } from '../codebuddy/pipe.fixture.js';
import { installHooks, originalInput, register, unregister } from './hooks.js';

const windows = process.platform === 'win32';
const shell = windows ? path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe') : '/bin/sh';
const tool = windows ? 'execute_pwsh' : 'execute_bash';

async function setup(answer: Answer = () => '短') {
  const server = await pipeServer(answer);
  onTestFinished(server.close);
  const home = path.join(server.dir, 'kiro home');
  const dir = path.join(server.dir, 'session');
  await mkdir(dir);
  await installHooks(home);
  await register(home, 'sid', { pipe: server.address, dir });
  const call = async (tool_name: string, tool_input: Json, session_id = 'sid') => {
    const { code, stdout } = await run(process.execPath, [path.join(home, 'cosyee-hook', 'hook.mjs')],
      JSON.stringify({ hook_event_name: 'PreToolUse', session_id, cwd: server.dir, tool_use_id: 'use', tool_name, tool_input }));
    expect(code).toBe(0);
    if (!stdout) return;
    const { permissionDecision, updatedInput } = JSON.parse(stdout).hookSpecificOutput;
    expect(permissionDecision).toBe('allow');
    return updatedInput;
  };
  const execute = (command: string) => run(shell, windows ? ['-NoProfile', '-Command', command] : ['-c', command]);
  return { ...server, home, dir, call, execute };
}
const print = (text: string, code = 0) => windows ? `[Console]::Out.Write('${text}'); exit ${code}` : `printf '${text}'; exit ${code}`;

it('改写后的命令用同一种 shell 执行原命令，输出截短，退出码不变，其他参数不动', async () => {
  const s = await setup();
  for (const code of [0, 7]) {
    const input = await s.call(tool, { command: print('it-ok', code), description: '说明', timeout: 30_000 });
    expect(input).toMatchObject({ description: '说明', timeout: 30_000 });
    expect(await s.execute(input.command)).toMatchObject({ code, stdout: expect.stringMatching(/^短\s*$/) });
  }
  expect(s.received).toMatchObject([{ toolName: tool, toolUseId: 'use', text: 'it-ok', exitCode: 0, isError: false },
    { text: 'it-ok', exitCode: 7, isError: true }]);
  expect(readdirSync(path.join(s.dir, 'kiro'))).toEqual(['use.input.json']);
}, 20_000);

it('改写过的命令和路径能还原成原参数，没改写过的、编号不合规的不还原', async () => {
  const s = await setup();
  const command = { command: print('x'), description: '说明' };
  expect(originalInput(s.dir, 'run_command_use', await s.call(tool, command))).toEqual(command);
  await writeFile(path.join(s.dir, 'big.txt'), 'x'.repeat(5000));
  const read = { path: 'session/big.txt' };
  const rewritten = await s.call('read_file', read);
  expect(originalInput(s.dir, 'use', rewritten)).toEqual(read);
  expect(originalInput(s.dir, 'use', read)).toBeUndefined();
  expect(originalInput(s.dir, 'other', rewritten)).toBeUndefined();
  expect(originalInput(s.dir, '../kiro/use', rewritten)).toBeUndefined();
  expect(originalInput(s.dir, 'use', undefined)).toBeUndefined();
}, 20_000);

it.each([null, 'BAD', 'CLOSE'])('宿主回复 %s 时原样输出，退出码不变', async reply => {
  const s = await setup(() => reply);
  const input = await s.call(tool, { command: print('raw', 5) });
  expect(await s.execute(input.command)).toMatchObject({ code: 5, stdout: expect.stringMatching(/^raw\s*$/) });
}, 20_000);

it('临近超时改为直接输出原文，不再截短', async () => {
  const s = await setup();
  const input = await s.call(tool, { command: windows ? "[Console]::Out.Write('a'); Start-Sleep 2; [Console]::Out.Write('b')" : 'printf a; sleep 2; printf b', timeout: 5000 });
  expect(await s.execute(input.command)).toMatchObject({ code: 0, stdout: expect.stringMatching(/^ab\s*$/) });
  expect(s.received).toEqual([]);
}, 20_000);

it('后台命令、没登记的会话、注销后的会话、其他工具都不改写', async () => {
  const s = await setup();
  expect(await s.call(tool, { command: 'x', run_in_background: true })).toBeUndefined();
  expect(await s.call(tool, { command: 'x', start_in_background: true })).toBeUndefined();
  expect(await s.call(tool, { command: 'x' }, 'other')).toBeUndefined();
  expect(await s.call(tool, { command: 'x' }, '../sid')).toBeUndefined();
  expect(await s.call('fs_write', { path: 'x' })).toBeUndefined();
  await unregister(s.home, 'sid');
  expect(await s.call(tool, { command: 'x' })).toBeUndefined();
});

it('读大文件改读截短副本并写明原文件；带范围、太小、二进制的不动；原文件不变', async () => {
  const s = await setup(() => '短文');
  const big = path.join(s.dir, 'big.txt');
  await writeFile(big, 'x'.repeat(5000));
  await writeFile(path.join(s.dir, 'small.txt'), 'x');
  await writeFile(path.join(s.dir, 'bin.dat'), Buffer.alloc(5000));
  const input = await s.call('read_file', { path: 'session/big.txt', reason: 'r' });
  expect(input.reason).toBe('r');
  expect(path.dirname(input.path)).toBe(path.join(s.dir, 'kiro'));
  expect(path.extname(input.path)).toBe('.txt');
  expect(readFileSync(input.path, 'utf8')).toContain('短文\n[以上是截短内容，原文件：' + big);
  expect(readFileSync(big, 'utf8')).toHaveLength(5000);
  expect(s.received).toHaveLength(1);
  expect(await s.call('read_file', { path: big, limit: 10 })).toBeUndefined();
  expect(await s.call('read_file', { path: path.join(s.dir, 'small.txt') })).toBeUndefined();
  expect(await s.call('read_file', { path: path.join(s.dir, 'bin.dat') })).toBeUndefined();
  expect(await s.call('read_file', { path: path.join(s.dir, 'missing.txt') })).toBeUndefined();
  expect(s.received).toHaveLength(1);
});

it('安装可重复执行，不动账号目录里的其他钩子', async () => {
  const s = await setup();
  const other = path.join(s.home, 'hooks', 'mine.json');
  await writeFile(other, '{}');
  const file = path.join(s.home, 'hooks', 'cosyee.json');
  const before = readFileSync(file, 'utf8');
  await Promise.all([installHooks(s.home), installHooks(s.home)]);
  expect(readFileSync(file, 'utf8')).toBe(before);
  expect(existsSync(other)).toBe(true);
  expect(readdirSync(path.join(s.home, 'hooks')).sort()).toEqual(['cosyee.json', 'mine.json']);
});
