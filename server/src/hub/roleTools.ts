import { agentTools } from '../delegate/mcp.js';
import { assignmentTool } from './assignmentRuntime.js';
import { canImplement } from './rules.js';
import type { CapabilityToolSpec } from '../engine/contract.js';
import type { createRoleReader } from './roleReader.js';
import { readRoleArtifact } from './artifactRegistry.js';
import { HubApi } from './api.js';
import { artifactTransition, type ArtifactRegistry } from './artifacts.js';
import { HubError, type Command, type Role } from './contract.js';

// 宿主从原请求绑定取版本，不能在执行或重试时换成最新版本。每次重新核准主会话。
export interface HubRoleBinding {
  sessionId: string;
  taskId: number;
  revision: number;
  authorizedMain: boolean;
}
export interface HubRoleCall extends HubRoleBinding { operationId: string }
export interface HubRoleDeps extends Omit<ConstructorParameters<typeof HubApi>[0], 'transition'> {
  /** 运行通道由总装注入同库 reader；可替换的接口仅用于隔离夹具。 */
  artifacts: ArtifactRegistry;
  /** 仅由总装显式开放，复用核验所用的本机只读登记库。 */
  artifactReader?: ArtifactRegistry;
  files?: ReturnType<typeof import('./fileTools.js').createFileTools>;
  /** 核对原调用关联的信及收件人；无关联明确返回 null，未知抛错。重放保留原关联。 */
  verifiedLetter(call: Readonly<HubRoleCall>, role: Role): string | null;
}

type Schema = Record<string, unknown>;
const text = (description: string) => ({ type: 'string', minLength: 1, description });
const flag = (description: string) => ({ type: 'boolean', description });
const version = (description: string, minimum = 1) => ({ type: 'integer', minimum, description });
const list = (description: string, items: Schema, minItems = 1) => ({ type: 'array', items, description, minItems });
const fields = (properties: Record<string, Schema>, description: string) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false, description,
});
const artifact = fields({
  ref: text('宿主登记的本任务工件编号，不是路径或网址。'),
  digest: text('登记内容的 SHA-256 十六进制摘要，原样引用。'),
}, '与本次版本对应的已登记材料。');
const readArtifact: CapabilityToolSpec = {
  name: 'hub_read_artifact', category: 'read', inputSchema: artifact,
  description: '用当前任务提案的 artifact 或交付证据的 log 查一件材料。架构师提审或交回前也可用采集回执核对。设计返回正文 content 和接线 wiring；实测返回提交 commit、基线 base、交付版次 version 和可原样放入交付 evidence 数组的一项 evidence。entryObserved 和 covers 只供核对，不写入交付。不返回原始日志。',
};
function artifactArgs(args: unknown) {
  if (args && typeof args === 'object' && !Array.isArray(args) && Reflect.ownKeys(args).length === 2) {
    const ref = Object.getOwnPropertyDescriptor(args, 'ref')?.value;
    const digest = Object.getOwnPropertyDescriptor(args, 'digest')?.value;
    if (nonempty(ref) && ref.length <= 4096 && !ref.includes('\0') && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)) {
      return { ref, digest };
    }
  }
  throw new HubError(400, '请原样提供工件编号和摘要');
}
const wiring = list('按契约逐项列出真实接线。', text('入口、调用与挂载位置、返回路径、旧路径处置及验证方法。'));
const requirement = version('本次基线的需求版本。');
const both: Role[] = ['analyst', 'architect'];
function tool(type: Exclude<Command['type'], 'intent' | 'supplement' | 'decide' | 'deliver'>,
  roles: Role[], description: string, properties: Record<string, Schema>, optional: Record<string, Schema> = {}) {
  const schema = fields(properties, '未标为可选的字段均必填。');
  const spec: CapabilityToolSpec = {
    name: `hub_${type}`, category: 'task', inputSchema: { ...schema, properties: { ...properties, ...optional } },
    description: `${description}仅作用于本次绑定的任务版本，不共享会话上下文。同步返回该操作的落库版本，不代表对方已收到、执行或合并。`,
  };
  return { type, roles, spec, required: schema.required, optional };
}

// 角色通道不持有普通会话的发现范围；只声明参数形状，不授予路由选择权。
const assignmentTools: CapabilityToolSpec[] = agentTools([], { delegate: true, independent: false })
  .filter(spec => assignmentTool(spec.name)).map(({ name, description, inputSchema }) => {
    if (name === 'AgentStart') {
      const { type, description: title, prompt, mode, skills } = inputSchema.properties!;
      inputSchema = { ...inputSchema, properties: { type: text(type.description!), description: title, prompt, mode, skills } };
    }
    return { name, description, inputSchema, category: 'task' };
  });

const tools = [
  tool('baseline', ['analyst'], '登记或修订需求基线，生成待用户确认的意图。', {
    baseline: fields({
      goal: text('按用户原文和已作决定归纳的目标。'),
      criteria: list('互不重复的逐项验收条件。', text('可观察结果和通过条件。')),
      scope: list('需求覆盖的范围与限制。', text('一项涉及的模块、边界或约束。')),
      simpleFix: flag('调研能否证明确为简单修复，不确定填否。'),
      singleModule: flag('影响范围是否已确认仅一个模块。'),
      unchangedContract: flag('能否确认既有接口和契约不变。'),
      rationale: text('给出支持上述判断的调研位置和事实，注明不确定项。'),
    }, '替换整份基线，三项判断全真才可能省去提审。'),
  }, {
    decisionChecks: list('无待复核项时可省略；否则逐项覆盖当前 pendingChecks，不漏不重。用户确认意图前每次重提都要复核。', fields({
      key: text('待复核旧卡的原 key。旧卡已失效，不能沿用旧答。'),
      reason: text('结合修订后的范围说明原问题仍适用或不再适用的依据。'),
      replacement: { type: ['string', 'null'], minLength: 1,
        description: '仍适用先重新提问，填当前 decisions 中同类别新卡的 key，每张只用一次，答案由用户另选；不再适用显式填 null。' },
    }, '一项旧决定的适用性判断，不是用户授权。'), 0),
  }),
  tool('ask', both, '新增一项待用户选择的决定，不代答；已有提案及复审会失效。', {
    decision: fields({
      kind: { ...text('分别表示可感知行为、数据或不可逆操作、明显增费、削减需求、与既有决定冲突。'),
        enum: ['behavior', 'data', 'cost', 'reduction', 'conflict'] },
      question: text('用户尚未明确的一项取舍及背景。'),
      options: list('用户可选的不同方案。', fields({
        id: text('为本题选项分配的唯一标识。'), label: text('展示给用户的选项名。'), effect: text('选中后的具体影响和代价。'),
      }, '一项可独立选择的方案。'), 2),
    }, '只提出问题，不包含答案或卡号。'),
  }),
  tool('expand', both, '报告范围或契约变化，撤销当前基线与复审并交回分析，后续需重新提审。', {
    reason: text('新发现的影响、原判断不再成立的依据和需重新界定的范围。'),
  }),
  tool('propose', ['architect'], '将契约交原分析员复审；重提产生新版本，不沿用旧许可。', { artifact, wiring }),
  tool('review', ['analyst'], '记录契约复审并回告原架构师，区别于最终交付验收。', {
    proposal: fields({ version: version('待审契约版本。'), requirement, artifact, wiring }, '逐字段照录实际审阅的完整提案，含原接线顺序。'),
    pass: flag('需求、依赖和验收映射均有依据填真，缺项填假退回。'),
    reason: text('逐项说明覆盖依据或需修订的缺口。'),
  }),
  tool('submit', ['architect'], '交回技术交付和实测材料供原分析员验收，不产生合并许可。', {
    delivery: fields({
      version: version('本任务累计交回次数 submission 加一，退修也递增。'), requirement,
      contract: version('当前契约版本，未提审的简单路径为零。', 0),
      commit: text('宿主登记的本次任务提交。'), base: text('此次验证所针对的目标基线提交。'),
      summary: text('交付内容、实际效果及限制。'),
      evidence: list('每条基线验收条件恰好一项。', fields({
        criterion: text('原样引用基线中的验收条件。'), wiring: text('该点实际入口到可观察结果的接线位置。'),
        environment: text('登记的实测环境。'), method: text('可复现的执行方法，未测注明原因。'),
        result: { ...text('按实际记录填通过、失败或未测，缺入口证据不能报通过。'), enum: ['pass', 'fail', 'untested'] },
        log: artifact,
      }, '本次提交对应的实测记录；材料未核实可能被拒。')),
      risks: list('剩余风险，无则空数组。', text('风险、未测范围及影响。'), 0),
      choices: list('已作技术选择，无则空数组。', text('选择及理由，不代用户决定。'), 0),
    }, '完整交付，不是增量补丁。'),
  }),
  tool('accept', ['analyst'], '记录交付验收；通过生成用户交付卡，退修回原架构师。', {
    version: version('本次实际验收的交付版本，不是契约版本。'),
    pass: flag('逐点证据适用且达标填真；只有单测未证明实际接线、失败或未测填假。'),
    reason: text('逐点引用证据；退修列出未满足条件、复现线索或缺失材料。'),
  }),
];

function nonempty(value: unknown): value is string { return typeof value === 'string' && !!value.trim(); }
function deny(): never { throw new HubError(403, '当前会话无权执行该管家操作'); }

export function createHubRoleTools(deps: HubRoleDeps, reader?: ReturnType<typeof createRoleReader>) {
  // 核验置于 API 的重放和版本检查之后、事务提交之前，重放不重新读取已失效的工件。
  const { artifacts } = deps;
  if (typeof artifacts?.snapshot !== 'function' || typeof deps.verifiedLetter !== 'function') {
    throw new HubError(503, '缺少管家工件或来信核验端口');
  }
  const api = new HubApi({ ...deps, transition: artifactTransition(artifacts) });
  function owner(binding: HubRoleBinding) {
    if (binding.authorizedMain !== true || !nonempty(binding.sessionId) || !Number.isSafeInteger(binding.taskId)
      || binding.taskId < 1 || !Number.isSafeInteger(binding.revision) || binding.revision < 1) return;
    const task = deps.store.bySession(binding.sessionId);
    if (!task || task.id !== binding.taskId || deps.workspaceAllowed(task.workspaceId) !== true) return;
    const { analyst, architect } = task.owners;
    if (!nonempty(analyst) || !nonempty(architect) || analyst === architect) return;
    const role = both.find(r => task.owners[r] === binding.sessionId);
    if (role) return { role, task };
  }
  return {
    definitions(binding: HubRoleBinding, assignments = false): CapabilityToolSpec[] {
      const found = owner(binding);
      if (!found || found.task.revision !== binding.revision || ['merging', 'merged', 'abandoned'].includes(found.task.phase)) return [];
      const specs = tools.filter(t => t.roles.includes(found.role)).map(t => structuredClone(t.spec));
      if (assignments && canImplement(found.task, { role: found.role, sessionId: binding.sessionId })) {
        specs.push(...structuredClone(assignmentTools));
      }
      if (reader) specs.push(structuredClone(reader.spec));
      if (deps.artifactReader) specs.push(structuredClone(readArtifact));
      if (deps.files) specs.push(...deps.files.definitions(found.task, binding.sessionId));
      return specs;
    },
    execute(call: HubRoleCall, name: string, args: unknown, current?: () => boolean) {
      try {
        const found = owner(call);
        if (!found || !nonempty(call.operationId)) return deny();
        if (deps.files && current && (name === 'hub_read_file' || name === 'hub_replace_file')) {
          if (found.task.revision !== call.revision) return deny();
          deps.verifiedLetter(call, found.role);
          return deps.files.execute(call, name, args, current);
        }
        if (deps.artifactReader && name === readArtifact.name) {
          if (found.task.revision !== call.revision || ['merging', 'merged', 'abandoned'].includes(found.task.phase)) return deny();
          deps.verifiedLetter(call, found.role);
          const result = readRoleArtifact(deps.artifactReader, found.task, found.role, artifactArgs(args));
          if (current && !current()) return deny();
          return result;
        }
        if (reader && name === reader.spec.name) {
          if (['merging', 'merged', 'abandoned'].includes(found.task.phase)) return deny();
          deps.verifiedLetter(call, found.role);
          return reader.read(call, args);
        }
        const entry = tools.find(t => t.spec.name === name);
        if (!entry || !entry.roles.includes(found.role)) return deny();
        if (!args || typeof args !== 'object' || Object.getPrototypeOf(args) !== Object.prototype
          || !entry.required.every(k => Object.hasOwn(args, k))
          || Object.keys(args).some(k => !entry.required.includes(k) && !Object.hasOwn(entry.optional, k))) {
          throw new HubError(400, '管家工具参数与定义不符');
        }
        const command = { ...args, type: entry.type } as Command;
        const letter = deps.verifiedLetter(call, found.role);
        if (letter !== null && !nonempty(letter)) throw new HubError(503, '未核实原信');
        const saved = api.submit(call.sessionId, call.operationId, call.taskId, call.revision, command, letter ?? undefined);
        return { status: 'recorded' as const, taskId: saved.id, revision: saved.revision };
      } catch (error) {
        const status = error instanceof HubError ? error.status : 503;
        throw new HubError(status, {
          400: '按定义核对必填字段和交接材料', 403: '请核对当前会话、任务归属和授权',
          409: '操作、版本或证据不符，请核对最新任务与登记记录', 503: '暂无法核实结果，由宿主按原操作号对账',
        }[status]);
      }
    },
  };
}
