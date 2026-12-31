import type { EngineMcpInfo, McpServerSpec, ResourcePolicy } from '@cosyee/shared';
import { pathKey } from '../paths.js';

type Json = Record<string, unknown>;
type Policy = NonNullable<ResourcePolicy['mcp']>;
type Source = EngineMcpInfo['source'];
const object = (input: unknown): Json => input && typeof input === 'object' && !Array.isArray(input) ? input as Json : {};

/** Private input to discovery. No engine, driver or model-facing tool metadata. */
export interface McpSourceInput {
  cwd: string;
  account: Json;
  projectFile: Json;
  policy: Policy;
  env: NodeJS.ProcessEnv;
  readAccount: boolean;
  legacyProjectTrust: boolean;
}

function parse(name: string, raw: unknown, env: NodeJS.ProcessEnv): McpServerSpec | undefined {
  const v = object(raw);
  const type = v.type ?? v.transport;
  const expand = (s: string) => s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (original, key: string, fallback?: string) => env[key] || (fallback ?? original));
  const strings = (input: unknown) => Object.fromEntries(Object.entries(object(input)).flatMap(([key, value]) =>
    ['string', 'number', 'boolean'].includes(typeof value) ? [[key, expand(String(value))]] : []));
  if ((type === undefined || type === 'stdio') && typeof v.command === 'string' && v.command.trim()) {
    const args = Array.isArray(v.args) ? v.args.filter((a): a is string => typeof a === 'string').map(expand) : [];
    return { name, transport: 'stdio', command: expand(v.command), args, env: strings(v.env) };
  }
  if ((type === 'http' || type === 'sse') && typeof v.url === 'string' && v.url.trim()) {
    return { name, transport: type, url: expand(v.url), headers: strings(v.headers) };
  }
}

/** Parse private source configuration only. Do not launch a server, expose credentials or grant tool access. */
export function collectMcpSources({cwd, account, projectFile, policy, env, readAccount, legacyProjectTrust}: McpSourceInput) {
  const servers = new Map<string, { source: Source; spec: McpServerSpec; error?: string }>();
  const disabled = new Set<string>();
  if (readAccount) {
    const key = pathKey(cwd);
    const project = object(Object.entries(object(account.projects)).find(([dir]) => pathKey(dir) === key)?.[1]);
    for (const list of [project.disabledMcpServers, project.disabledMcpjsonServers]) {
      if (Array.isArray(list)) for (const name of list) if (typeof name === 'string') disabled.add(name);
    }
    const merge = (input: unknown, source: Source) => {
      for (const [name, raw] of Object.entries(object(input))) {
        if (!name.trim() || name === 'cosyee') continue;
        const spec = parse(name, raw, env);
        if (spec) servers.set(name, {source, spec});
        else servers.delete(name);
      }
    };
    merge(account.mcpServers, 'user');
    if (cwd) {
      const approved = new Set(Array.isArray(project.enabledMcpjsonServers) ? project.enabledMcpjsonServers : []);
      merge(Object.fromEntries(Object.entries(object(projectFile.mcpServers))
        .filter(([name]) => legacyProjectTrust || approved.has(name))), 'project');
    }
    merge(project.mcpServers, 'project');
  }
  for (const spec of policy.add ?? []) {
    servers.set(spec.name, {source:'session', spec:structuredClone(spec)});
    disabled.delete(spec.name);
  }
  for (const name of policy.remove ?? []) servers.delete(name);
  return {servers, disabled};
}
