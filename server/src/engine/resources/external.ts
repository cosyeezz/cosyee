import path from 'node:path';
import { engineTools } from '@cosyee/shared';
import type { EngineMcpInfo, McpServerSpec, ResourcePolicy } from '@cosyee/shared';
import { collectMcpSources } from '../../capabilities/mcpSource.js';
import { fault, type DriverInventory, type ResourceRequest } from '../contract.js';
import { resolveMcpCommand } from './command.js';
import { readJson, type Json, type ResourceWatch } from './files.js';

type Mcp = NonNullable<ResourcePolicy['mcp']>;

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
  return collectMcpSources({cwd:r.cwd, account:json, projectFile, policy, env,
    readAccount:r.spec.persistence === 'durable' && (source === 'legacy' || engineTools(r.type).privateMcp),
    legacyProjectTrust:source === 'legacy'});
}

// 配置合并后与 VM RPC 共用判断；只返回固定提示，不把地址、字段值带进清单和错误。
function credentialName(name: string) {
  const normalized = name.replace(/[-_.\s]/g, '');
  return /auth|bearer|cookie|token|secret|password|passwd|passphrase|credential|signature|sessionId/i.test(normalized)
    || /(?:api|access|private|client|subscription)key/i.test(normalized)
    || /(?:^|[-_.])(key|sig|pwd|pass|session|jwt|pat)$/i.test(name.trim());
}

function credentialUrl(url: URL) {
  if (url.username || url.password) return true;
  for (const key of url.searchParams.keys()) if (credentialName(key) || /^code$/i.test(key)) return true;
  return false;
}

// 自定义头无法从名称判断是否用于鉴权，只允许 MCP 协商所需的固定媒体类型。
function safeGuestHeader([name, value]: [string, string]) {
  switch (name.toLowerCase()) {
    case 'accept':
      return /^(?:application\/json|text\/event-stream)(?:[ \t]*,[ \t]*(?:application\/json|text\/event-stream))?$/i.test(value);
    case 'content-type':
      return /^application\/json(?:;[ \t]*charset=utf-8)?$/i.test(value);
    default: return false;
  }
}

function sensitiveArgument(arg: string) {
  // 只需检查选项名，同时覆盖 --token=value 和 --password value，不读取或记录后续值。
  const option = /^\s*-{1,2}([^=:\s]+)/.exec(arg);
  if (option?.[1] && credentialName(option[1])) return true;
  if (!arg.includes('://')) return false;
  // URL 既可能是独立参数，也可能在 --endpoint= 后面。
  const url = URL.parse(arg.replace(/^\s*[^=:\s]+=/, ''));
  return !url || credentialUrl(url);
}

export function guestMcpRestriction(spec: McpServerSpec) {
  const sensitive = (fields?: Record<string, string>) => Object.entries(fields ?? {}).some(([name, value]) => {
    if (credentialName(name) || /^\s*(?:basic|bearer)\s+/i.test(value)) return true;
    const url = value.includes('://') && URL.parse(value);
    return url && credentialUrl(url);
  });
  const url = 'url' in spec ? URL.parse(spec.url) : undefined;
  if (url === null) return '该 MCP 地址无效，虚拟机会话无法连接';
  if (('headers' in spec && !Object.entries(spec.headers ?? {}).every(safeGuestHeader))
    || ('args' in spec && spec.args?.some(sensitiveArgument)) || ('env' in spec && sensitive(spec.env))
    || (url && credentialUrl(url))) return '该 MCP 可能包含认证凭据，不能传入虚拟机';
}

function guestServer(spec: McpServerSpec, paths: NonNullable<ResourceRequest['paths']>, roots: string[]): McpServerSpec | string {
  const restriction = guestMcpRestriction(spec);
  if (restriction) return restriction;
  if (spec.transport !== 'stdio') {
    const host = URL.parse(spec.url)?.hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return '该 MCP 地址无效，虚拟机会话无法连接';
    if (host === 'localhost' || host.endsWith('.localhost') || /^127\.\d+\.\d+\.\d+$/.test(host)
      || host === '0.0.0.0' || host === '[::]' || host === '[::1]' || /^\[::ffff:7f[\da-f]{2}:/.test(host)) return '该 MCP 只在本机可用，虚拟机会话连不上';
    return spec;
  }
  if (/\.(exe|cmd|bat|ps1)$/i.test(spec.command.trim())) return '虚拟机会话不能运行 Windows 命令';
  const convert = (value: string) => {
    if (!/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(value)) return value;
    const guest = paths.toGuest(value);
    if (!roots.some(root => guest === root || guest.startsWith(root + '/'))) throw fault('UNSUPPORTED', '未挂载');
    return guest;
  };
  try {
    return { ...spec, command: convert(spec.command),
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
  if (r.spec.persistence === 'durable' && (source === 'legacy' || engineTools(r.type).privateMcp) && r.cwd) {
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
