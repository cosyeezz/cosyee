import { expect, it } from 'vitest';
import { shapeInput } from './hooks.js';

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
