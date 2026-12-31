import { expect, it, vi } from 'vitest';
import { projectDefinitions, runProject, type ProjectTool } from './projectTools.js';

const signal = new AbortController().signal;
const binding = { sessionId: 'owner', taskId: 7, revision: 3, operationId: 'stable' };
const design = { text: '设计正文\n', wiring: ['列表入口'] };
const verify = { criterion: '显示字段', wiring: '列表入口', file: 'src/view.json', expected: '{"visible":true}', mode: 'json' };

it('项目工具声明必填参数和静态检查边界，不接受额外字段', () => {
  const specs = projectDefinitions();
  expect(specs.map(s => s.name)).toEqual(['hub_commit', 'hub_design', 'hub_verify', 'hub_delegate']);
  for (const [i, args] of [{}, design, verify].entries()) {
    expect(specs[i].inputSchema).toMatchObject({ required: Object.keys(args), additionalProperties: false });
  }
  expect(specs[2].description).toMatch(/文本断言只能证明文件内容.*不验证下游应用/);
});

it('复制设计文档与接线，逐条转交文件断言，仅返回宿主回执', async () => {
  const tool = vi.fn<ProjectTool>().mockResolvedValue({ ref: 'host' });
  const args = structuredClone(design);
  const pending = runProject(tool, { ...binding, name: 'hub_design', args }, signal, () => true);
  args.wiring[0] = 'changed';
  expect(await pending).toEqual({ content: [{ type: 'text', text: '{"ref":"host"}' }] });
  expect(tool.mock.calls[0][0].args).toEqual(design);
  for (const mode of ['equals', 'contains', 'json']) {
    const request = { ...binding, name: 'hub_verify', args: { ...verify, mode } };
    await runProject(tool, request, signal, () => true);
    expect(tool).toHaveBeenLastCalledWith(request, signal, expect.any(Function));
  }
});

it('拒绝伪造上下文、访问器、稀疏接线、越界路径、命令及无效 JSON，校验失败不触达宿主', async () => {
  const tool = vi.fn<ProjectTool>();
  const bad = async (name: string, args: unknown) => {
    await expect(runProject(tool, { ...binding, name, args }, signal, () => true)).rejects.toThrow();
  };
  for (const args of [null, [], Object.create({ taskId: 1 }), { operationId: 'fake' }, { [Symbol()]: 1 }]) await bad('hub_commit', args);
  const job = { role: 'verify', goal: '核对', material: '示例' };
  for (const jobs of [[], [job, job, job, job], [{ ...job, role: 'main' }], [{ ...job, cwd: '.' }], Array(2)]) await bad('hub_delegate', { jobs });
  const get = vi.fn(() => design.text);
  for (const args of [Object.defineProperty({ ...design }, 'text', { get }), { ...design, text: ' ' },
    ...[[], [''], [1], Array(2), ['a', 'a'], Array(129).fill('x')].map(wiring => ({ ...design, wiring }))]) await bad('hub_design', args);
  expect(get).not.toHaveBeenCalled();
  for (const patch of [{ command: 'test' }, { mode: 'exec' }, { expected: 'not json' }, { expected: {} },
    { criterion: '' }, { wiring: [] }, ...['../file', '/root', 'a/../b', 'C:/file', 'a\\b'].map(file => ({ file }))]) {
    await bad('hub_verify', { ...verify, ...patch });
  }
  expect(tool).not.toHaveBeenCalled();
});

it('取消后不启动也不输出迟到结果', async () => {
  const controller = new AbortController();
  const tool = vi.fn<ProjectTool>().mockResolvedValue({ ref: 'late' });
  const run = () => runProject(tool, { ...binding, name: 'hub_commit', args: {} }, controller.signal, () => true);
  const pending = run();
  controller.abort();
  await expect(pending).rejects.toThrow();
  await expect(run()).rejects.toThrow();
  expect(tool).toHaveBeenCalledTimes(1);
});
