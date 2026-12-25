import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import type { Json } from '../acp/rpc.js';
import { resultHook } from './hook.js';
import { pipeServer, run, type Answer } from './pipe.fixture.js';

async function setup(answer: Answer = () => '短') {
  const server = await pipeServer(answer);
  onTestFinished(server.close);
  const settings = await resultHook(server.dir, server.address);
  let event: string | undefined;
  const call = async (input: Json) => {
    const { code, stdout } = await run(process.execPath, [path.join(server.dir, 'cosyee.tool-result.mjs')], JSON.stringify(input));
    expect(code).toBe(0);
    const output = stdout && JSON.parse(stdout).hookSpecificOutput;
    event = output && output.hookEventName;
    return output && output.updatedToolOutput;
  };
  return { ...server, settings, call, event: () => event };
}
const bash = (tool_response: Json) => ({ tool_name: 'Bash', tool_use_id: 'call-1', tool_response });

it('命令结果换成截短版，补回退出码和信号；失败时用完整输出而不是 500 字预览', async () => {
  const s = await setup();
  expect(await s.call(bash({ stdout: '输出', stderr: '警告', exitCode: 0 }))).toBe('短\nExit Code: 0');
  expect(await s.call(bash({ stdout: '输出', stderr: '错误', exitCode: 7, is_error: true, error: '预览' }))).toBe('短\nExit Code: 7');
  expect(await s.call(bash({ stdout: '输出', exitCode: null, signal: 'SIGTERM', is_error: true }))).toBe('短\nSignal: SIGTERM');
  expect(s.received).toEqual([
    { toolName: 'Bash', toolUseId: 'call-1', text: '输出\n警告', exitCode: 0, isError: false },
    { toolName: 'Bash', toolUseId: 'call-1', text: '输出\n错误', exitCode: 7, isError: true },
    { toolName: 'Bash', toolUseId: 'call-1', text: '输出', isError: true },
  ]);
});

it('工具抛错走失败钩子，同样截短并保留退出码和错误标记', async () => {
  const s = await setup();
  const failed = { hook_event_name: 'PostToolUseFailure', tool_use_id: 'call-1' };
  expect(await s.call({ ...failed, tool_name: 'Bash', error: '标准输出\nExit Code: 3' })).toBe('短\nExit Code: 3');
  expect(s.event()).toBe('PostToolUseFailure');
  expect(await s.call({ ...failed, tool_name: 'Read', error: '文件不存在' })).toBe('短');
  expect(s.received).toEqual([
    { toolName: 'Bash', toolUseId: 'call-1', text: '标准输出\nExit Code: 3', exitCode: 3, isError: true },
    { toolName: 'Read', toolUseId: 'call-1', text: '文件不存在', isError: true },
  ]);
  expect(s.settings.PostToolUseFailure).toEqual(s.settings.PostToolUse);
});

it('截短版已带退出码时不重复补', async () => {
  const s = await setup(() => '短\nExit Code: 3');
  expect(await s.call(bash({ stdout: '输出', exitCode: 3 }))).toBe('短\nExit Code: 3');
});

it('读文件是字符串、外部工具是文字块数组，都能截短', async () => {
  const s = await setup();
  expect(await s.call({ tool_name: 'Read', tool_response: '内容' })).toBe('短');
  expect(await s.call({ tool_name: 'mcp__demo__big', tool_response: [{ type: 'text', text: '甲' }, { type: 'text', text: '乙' }] })).toBe('短');
  expect(await s.call({ tool_name: 'Grep', tool_response: ['a.ts:1', 'b.ts:2'] })).toBe('短');
  expect(s.received.map(p => p.text)).toEqual(['内容', '甲\n乙', 'a.ts:1\nb.ts:2']);
});

it('Cosyee 自带工具、含图片的结果和看不懂的结果不发给宿主', async () => {
  const s = await setup();
  for (const input of [
    { tool_name: 'mcp__cosyee__Read', tool_response: '内容' },
    { tool_name: 'mcp__demo__shot', tool_response: [{ type: 'text', text: '甲' }, { type: 'image', data: 'x' }] },
    { tool_name: 'Grep', tool_response: { files: [] } },
    { tool_name: 'Read' },
  ]) expect(await s.call(input)).toBe('');
  expect(s.received).toEqual([]);
});

it('CLI 已经存成文件的结果带上文件位置', async () => {
  const s = await setup(() => null);
  const stdout = '<persisted-output>\nOutput too large. Full output saved to: C:/data/out.txt\n\nPreview\n</persisted-output>';
  expect(await s.call(bash({ stdout, exitCode: 0 }))).toBe('');
  expect(s.received[0].storedPath).toBe('C:/data/out.txt');
});

it.each(['BAD', 'CLOSE', null, undefined, { bad: 1 }])('宿主回复 %s 时不输出，保留原结果', async reply => {
  const s = await setup(() => reply);
  expect(await s.call(bash({ stdout: '输出', exitCode: 0 }))).toBe('');
}, 10_000);

it('钩子只匹配内层工具名，不匹配 DeferExecuteTool', async () => {
  const { settings } = await setup();
  const matcher = new RegExp(settings.PostToolUse[0].matcher);
  expect(['Bash', 'Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'mcp__demo__big'].every(n => matcher.test(n))).toBe(true);
  expect(['DeferExecuteTool', 'Write', 'BashOutput'].some(n => matcher.test(n))).toBe(false);
});

it('桌面打包版 execPath 为 Cosyee.exe 时，resultHook 写出 PATH 中的 node', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cosyee-cb-nodebin-'));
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
    const settings = await resultHook(root, '\\\\.\\pipe\\cosyee-test');
    const cmd = settings.PostToolUse[0].hooks[0].command;
    expect(cmd.startsWith(`"${fakeNode.replaceAll('\\', '/')}" `)).toBe(true);
    expect(cmd).not.toContain('Cosyee.exe');
  } finally {
    Object.defineProperty(process, 'execPath', { value: origExecPath, configurable: true });
    if (origPath === undefined) delete process.env.PATH; else process.env.PATH = origPath;
    if (origPathWin === undefined) delete process.env.Path; else process.env.Path = origPathWin;
  }
});
