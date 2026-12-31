import type { CapabilityToolSpec } from '../engine/contract.js';
import { HubError } from './contract.js';
import { readHubRoleContext, type RoleContextDeps } from './roleContext.js';
import type { HubRoleBinding } from './roleTools.js';

const defaults = { offset: 0, limit: 8 };
const maxLimit = 16;
function invalid(): never { throw new HubError(400, '只接受有效的 offset 和 limit 分页参数'); }
function pagination(args: unknown) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) invalid();
  const prototype = Object.getPrototypeOf(args);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const page = { ...defaults };
  for (const key of Reflect.ownKeys(args)) {
    if (key !== 'offset' && key !== 'limit') invalid();
    const field = Object.getOwnPropertyDescriptor(args, key);
    if (!field?.enumerable || !Number.isSafeInteger(field.value)) invalid();
    page[key] = field.value;
  }
  if (page.offset < 0 || page.limit < 1 || page.limit > maxLimit) invalid();
  return page;
}

/** 宿主只读入口，不接受模型提供的会话、任务、工作空间或信件关联。 */
export function createRoleReader(deps: RoleContextDeps) {
  const spec: CapabilityToolSpec = {
    name: 'hub_context', category: 'read',
    description: '读取绑定版本的基线、决定、意图和交付卡号。复审前核对 proposal，验收前对照已审契约 reviewed 和交付 delivery；用 artifact 或 evidence[].log 中的 ref、digest 查登记材料。分析员另见待复核旧卡与原问答，架构师另见带版本的复审和验收反馈。旧答和历史结论不代表当前授权。不修改任务、不结信。仅 nextOffset 为 null 才读完，空反馈页也可能有后页。',
    inputSchema: {
      type: 'object', additionalProperties: false, required: [],
      properties: {
        offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: defaults.offset,
          description: '省略从首页开始；续页原样使用同一授权、同一任务版本上页的 nextOffset。游标失效须从首页重读，不按条数推算。' },
        limit: { type: 'integer', minimum: 1, maximum: maxLimit, default: defaults.limit,
          description: '每组的页长。历史反馈按扫描的任务版本数计，返回条数可能更少。单页过大时可减小。' },
      },
    },
  };
  function read(binding: HubRoleBinding, args: unknown): ReturnType<typeof readHubRoleContext> {
    if (binding?.authorizedMain !== true || typeof binding.sessionId !== 'string' || !binding.sessionId.trim()) {
      throw new HubError(403, '当前会话无权读取该任务');
    }
    const page = pagination(args);
    let workspaceId: string | undefined;
    try {
      workspaceId = deps.store.bySession(binding.sessionId)?.workspaceId;
    } catch {
      throw new HubError(503, '暂时无法核实任务归属');
    }
    if (!workspaceId) throw new HubError(403, '当前会话无权读取该任务');
    // 不用最新任务覆盖原绑定版本。上下文入口独立复核当前负责人、版本和工作空间授权。
    return readHubRoleContext(deps, { ...binding, workspaceId }, page);
  }
  return { spec, read };
}
