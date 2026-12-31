import type { McpServerSpec, ResourcePolicy } from '@cosyee/shared';
import fs from 'node:fs';
import path from 'node:path';
import { resolveMcpCommand } from '../engine/resources/command.js';
import { claudeJsonPath } from '../paths.js';
import { collectMcpSources } from './mcpSource.js';

/** 本机委派的私有启动配置，不是可跨机传送的能力清单。 */
export type SyncedMcp =
  | { name: string; type: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { name: string; type: 'http' | 'sse'; url: string; headers: Record<string, string> };

function readJson(file: string): Record<string, unknown> {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export function readDelegateSources({ cwd, accountDir, env = process.env }: {
  cwd: string; accountDir: string | null; env?: NodeJS.ProcessEnv;
}): SyncedMcp[] {
  const own = readJson(claudeJsonPath(accountDir));
  const base = accountDir && (own.mcpServers == null || own.projects == null) ? readJson(claudeJsonPath(null)) : {};
  const { servers, disabled } = collectMcpSources({
    cwd, env, policy: {}, readAccount: true,
    account: { mcpServers: own.mcpServers ?? base.mcpServers, projects: own.projects ?? base.projects },
    projectFile: cwd ? readJson(path.join(cwd, '.mcp.json')) : {},
    // 仅兼容原本机委派的项目配置，不改变应用发现的项目授权规则。
    legacyProjectTrust: true,
  });
  const out: SyncedMcp[] = [];
  for (const { spec } of servers.values()) {
    const { name, transport: type } = spec;
    if (disabled.has(name) || name.trim() === 'cosyee') continue;
    if (type === 'stdio') {
      out.push({ name, type, command: resolveMcpCommand(spec.command, cwd, env), args: spec.args ?? [], env: spec.env ?? {} });
    } else {
      out.push({ name, type, url: spec.url, headers: spec.headers ?? {} });
    }
  }
  return out;
}

/** 仅生成本机资源增量；不复制父会话的工具授权或审批策略。 */
export function localDelegateMcpPolicy(servers?: readonly SyncedMcp[]): ResourcePolicy | undefined {
  if (!servers?.length) return undefined;
  const add = servers.map((s): McpServerSpec => s.type === 'stdio'
    ? { name: s.name, transport: s.type, command: s.command, args: [...s.args], env: { ...s.env } }
    : { name: s.name, transport: s.type, url: s.url, headers: { ...s.headers } });
  return { mcp: { add } };
}
