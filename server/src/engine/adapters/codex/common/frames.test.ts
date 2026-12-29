import { expect, it } from 'vitest';
import { CcShaper, ccTool, nativeToolName } from './frames.js';

it.each([undefined, NaN, Infinity, -1, 0, 97])('压缩帧只保留实测压前值 %s', contextUsed => {
  for (const start of [false, true]) {
    const frames = new CcShaper({ source: 'codex', sessionId: 's', cwd: '.', model: 'm' });
    const usage = (value: number) => frames.push({ type: 'usage', input: 0, output: 0, cacheRead: 0,
      cacheWrite: 0, contextUsed: value, contextWindow: 100 });
    if (contextUsed !== undefined) usage(contextUsed);
    if (start) { frames.push({ type: 'compactStart' }); usage(7); }
    const boundary = frames.push({ type: 'compactEnd' }).find(f => f.subtype === 'compact_boundary');
    const expected = contextUsed === 0 || contextUsed === 97 ? contextUsed : undefined;
    expect(boundary!.compact_metadata.pre_tokens).toBe(expected);
  }
});

it.each([
  ['commandExecution', { command: 'ls', shell: 'PowerShell' }, 'PowerShell', { command: 'ls' }, 'exec_command'],
  ['commandExecution', { command: 'ls' }, 'Bash', { command: 'ls' }, 'exec_command'],
  ['fileChange', { file_path: 'a', content: 'x' }, 'Write', { file_path: 'a', content: 'x' }, 'apply_patch'],
  ['webSearch', { url: 'https://a.test' }, 'WebFetch', { url: 'https://a.test' }, 'web_search'],
  ['imageView', { path: 'a.png' }, 'view_image', { file_path: 'a.png' }, 'view_image'],
  ['futureTool', { x: 1 }, 'futureTool', { x: 1 }, 'futureTool'],
] as const)('Codex 的 %s 换成统一名称和参数，并保留原生工具名', (name, input, shown, args, raw) => {
  expect(ccTool('codex', name, { ...input })).toEqual({ name: shown, input: args });
  expect(nativeToolName('codex', name)).toBe(raw);
});

it.each(['mcp__cosyee__delegate', 'mcp_cosyee_delegate', 'mcp_cosyee_mcp__cosyee__delegate', 'cosyee.delegate'])(
  'Cosyee 桥工具 %s 去掉重复前缀，不当成外部工具', name => {
    expect(ccTool('agy', name, { task: 1 })).toEqual({ name: 'mcp__cosyee__delegate', input: { task: 1 } });
    expect(nativeToolName('agy', name)).toBe('mcp__cosyee__delegate');
  },
);

it('计划和提问工具带前缀时还原裸名，外部 MCP 保持原样', () => {
  expect(ccTool('codex', 'mcp__cosyee__ExitPlanMode', {}).name).toBe('ExitPlanMode');
  expect(ccTool('codex', 'mcp__docs__find', { q: 1 })).toEqual({ name: 'mcp__docs__find', input: { q: 1 } });
  expect(nativeToolName('codex', 'mcp__docs__find')).toBe('mcp__docs__find');
});

it('Agy 读文件的各种路径写法统一成 file_path，行号范围换成起点和行数', () => {
  for (const key of ['AbsolutePath', 'TargetFile', 'FilePath', 'Path', 'path']) {
    expect(ccTool('agy', 'view_file', { [key]: 'a.ts', StartLine: 3, EndLine: 7 }))
      .toEqual({ name: 'Read', input: { file_path: 'a.ts', offset: 3, limit: 5 } });
  }
});
