// 把主代理已配置的 MCP server 同步给委派子代理。
// 来源：主会话账号 .claude.json 的顶层与当前项目 mcpServers、项目 .mcp.json（去掉项目里停用的）；插件与云端连接器提供的不在内。
// Claude 委派的配置空间本来就同步 .claude.json 的 MCP 字段（accounts/subagent-space.ts），这里只给其他后端用。
import fs from 'node:fs';
import path from 'node:path';
import { claudeJsonPath, pathKey } from '../paths.js';

export type SyncedMcp =
  | { name: string; type: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { name: string; type: 'http' | 'sse'; url: string; headers: Record<string, string> };

export type McpTransport = SyncedMcp['type'];

type Obj = Record<string, unknown>;

const asObj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});

function readJson(file: string): Obj {
  try {
    return asObj(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return {};
  }
}

/** server 名在工具名里的写法（mcp__<名字>__工具） */
export function mcpToolName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_');
}

/** 展开 ${VAR} 与 ${VAR:-默认值}（与 Claude 读 .mcp.json 的规则一致）；没有的变量保留原样 */
function expand(s: string, env: NodeJS.ProcessEnv): string {
  return s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (m, name: string, def: string | undefined) => {
    const v = env[name];
    if (v !== undefined && v !== '') return v;
    return def ?? m;
  });
}

function strMap(v: unknown, env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(asObj(v))) {
    if (typeof x === 'string') out[k] = expand(x, env);
    else if (typeof x === 'number' || typeof x === 'boolean') out[k] = String(x);
  }
  return out;
}

function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * 把 stdio MCP 的 command 解析成绝对路径：已是绝对路径原样返回，相对路径按 cwd 解析，
 * 裸命令名按 env 的 PATH 查找（非 win32 要求可执行，win32 按 PATHEXT 补扩展名且只要求是文件）；
 * 找不到时原样返回，让后端自己报错。
 */
export function resolveMcpCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const isWin = platform === 'win32';
  const p = isWin ? path.win32 : path.posix;
  if (p.isAbsolute(command)) return command;
  if (command.includes('/') || (isWin && command.includes('\\'))) return p.resolve(cwd, command);
  const dirs = (envValue(env, 'PATH', platform) ?? '')
    .split(isWin ? ';' : ':')
    .map((d) => (isWin ? d.trim().replace(/^"|"$/g, '') : d))
    .filter((d) => d && p.isAbsolute(d));
  const find = (dir: string, name: string): string | null => {
    const full = p.join(dir, name);
    if (isWin) {
      if (isFile(full)) return full;
      // 测试在非 Windows 宿主机上以 platform='win32' 调用时，反斜杠路径在宿主机上访问不到
      if (platform !== process.platform && isFile(path.join(dir, name))) return full;
      return null;
    }
    if (!isFile(full)) return null;
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      return null;
    }
  };
  if (isWin) {
    const exts = (envValue(env, 'PATHEXT', platform) || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
    const names = p.extname(command) ? [command, ...exts.map((e) => command + e)] : exts.map((e) => command + e);
    for (const dir of dirs) {
      for (const name of names) {
        const hit = find(dir, name);
        if (hit) return hit;
      }
    }
  } else {
    for (const dir of dirs) {
      const hit = find(dir, command);
      if (hit) return hit;
    }
  }
  return command;
}

function parseServer(name: string, raw: unknown, env: NodeJS.ProcessEnv, cwd: string): SyncedMcp | null {
  const o = asObj(raw);
  const type = typeof o.type === 'string' ? o.type : undefined;
  if ((type === undefined || type === 'stdio') && typeof o.command === 'string' && o.command.trim()) {
    const args = Array.isArray(o.args) ? o.args.filter((a): a is string => typeof a === 'string').map((a) => expand(a, env)) : [];
    const command = resolveMcpCommand(expand(o.command, env), cwd, env);
    return { name, type: 'stdio', command, args, env: strMap(o.env, env) };
  }
  if ((type === 'http' || type === 'sse') && typeof o.url === 'string' && o.url.trim()) {
    return { name, type, url: expand(o.url, env), headers: strMap(o.headers, env) };
  }
  return null;
}

/**
 * 主代理当前可用的 MCP server（同名按 项目本地 > .mcp.json > 用户 的优先级取一个）。
 * accountDir 为 null = 默认账号；添加的账号自己没有 mcpServers / projects 时从默认账号兜底（与子代理配置空间的同步规则一致）
 */
export function readMainMcpServers(o: { cwd: string; accountDir: string | null; env?: NodeJS.ProcessEnv }): SyncedMcp[] {
  const env = o.env ?? process.env;
  let json = readJson(claudeJsonPath(o.accountDir));
  const base = o.accountDir ? readJson(claudeJsonPath(null)) : {};
  json = { mcpServers: json.mcpServers ?? base.mcpServers, projects: json.projects ?? base.projects };
  const key = pathKey(o.cwd);
  const project = asObj(Object.entries(asObj(json.projects)).find(([p]) => pathKey(p) === key)?.[1]);
  const disabled = new Set(
    [project.disabledMcpServers, project.disabledMcpjsonServers].flatMap((v) => (Array.isArray(v) ? v : [])),
  );
  const merged = new Map<string, unknown>();
  // 低优先级先写，高优先级覆盖
  for (const src of [json.mcpServers, readJson(path.join(o.cwd, '.mcp.json')).mcpServers, project.mcpServers]) {
    for (const [name, raw] of Object.entries(asObj(src))) merged.set(name, raw);
  }
  const out: SyncedMcp[] = [];
  for (const [name, raw] of merged) {
    if (disabled.has(name)) continue;
    const s = parseServer(name, raw, env, o.cwd);
    if (s) out.push(s);
  }
  return out;
}

/**
 * 各后端能接收哪些类型的 MCP（静态能力；ACP 后端的 http / sse 还要看 initialize 的声明，运行时再过滤）。
 * 'native' = 后端自己从同步过去的配置读（Claude）；空 = 不支持（agy 的 ACP 不接收 mcpServers，pi 没有 MCP）
 */
export function backendMcpTransports(backendId: string): 'native' | readonly McpTransport[] {
  switch (backendId) {
    case 'claude':
      return 'native';
    case 'codex':
      return ['stdio', 'http'];
    case 'codebuddy':
    case 'dsh':
    case 'kirocli':
      return ['stdio', 'http', 'sse'];
    default:
      return [];
  }
}

/** 本次委派要显式传给后端的 MCP；Claude（native）与不支持的后端返回空 */
export function mcpServersFor(backendId: string, servers: readonly SyncedMcp[]): SyncedMcp[] {
  const t = backendMcpTransports(backendId);
  if (t === 'native') return [];
  return servers.filter((s) => t.includes(s.type));
}

/** 子代理在该后端上能用的 MCP server 名（工具名写法）；backendId 不传 = 不按后端过滤 */
export function availableMcpNames(servers: readonly SyncedMcp[], backendId?: string): Set<string> {
  const t = backendId === undefined ? 'native' : backendMcpTransports(backendId);
  return new Set(servers.filter((s) => t === 'native' || t.includes(s.type)).map((s) => mcpToolName(s.name)));
}

/** ACP session/new、session/load 的 mcpServers：stdio 恒支持，http / sse 只发 initialize 声明支持的 */
export function acpMcpServers(servers: readonly SyncedMcp[] | undefined, caps: { http: boolean; sse: boolean }): unknown[] {
  if (!servers?.length) return [];
  const pairs = (m: Record<string, string>) => Object.entries(m).map(([name, value]) => ({ name, value }));
  return servers.flatMap((s): unknown[] => {
    if (s.type === 'stdio') return [{ name: s.name, command: s.command, args: s.args, env: pairs(s.env) }];
    if (!caps[s.type]) return [];
    return [{ type: s.type, name: s.name, url: s.url, headers: pairs(s.headers) }];
  });
}

/** codex thread/start、thread/resume 的 config 覆盖：每个 server 一个 mcp_servers.<名字> 键，不影响用户自己配的其他 server */
export function codexMcpConfig(servers: readonly SyncedMcp[] | undefined): Record<string, unknown> | undefined {
  if (!servers?.length) return undefined;
  const out: Record<string, unknown> = {};
  for (const s of servers) {
    const key = `mcp_servers.${mcpToolName(s.name)}`;
    if (s.type === 'stdio') {
      out[key] = { command: s.command, args: s.args, ...(Object.keys(s.env).length ? { env: s.env } : {}) };
    } else if (s.type === 'http') {
      out[key] = { url: s.url, ...(Object.keys(s.headers).length ? { http_headers: s.headers } : {}) };
    }
  }
  return Object.keys(out).length ? out : undefined;
}
