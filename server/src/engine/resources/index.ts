// 宿主入口。驱动只引用 mcp.ts 和 tools.ts，不加载目录扫描、策略存储和工具目录。
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  HOST_BLOCKED_TOOLS_BY_ENGINE, isLockedTool, SKILL_MODES, type EngineType, type ResourcePolicy, type ToolPolicy,
} from '@cosyee/shared';
import { baseClaudeHome, claudeJsonPath, cosyeeHome } from '../../paths.js';
import {
  fault, type CosyeeToolSpec, type DriverInventory, type ResolvedSkill, type ResourceRequest, type ResourceResolver,
} from '../contract.js';
import { bridgeId, defaultCosyeeTools, toolCatalog } from './catalog.js';
import { externalServers, mcpInventory, validateMcp } from './external.js';
import { readJson, ResourceWatch } from './files.js';
import { renderer } from './render.js';
import {
  configuredMode, packIds, parsePackSkill, readBody, resolveSkills, scanSkills, seedSkills, type SkillSettings,
} from './skills.js';
import { blockEditForReadOnly, toolAllowed, type EffectiveToolPolicy } from './tools.js';

export { defaultCosyeeTools } from './catalog.js';
export { blockEditForReadOnly, toolAllowed, toolCategory } from './tools.js';

export interface ResourceOptions {
  /** 默认账号传 null；附加账号由宿主按账号解析，不拿 accountId 拼目录。 */
  configDir?: string | ((r: ResourceRequest) => string | null);
  pluginDir?: string;
  skillSettings?: () => SkillSettings;
  /** 动态角色、卡片和 Vault 等实际已注册的工具，使用裸名。 */
  cosyeeTools?: (r: ResourceRequest) => readonly CosyeeToolSpec[];
  /** 由上层组装业务段落，不能含上一次 resolve 的追加结果。 */
  basePrompt?: (r: ResourceRequest) => string | Promise<string>;
  /** 只展开宿主显式提供的 MCP 环境变量。 */
  env?: NodeJS.ProcessEnv;
  /** 解析外部 MCP 裸命令用的宿主完整环境，默认 process.env。 */
  pathEnv?: NodeJS.ProcessEnv;
  policyStore?: Pick<ResourceResolver, 'policy' | 'setPolicy'>;
}

function hash(content: unknown) {
  return createHash('sha256').update(JSON.stringify(content, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
  })).digest('hex');
}

function validate(policy: ResourcePolicy) {
  for (const list of [
    policy.tools?.only, policy.tools?.disable, policy.tools?.disableCategories, policy.mcp?.remove,
    policy.tuning?.deny, policy.tuning?.allow,
  ]) {
    if (list !== undefined && (!Array.isArray(list) || list.some(v => typeof v !== 'string' || !v.trim()))) {
      throw fault('INVALID_ARGUMENT', '工具或 MCP 名单不合法');
    }
  }
  if (Object.values(policy.skills ?? {}).some(mode => !SKILL_MODES.includes(mode))) {
    throw fault('INVALID_ARGUMENT', 'Skill 模式不合法');
  }
  validateMcp(policy.mcp);
}

function toolPolicy(r: ResourceRequest, p: ToolPolicy | undefined) {
  const tools: EffectiveToolPolicy = structuredClone(p ?? {});
  if (r.ephemeral) tools.only ??= [];
  if (tools.disable) tools.disable = tools.disable.filter(id => !isLockedTool(id, r.type));
  const blocked = HOST_BLOCKED_TOOLS_BY_ENGINE[r.type];
  if (blocked?.length) tools.disable = [...new Set([...(tools.disable ?? []), ...blocked])];
  if (r.unattended) {
    tools.unattended = true;
    tools.disableCategories = [...new Set([...(tools.disableCategories ?? []), 'ask', 'plan'])];
  } else delete tools.unattended;
  return tools;
}

function noSkills(r: ResourceRequest) {
  return r.ephemeral && !Object.keys(r.policy?.skills ?? {}).length;
}

export class EngineResourceResolver implements ResourceResolver {
  private readonly policies = new Map<EngineType, ResourcePolicy>();
  private readonly changes = new ResourceWatch();
  private seen?: string[];

  constructor(private readonly options: ResourceOptions = {}) {}

  async policy(type: EngineType) {
    const store = this.options.policyStore;
    return structuredClone((store ? await store.policy(type) : this.policies.get(type)) ?? {});
  }

  async setPolicy(type: EngineType, policy: ResourcePolicy) {
    validate(policy);
    const copy = structuredClone(policy);
    delete copy.readOnly;
    delete copy.tuning;
    if (hash(copy) === hash(await this.policy(type))) return;
    if (this.options.policyStore) await this.options.policyStore.setPolicy(type, copy);
    else this.policies.set(type, copy);
    this.changes.notify({ type });
  }

  watch(cb: Parameters<ResourceResolver['watch']>[0]) {
    return this.changes.watch(cb);
  }

  private async effective(r: ResourceRequest) {
    const base = r.ephemeral ? {} : await this.policy(r.type);
    // 与 mock-engine.mergePolicy 一致，工具、MCP 整块覆盖，Skill 按名称覆盖。
    const mcp = r.policy?.mcp ?? base.mcp ?? {};
    validate(base);
    if (r.policy) validate(r.policy);
    const tools = toolPolicy(r, r.policy?.tools ?? base.tools);
    const readOnly = r.policy?.readOnly === true;
    const rawTuning = r.ephemeral || r.kind !== 'delegate' ? undefined : r.policy?.tuning;
    const tuning = rawTuning && (rawTuning.deny?.length || rawTuning.allow?.length)
      ? { ...(rawTuning.deny?.length ? { deny: [...rawTuning.deny] } : {}),
          ...(rawTuning.allow?.length ? { allow: [...rawTuning.allow] } : {}) }
      : undefined;
    return { tools, mcp, defaults: base.skills, readOnly, tuning };
  }

  private bridge(r: ResourceRequest, policy: Awaited<ReturnType<EngineResourceResolver['effective']>>) {
    if (policy.mcp.remove?.includes('cosyee')) return [];
    const list = (this.options.cosyeeTools ?? defaultCosyeeTools)(r);
    if (blockEditForReadOnly(policy.readOnly, r.type, r.kind)) {
      return list.filter(t => t.category !== 'edit');
    }
    return list;
  }

  private roots(r: ResourceRequest) {
    const config = this.options.configDir;
    const account = typeof config === 'function' ? config(r) : config ?? null;
    return {
      pluginDir: this.options.pluginDir ?? path.join(cosyeeHome(), 'claude-plugin'),
      configDir: account ?? baseClaudeHome(),
      file: claudeJsonPath(account),
    };
  }

  private async account(r: ResourceRequest, file: string) {
    if (noSkills(r)) return {};
    this.changes.track(file);
    return readJson(file);
  }

  private async discover(r: ResourceRequest, roots: ReturnType<EngineResourceResolver['roots']>,
    json: Awaited<ReturnType<typeof readJson>>, defaults: ResourcePolicy['skills'],
    settings = this.options.skillSettings?.() ?? {}) {
    const disk = await scanSkills(r, roots, json, this.changes);
    if (!r.ephemeral && !settings.seen && !this.seen) {
      const names = seedSkills(disk, settings);
      settings.seedSeen?.(names);
      this.seen = names;
    }
    return resolveSkills(disk, { ...settings, seen: settings.seen ?? this.seen }, defaults, r);
  }

  async skills(r: ResourceRequest) {
    const { defaults } = await this.effective(r);
    const roots = this.roots(r);
    const entries = await this.discover(r, roots, await this.account(r, roots.file), defaults);
    return entries.map(s => s.info);
  }

  /** 只允许客户端点名加载手动项，模型通过 Skill 工具只能取 on 项。 */
  async skillContent(r: ResourceRequest, id: string, source: 'user' | 'model') {
    const { defaults } = await this.effective(r);
    if (noSkills(r)) return null;
    const roots = this.roots(r);
    const settings = this.options.skillSettings?.() ?? {};
    const content = async (host: string) => {
      const body = await readBody(host);
      if (body === undefined) return null;
      const render = renderer(r, roots);
      const dir = render.mount(host).replaceAll('\\', '/');
      return { dir, body: render.text(body).replaceAll('${CLAUDE_SKILL_DIR}', () => dir) };
    };
    // 管理包快照不进模型目录。按名读取失败时，沿用 manualSkill 的普通磁盘项回退。
    const pack = parsePackSkill(id);
    if (pack) {
      if (source !== 'user' || configuredMode('cosyee:' + pack.pack, settings, defaults, r) === 'off') return null;
      const hit = await content(path.join(roots.pluginDir, 'packs', pack.pack, pack.sub));
      if (hit) return hit;
    }
    const entries = await this.discover(r, roots, await this.account(r, roots.file), defaults, settings);
    const entry = entries.find(s => s.info.id === id);
    if (!entry || entry.info.mode === 'off' || (source !== 'user' && entry.info.mode !== 'on')) return null;
    return content(entry.dir);
  }

  async tools(r: ResourceRequest, seen: DriverInventory | null) {
    const policy = await this.effective(r);
    return toolCatalog(r.type, policy.tools, this.bridge(r, policy), seen, new Set(policy.mcp.remove));
  }

  async mcp(r: ResourceRequest, seen: DriverInventory | null = null) {
    const policy = await this.effective(r);
    const json = await this.account(r, this.roots(r).file);
    const pathEnv = this.options.pathEnv ?? process.env;
    const external = await externalServers(r, json, policy.mcp, this.options.env ?? {}, this.changes, pathEnv, 'legacy');
    const ids = this.bridge(r, policy).filter(t => toolAllowed(policy.tools, bridgeId(t.name), t.category))
      .map(t => bridgeId(t.name));
    return mcpInventory(external, ids, seen);
  }

  async resolve(r: ResourceRequest) {
    const policy = await this.effective(r);
    const roots = this.roots(r);
    const json = await this.account(r, roots.file);
    const render = renderer(r, roots);
    const settings = noSkills(r) ? {} : this.options.skillSettings?.() ?? {};
    const [entries, external, base] = await Promise.all([
      noSkills(r) ? [] : this.discover(r, roots, json, policy.defaults, settings),
      externalServers(r, json, policy.mcp, this.options.env ?? {}, this.changes, this.options.pathEnv ?? process.env, 'legacy'),
      this.options.basePrompt?.(r),
    ]);
    const skills: ResolvedSkill[] = [];
    const disabledSkills: { id: string; name: string }[] = [];
    const digests: string[] = [];
    for (const { info, dir, digest } of entries) {
      if (info.mode === 'off') {
        disabledSkills.push({ id: info.id, name: info.name });
        continue;
      }
      skills.push({ ...info, mode: info.mode, dir: render.mount(dir),
        description: info.description && render.text(info.description) });
      digests.push(digest);
    }
    const tools = policy.tools;
    const cosyeeTools = this.bridge(r, policy).filter(t => toolAllowed(tools, bridgeId(t.name), t.category));
    const mcp = external.specs.map(render.server);
    const prompt = [base, r.systemPrompt].filter(Boolean).join('\n\n');
    const systemPrompt = render.text(prompt);
    const packs = r.paths ? packIds.filter(p => configuredMode('cosyee:' + p, settings, policy.defaults, r) !== 'off') : [];
    const mounts = await render.finish(prompt, packs);
    const resources = {
      tools, skills, disabledSkills, mcp, cosyeeTools,
      ...(policy.tuning && { tuning: policy.tuning }),
    };
    const revision = hash({ ...resources, readOnly: policy.readOnly, systemPrompt, digests, mounts });
    return { resources: { ...resources, revision }, systemPrompt, mounts };
  }
}

export function createResourceResolver(options?: ResourceOptions) {
  return new EngineResourceResolver(options);
}
