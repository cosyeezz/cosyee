import path from 'node:path';
import type { EngineMcpInfo, McpServerSpec, ResourcePolicy } from '@cosyee/shared';
import { pathKey } from '../../paths.js';
import { fault, type DriverInventory, type ResourceRequest } from '../contract.js';
import { resolveMcpCommand } from './command.js';
import { object, readJson, type Json, type ResourceWatch } from './files.js';

type Mcp = NonNullable<ResourcePolicy['mcp']>;
type Source = EngineMcpInfo['source'];

function parse(name: string, raw: unknown, env: NodeJS.ProcessEnv, guest: boolean): McpServerSpec | undefined {
  const v = object(raw);
  const type = v.type ?? v.transport;
  const expand = (s: string) => s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (original, key: string, fallback?: string) => env[key] || (fallback ?? original));
  const strings = (input: unknown) => Object.fromEntries(Object.entries(object(input)).flatMap(([key, value]) =>
    ['string', 'number', 'boolean'].includes(typeof value) ? [[key, expand(String(value))]] : []));
  if ((type === undefined || type === 'stdio') && typeof v.command === 'string' && v.command.trim()) {
    const args = Array.isArray(v.args) ? v.args.filter((a): a is string => typeof a === 'string').map(expand) : [];
    return { name, transport: 'stdio', command: expand(v.command), args, env: strings(v.env),
      ...(guest && typeof v.cwd === 'string' && { cwd: expand(v.cwd) }) };
  }
  if ((type === 'http' || type === 'sse') && typeof v.url === 'string' && v.url.trim()) {
    return { name, transport: type, url: expand(v.url), headers: strings(v.headers) };
  }
}

// 磁盘旧配置可容错读取，策略中的 spec 会直接传入驱动，不能只校验容错解析后的副本。
function validSpec(spec: McpServerSpec) {
  const strings = (v: unknown) => v === undefined
    || (v !== null && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(s => typeof s === 'string'));
  if (typeof spec?.name !== 'string' || !spec.name.trim() || spec.name.trim() === 'cosyee') return false;
  if (spec.transport === 'stdio') {
    return typeof spec.command === 'string' && !!spec.command.trim() && strings(spec.env)
      && (spec.args === undefined || (Array.isArray(spec.args) && spec.args.every(a => typeof a === 'string')));
  }
  return (spec.transport === 'http' || spec.transport === 'sse')
    && typeof spec.url === 'string' && !!spec.url.trim() && strings(spec.headers);
}

export function validateMcp(policy?: Mcp) {
  const add = policy?.add;
  if (add !== undefined && (!Array.isArray(add) || !add.every(validSpec))) {
    throw fault('INVALID_ARGUMENT', 'MCP 配置不合法或占用了内置服务名');
  }
}

/** 只合并已读出的配置，不读文件、不查找命令。`projectFile` 是项目 .mcp.json 的内容。 */
export function mergeServers(
  r: ResourceRequest, json: Json, projectFile: Json, policy: Mcp, env: NodeJS.ProcessEnv,
  source: 'application' | 'legacy' = 'application',
) {
  const servers = new Map<string, { source: Source; spec: McpServerSpec; error?: string }>();
  const disabled = new Set<string>();
  // Codex 沿用自己的 CLI 配置，不把 Claude 的私有服务带到另一引擎。
  if (r.spec.persistence === 'durable' && (source === 'legacy' || r.type === 'claude')) {
    const key = pathKey(r.cwd);
    const project = object(Object.entries(object(json.projects)).find(([dir]) => pathKey(dir) === key)?.[1]);
    for (const list of [project.disabledMcpServers, project.disabledMcpjsonServers]) {
      if (Array.isArray(list)) for (const name of list) if (typeof name === 'string') disabled.add(name);
    }
    const merge = (input: unknown, source: Source) => {
      for (const [name, raw] of Object.entries(object(input))) {
        if (!name.trim() || name === 'cosyee') continue;
        const spec = parse(name, raw, env, !!r.paths);
        if (spec) servers.set(name, { source, spec });
        else servers.delete(name);
      }
    };
    merge(json.mcpServers, 'user');
    if (r.cwd) {
      // strict-mcp-config 不再弹原生信任框，项目文件必须有本账号的显式授权。
      const approved = new Set(Array.isArray(project.enabledMcpjsonServers) ? project.enabledMcpjsonServers : []);
      const projectServers = object(projectFile.mcpServers);
      merge(Object.fromEntries(Object.entries(projectServers).filter(([key]) => source === 'legacy' || approved.has(key))), 'project');
    }
    merge(project.mcpServers, 'project');
  }
  for (const spec of policy.add ?? []) {
    servers.set(spec.name, { source: 'session', spec: structuredClone(spec) });
    disabled.delete(spec.name);
  }
  for (const name of policy.remove ?? []) servers.delete(name);
  return { servers, disabled };
}

function guestServer(spec: McpServerSpec, paths: NonNullable<ResourceRequest['paths']>, roots: string[]): McpServerSpec | string {
  if (spec.transport !== 'stdio') {
    const host = URL.parse(spec.url)?.hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return '该 MCP 地址无效，虚拟机会话无法连接';
    if (host === 'localhost' || host.endsWith('.localhost') || /^127\.\d+\.\d+\.\d+$/.test(host)
      || host === '0.0.0.0' || host === '[::]' || host === '[::1]' || /^\[::ffff:7f[\da-f]{2}:/.test(host)) return '该 MCP 只在本机可用，虚拟机会话连不上';
    return spec;
  }
  if (spec.cwd !== undefined && typeof spec.cwd !== 'string') return '该 MCP 的工作目录无效，虚拟机会话无法启动';
  if (/\.(exe|cmd|bat|ps1)$/i.test(spec.command.trim())) return '虚拟机会话不能运行 Windows 命令';
  const convert = (value: string) => {
    if (!/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(value)) return value;
    const guest = paths.toGuest(value);
    if (!roots.some(root => guest === root || guest.startsWith(root + '/'))) throw fault('UNSUPPORTED', '未挂载');
    return guest;
  };
  try {
    return { ...spec, command: convert(spec.command),
      ...(spec.cwd !== undefined && { cwd: convert(spec.cwd) }),
      ...(spec.args && { args: spec.args.map(convert) }),
      ...(spec.env && { env: Object.fromEntries(Object.entries(spec.env).map(([k, v]) => [k, convert(v)])) }) };
  } catch { return '该 MCP 的 Windows 路径不在虚拟机会话已挂载的目录中'; }
}

export async function externalServers(
  r: ResourceRequest, json: Json, policy: Mcp, env: NodeJS.ProcessEnv, watch: ResourceWatch,
  pathEnv: NodeJS.ProcessEnv = process.env,
  source: 'application' | 'legacy' = 'application',
  mounted: string[] = [],
) {
  let projectFile: Json = {};
  if (r.spec.persistence === 'durable' && (source === 'legacy' || r.type === 'claude') && r.cwd) {
    const file = path.join(r.cwd, '.mcp.json');
    watch.track(file, r.cwd);
    projectFile = await readJson(file);
  }
  const { servers, disabled } = mergeServers(r, json, projectFile, policy, env, source);
  const specs: McpServerSpec[] = [];
  const roots = r.paths && servers.size ? [...(r.cwd ? [r.paths.toGuest(r.cwd)] : []), ...mounted] : [];
  for (const entry of servers.values()) {
    const { spec } = entry;
    if (disabled.has(spec.name)) continue;
    if (r.paths) {
      const guest = guestServer(spec, r.paths, roots);
      if (typeof guest === 'string') entry.error = guest;
      else specs.push(guest);
    } else specs.push(spec.transport === 'stdio' ? { ...spec, command: resolveMcpCommand(spec.command, r.cwd, pathEnv) } : spec);
  }
  return { servers, specs, disabled };
}

export function mcpInventory(
  external: ReturnType<typeof mergeServers>, ids: string[], seen: DriverInventory | null,
) {
  const inventory = new Map<string, EngineMcpInfo>();
  for (const [name, { source, error }] of external.servers) {
    inventory.set(name, { name, source, state: error ? 'failed' : external.disabled.has(name) ? 'disabled' : 'unknown',
      ...(error && { error }), toolIds: [] });
  }
  if (ids.length) inventory.set('cosyee', { name: 'cosyee', source: 'cosyee', state: 'unknown', toolIds: ids });
  // 已有会话可能尚待重启，即使配置已移除也要如实显示当前连接。
  for (const server of seen?.mcp ?? []) {
    if (external.servers.get(server.name)?.error) continue;
    inventory.set(server.name, { ...server, source: inventory.get(server.name)?.source ?? server.source });
  }
  return [...inventory.values()];
}
