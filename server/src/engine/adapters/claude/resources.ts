import fs from 'node:fs/promises';
import path from 'node:path';
import { renderSkillBlock, skillMentions, stripSkillBlock, SKILL_BODY_MAX, TASK_SKILL_NOTE, type MentionedSkill } from '../../shared/skillMention.js';
import { agentToolInScope, effectivePolicy, toolAllowed } from '../../resources/tools.js';
import { canonicalCosyeeToolName, isLockedTool, type EngineMcpInfo, type ToolCategory } from '@cosyee/shared';
import { resolvedTools, fault, type DriverInventory, type DriverMessage, type DriverStart, type HostServices } from '../../contract.js';

import { invokeCapability } from '../../resources/invocation.js';

export type Json = Record<string, any>;

const categories: Record<string, string[]> = {
  read: ['Read', 'Glob', 'Grep', 'LS', 'LSP', 'NotebookRead'],
  edit: ['Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'ApplyPatch'],
  shell: ['Bash', 'PowerShell', 'BashOutput', 'KillShell'],
  ask: ['AskUserQuestion'],
  agent: ['Agent', 'Task', 'SendMessage', 'TeamCreate', 'TeamDelete'],
  web: ['WebSearch', 'WebFetch'],
  task: ['TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop', 'TaskOutput', 'Monitor'],
};
const builtin = new Map(Object.entries(categories).flatMap(([category, names]) => names.map(n => [n, category] as const)));
export const toolId = (server: string, name: string) => 'mcp__' + server.replace(/[^a-zA-Z0-9_-]/g, '_') + '__' + name;

export function policy(spec: DriverStart) {
  const sessionSpec = spec.spec;
  const unattended = !sessionSpec.policy.interactive;
  const { tools, mcp } = spec.resources;
  const only = tools.only && new Set(tools.only);
  const current = effectivePolicy(tools, unattended);
  const disabled = new Set(tools.disable?.map(canonicalCosyeeToolName));
  const blocked = new Set(tools.disableCategories);
  if (unattended) {
    blocked.add('ask');
  }
  const sdk = new Map(resolvedTools(spec.resources).filter(t => agentToolInScope(sessionSpec, t.name)).map(t => [toolId('cosyee', t.name), t]));
  const external = mcp.map(m => toolId(m.name, ''));
  const category = (id: string): ToolCategory => sdk.get(id)?.category ?? builtin.get(id) ??
    builtin.get(id.replace(/^mcp__.+?__/, '')) ?? 'other';
  // 锁定只防用户误关核心工具；按属性决定是否生效。
  const locked = (id: string) => sessionSpec.policy.lockCoreTools && isLockedTool(id, 'claude');
  const allows = (id: string) => {
    if (typeof id !== 'string' || /^(?:mcp__cosyee__)?(?:Enter|Exit)PlanMode$/.test(id)) return false;
    if (!agentToolInScope(sessionSpec, id) || !toolAllowed(current, id, category(id), locked(id))) return false;
    if (id.startsWith('mcp__cosyee__')) return sdk.has(id);
    return !id.startsWith('mcp__') || external.some(prefix => id.startsWith(prefix));
  };
  for (const id of [...disabled]) if (locked(id)) disabled.delete(id);
  disabled.add('EnterPlanMode');
  disabled.add('ExitPlanMode');
  for (const name of builtin.keys()) if (!allows(name)) disabled.add(name);
  const defs = [...sdk].filter(([id]) => allows(id)).map(([, { name, description, inputSchema }]) => ({
    name, description, inputSchema,
  }));
  const servers: Record<string, unknown> = Object.create(null);
  const ids = new Set([toolId('cosyee', '')]);
  for (const { name, transport, ...config } of mcp) {
    const key = toolId(name, '');
    if (!name || ids.has(key)) throw fault('INVALID_ARGUMENT', 'MCP 服务名冲突');
    ids.add(key);
    if (blocked.has('other') || (only && ![...only].some(t => t.startsWith(key) && allows(t)))) continue;
    servers[name] = { type: transport, ...config };
  }
  if (defs.length) servers.cosyee = { type: 'sdk', name: 'cosyee' };
  for (const id of [...disabled, ...only ?? []]) {
    if (!id || /^-|[,\r\n\0]/.test(id)) throw fault('INVALID_ARGUMENT', '无效的 Claude 工具名');
  }
  const args = ['--strict-mcp-config'];
  if (only) args.push('--tools', [...only].filter(t => !t.startsWith('mcp__') && allows(t)).join(','));
  if (disabled.size) args.push('--disallowedTools', [...disabled].join(','));
  return { resources: spec.resources, allows, category, defs, servers, args, deny: [...disabled] };
}

export type Policy = ReturnType<typeof policy>;

/** 上下文里的工具才算可见。mcp_status 仅用于连接状态和目录。 */
export function inventory(raw: Json, status: Json, current: Policy, initTools?: string[]): DriverInventory {
  const names = new Set<string>();
  const mcp: EngineMcpInfo[] = [];
  for (const server of status.mcpServers ?? []) {
    const name = server.name;
    if (typeof name !== 'string') continue;
    const state = server.status === 'pending' ? 'connecting' : server.status;
    const toolIds = (server.tools ?? []).flatMap((tool: Json) => {
      if (typeof tool?.name !== 'string') return [];
      return [tool.name.startsWith('mcp__') ? tool.name : toolId(name, tool.name)];
    });
    mcp.push({
      name, toolIds, source: name === 'cosyee' ? 'cosyee' : server.scope === 'project' ? 'project' :
        server.scope === 'user' ? 'user' : 'session',
      state: ['connected', 'connecting', 'failed', 'disabled', 'needs-auth'].includes(state) ? state : 'unknown',
    });
  }
  const byId = new Map(mcp.flatMap(server => server.toolIds.map(id => [id, server.name] as const)));
  for (const list of [raw.systemTools ?? initTools, raw.deferredBuiltinTools, raw.mcpTools]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const name = typeof item === 'string' ? item : item?.name;
      if (typeof name === 'string') names.add(name);
    }
  }
  return {
    mcp,
    tools: [...names].map(id => {
      const server = byId.get(id) ?? /^mcp__(.+?)__/.exec(id)?.[1];
      return { id, name: id, category: current.category(id), visible: true, server,
        source: server === 'cosyee' ? 'cosyee' : server ? 'mcp' : 'builtin' };
    }),
  };
}

export async function sdkRequest(host: HostServices, msg: Json, current: Policy,
  call: { sessionId: string; turnId?: string; toolUseId?: string; subagent?: boolean },
  signal: AbortSignal, boot = current.defs) {
  if (msg.id == null) return undefined;
  const base = { jsonrpc: '2.0', id: msg.id };
  switch (msg.method) {
    case 'initialize':
      return { ...base, result: { protocolVersion: msg.params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} }, serverInfo: { name: 'cosyee', version: '1' } } };
    case 'ping': return { ...base, result: {} };
    case 'tools/list': return { ...base, result: { tools: boot } };
    case 'tools/call': {
      const name = msg.params?.name;
      if (!boot.some(tool => tool.name === name) || !current.allows(toolId('cosyee', name))) break;
      try {
        const result = await invokeCapability(current.resources, host, { ...call, name, args: msg.params.arguments ?? {} }, { signal }, msg.id);
        return { ...base, result: { ...result, content: result.content.map(c => c.type === 'text' ? c :
          { type: c.type, data: c.data, mimeType: c.mediaType }) } };
      } catch {
        return { ...base, error: { code: -32603, message: '宿主工具调用失败' } };
      }
    }
  }
  return { ...base, error: { code: -32601, message: '未提供该工具或方法' } };
}

// 关闭 CLI 自主发现，避免项目和账号里的同名 Skill 绕过会话策略。
export function promptText(spec: DriverStart): string {
  const visible = spec.resources.skills.filter(s => s.mode === 'on');
  if (!visible.length) return spec.systemPrompt;
  // 原生斜杠发现已关闭，只有实际下发的宿主工具才能按公开名称调用。
  if (resolvedTools(spec.resources).some(t => t.name === 'Skill') && policy(spec).defs.some(t => t.name === 'Skill')) {
    return [spec.systemPrompt, '可用 Skill，使用前请调用 mcp__cosyee__Skill，skill 参数为下列公开名称。',
      ...visible.map(s => 'Skill: ' + s.name + '\n' + (s.description ?? '')),
    ].join('\n');
  }
  return [spec.systemPrompt, '可用 Skill，使用前请读取对应的 SKILL.md。',
    ...visible.map(s => 'Skill: ' + s.name + '\n' + (s.description ?? '') + '\n' + path.join(s.dir, 'SKILL.md')),
  ].join('\n');
}

// 保留读盘字节上限；超过预算时交由共享渲染器生成未加载提示，不读大文件。
const READ_BUDGET = SKILL_BODY_MAX;
const overBudget = ' '.repeat(READ_BUDGET + 1);

async function expand(text: string, spec: DriverStart, seen: Set<string>) {
  const original = stripSkillBlock(text);
  if (original !== text) {
    for (const match of text.matchAll(/^Skill(?: unavailable)?: (\S+)/gm)) seen.add(match[1]);
  }
  const mentions = new Set(skillMentions(original, true));
  if (!mentions.size) return text;
  const bodies: MentionedSkill[] = [];
  let budget = READ_BUDGET;
  for (const skill of spec.resources.skills) {
    if (!mentions.has(skill.name) || seen.has(skill.name)) continue;
    seen.add(skill.name);
    const file = path.join(skill.dir, 'SKILL.md');
    let body: string;
    try {
      const size = (await fs.stat(file)).size;
      body = size > budget ? overBudget :
        (await fs.readFile(file, 'utf8')).replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
      if (size <= budget) budget -= size;
    } catch {
      throw fault('ENGINE_UNAVAILABLE', '无法读取被点名的 Skill');
    }
    bodies.push({ name: skill.name, dir: skill.dir, body });
  }
  if (!bodies.length) return text;
  return text + '\n\n' + renderSkillBlock(bodies, TASK_SKILL_NOTE);
}

export async function userFrame(messages: DriverMessage[], spec: DriverStart, images: boolean) {
  const content: Json[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === 'text') {
        content.push({ type: 'text', text: message.source === 'user' ? await expand(part.text, spec, seen) : part.text });
        continue;
      }
      if (part.type === 'image') {
        if (!images) throw fault('UNSUPPORTED', '当前模型不支持图片');
        if (part.data) {
          if (!/^image\/(png|jpeg|gif|webp)$/.test(part.mediaType ?? '') ||
              part.data.length > 7_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(part.data)) {
            throw fault('INVALID_ARGUMENT', '图片格式不支持或超过大小限制');
          }
          content.push({ type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } });
          continue;
        }
      }
      if (!part.path || /["\r\n]/.test(part.path)) throw fault('INVALID_ARGUMENT', '无效的附件路径');
      content.push({ type: 'text', text: '@"' + part.path + '"' });
    }
  }
  if (!content.length) throw fault('INVALID_ARGUMENT', '消息不能为空');
  return { type: 'user', uuid: messages[0].messageId, message: { role: 'user', content } };
}
