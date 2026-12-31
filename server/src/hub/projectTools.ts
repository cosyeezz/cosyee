import type { CosyeeToolResult, CapabilityToolSpec } from '../engine/contract.js';

export type ProjectTool = (request: {
  name: string; args: unknown; operationId: string; sessionId: string; taskId: number; revision: number;
}, signal: AbortSignal, current: () => boolean) => Promise<unknown>;

const modes = ['equals', 'contains', 'json'];
const maxText = 256 * 1024;
const maxItems = 128;
const maxLabel = 4096;

export function projectDefinitions(): CapabilityToolSpec[] {
  const string = (description: string, maxLength = maxLabel) => ({ type: 'string', minLength: 1, maxLength, description });
  function spec(name: string, description: string, properties: Record<string, unknown>): CapabilityToolSpec {
    return { name, category: 'task', description, inputSchema: {
      type: 'object', additionalProperties: false, properties, required: Object.keys(properties),
    } };
  }
  return [
    spec('hub_commit', '由宿主提交当前任务工作树的改动。提交不等于验收或合并。', {}),
    spec('hub_design', '直接登记不可变设计文档，提交契约时原样引用宿主回执。登记不代表复审通过。', {
      text: string('完整设计正文，不是文档路径。', maxText),
      wiring: { type: 'array', minItems: 1, maxItems, uniqueItems: true, description: '按验收条件分组，每条描述该条件从真实入口到结果的完整接线。一个验收条件只对应一项。', items: string('一个接线点。') },
    }),
    spec('hub_verify', '每次由宿主对一个获准文件检查一条验收条件。文本断言只能证明文件内容；json 通过 Node 实际导入 .json 入口，不验证下游应用。成功后用 hub_read_artifact 读取交付证据。', {
      criterion: string('本条对应的验收点。'), wiring: string('有获审设计时，原样复制相应 wiring 条目；否则描述检查路径。'),
      file: string('任务工作树内获准的相对文件路径，用 / 分隔。'),
      expected: string('预期文本；json 模式传合法 JSON 字符串。', maxText),
      mode: { type: 'string', enum: [...modes], description: 'equals 全文相等，contains 包含文本，json 比较实际导入的 JSON 值。' },
    }),
    spec('hub_delegate', '实施期间按需请独立子代理调研、建议实现或核对材料。每批最多三个并行，等待回执。子代理无工具，不执行测试或写入；只给必要的非敏感资料，结果由你核实和接线。', {
      jobs: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'object', additionalProperties: false,
        required: ['role', 'goal', 'material'], properties: { role: { type: 'string', enum: ['research','implement','verify'] },
          goal: string('独立子任务与返回要求。'), material: string('仅本任务必要的非敏感片段。', 16000) } } },
    }),
  ];
}

function field(value: object, key: string) {
  const field = Object.getOwnPropertyDescriptor(value, key);
  if (!field?.enumerable || !('value' in field)) throw new Error();
  return field.value as unknown;
}
function text(value: unknown, max = maxLabel) {
  if (typeof value !== 'string' || value.length > max || !value.trim() || value.includes('\0')) throw new Error();
  return value;
}

// 只把校验过的自有数据复制给端口，不跨等待保留驱动传入的对象或访问器。
function checked(name: string, args: unknown) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(args))) throw new Error();
  const count = Reflect.ownKeys(args).length;
  if (name === 'hub_commit' && !count) return {};
  if (name === 'hub_delegate' && count === 1) {
    const jobs = field(args, 'jobs');
    if (!Array.isArray(jobs) || !jobs.length || jobs.length > 3 || Reflect.ownKeys(jobs).length !== jobs.length + 1) throw new Error();
    return { jobs: Array.from({ length: jobs.length }, (_, i) => {
      const job = field(jobs, String(i));
      if (!job || typeof job !== 'object' || Array.isArray(job) || Reflect.ownKeys(job).length !== 3) throw new Error();
      const role = text(field(job, 'role'));
      if (!['research','implement','verify'].includes(role)) throw new Error();
      return { role, goal: text(field(job, 'goal')), material: text(field(job, 'material'), 16000) };
    }) };
  }
  if (name === 'hub_design' && count === 2) {
    const body = text(field(args, 'text'), maxText);
    const items = field(args, 'wiring');
    if (Buffer.byteLength(body) > maxText || !Array.isArray(items) || !items.length || items.length > maxItems
      || Reflect.ownKeys(items).length !== items.length + 1) throw new Error();
    const wiring = Array.from({ length: items.length }, (_, i) => text(field(items, String(i))));
    if (new Set(wiring).size !== wiring.length) throw new Error();
    return { text: body, wiring };
  }
  if (name === 'hub_verify' && count === 5) {
    const criterion = text(field(args, 'criterion')), wiring = text(field(args, 'wiring'));
    const file = text(field(args, 'file')), mode = text(field(args, 'mode'));
    const expected = text(field(args, 'expected'), maxText);
    if (!modes.includes(mode) || /[\\:\x00-\x1f]/.test(file)
      || file.split('/').some(part => !part || part !== part.trim() || part.endsWith('.'))) throw new Error();
    if (mode === 'json') JSON.parse(expected);
    return { criterion, wiring, file, expected, mode };
  }
  throw new Error();
}

export async function runProject(tool: ProjectTool, request: Parameters<ProjectTool>[0],
  signal: AbortSignal, current: () => boolean): Promise<CosyeeToolResult> {
  const args = checked(request.name, request.args);
  if (signal.aborted || !current()) throw new Error();
  const receipt = await tool({ ...request, args }, signal, current);
  if (signal.aborted || !current()) throw new Error();
  const output = JSON.stringify(receipt);
  if (output === undefined || signal.aborted || !current()) throw new Error();
  return { content: [{ type: 'text', text: output }] };
}
