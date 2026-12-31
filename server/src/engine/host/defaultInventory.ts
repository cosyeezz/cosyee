// 无会话“引擎默认”只读清单的宿主侧组装。不取 registry，不启动或探测引擎，不写任何状态。
import fs from 'node:fs';
import path from 'node:path';
import { engineTools, filterDisabledToolsForEngine, isMainEngineId, type EngineApiResponses, type EngineType, type SkillMode } from '@cosyee/shared';
import { DEFAULT_ID } from '../../accounts/index.js';
import { searchTool } from '../../capabilities/bridge.js';
import { checked } from '../../capabilities/files.js';
import { claudeJsonPath, normalizeDir, pathKey } from '../../paths.js';
import { SEARCH_TOOL } from '../../toolResults/recall.js';
import { fault, type ResourceRequest } from '../contract.js';
import { buildSessionSpec } from '../spec.js';
import { resolveDefaultInventory, type DefaultInventoryScope } from '../defaultInventory.js';
import { defaultCosyeeTools } from '../resources/catalog.js';
import { toolCategory } from '../resources/tools.js';
import { nativeSubagentTools } from './appResources.js';

type Kind = 'tools' | 'skills' | 'mcp';

export interface DefaultInventoryHost {
  /** 用户已加入列表的工作空间。客户端传来的目录只用来查找，后续一律用这里的路径。 */
  workspaces(): readonly { path: string }[];
  /** 应用自己生成的插件目录。只取路径，不触发重新生成或下载。 */
  pluginDir(): string;
  /** 新会话会采用的停用工具 */
  disabledTools(): readonly string[];
  skillOverrides(): Readonly<Record<string, SkillMode>>;
  /** 本机是否提供截短结果查找 */
  recall: boolean;
  /** 账号页明确设置的主会话默认账号，仅 Claude 的 MCP 清单读取 */
  claudeAccount(): DefaultInventoryScope['defaultAccount'];
}

/** `active` 是保存的原始值，null 表示内置默认账号。不可用时没有替补，更不借用其他账号。 */
export function configuredClaudeAccount(active: string | null, accounts: {
  /** undefined 表示不存在或已隐藏，null 表示内置默认账号 */
  dirFor(id: string): string | null | undefined;
  disabled(id: string): boolean;
  guestAccount?(id: string): { source?: unknown } | undefined;
}): DefaultInventoryScope['defaultAccount'] {
  const id = active ?? DEFAULT_ID;
  if (accounts.disabled(id)) return;
  const guest = accounts.guestAccount?.(id);
  if (guest) return guest.source ? { id } : undefined;
  const dir = accounts.dirFor(id);
  if (dir === undefined || (dir !== null && !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory())) return;
  return { id, claudeJsonPath: claudeJsonPath(dir) };
}

function authorizedWorkspace(host: DefaultInventoryHost, cwd: string, kind: Kind) {
  if (!path.isAbsolute(cwd) || cwd.includes('\0')) throw fault('INVALID_ARGUMENT', '工作空间须为绝对路径');
  const key = pathKey(normalizeDir(cwd));
  const hit = host.workspaces().find(w => pathKey(normalizeDir(w.path)) === key);
  if (!hit) throw fault('AUTH_REQUIRED', '工作空间不在列表中');
  const dir = normalizeDir(hit.path);
  let exists = false;
  try { exists = fs.statSync(dir).isDirectory(); } catch { /* 无法访问与不存在同样处理 */ }
  if (!exists) throw fault('INVALID_ARGUMENT', '工作空间目录不存在或无法访问');
  // 工具清单只有静态说明，不读这个目录；技能和 MCP 要读其中的文件，不能跟随链接。
  if (kind !== 'tools') {
    try { checked(dir, 'dir'); }
    catch { throw fault('INVALID_ARGUMENT', '工作空间路径经过目录链接，为安全不读取其中的技能和 MCP'); }
  }
  return dir;
}

export function createDefaultInventory(host: DefaultInventoryHost) {
  return async (kind: Kind, type: EngineType, cwd: string, machine?: string): Promise<EngineApiResponses[Kind]> => {
    if (machine !== undefined && machine !== 'local') throw fault('UNSUPPORTED', '默认清单仅支持本机');
    if (!isMainEngineId(type)) throw fault('UNSUPPORTED', '该引擎没有主会话默认清单');
    const dir = authorizedWorkspace(host, cwd, kind);
    const disable = [...filterDisabledToolsForEngine(host.disabledTools(), type), ...nativeSubagentTools(type)];
    // 共享技能在具体会话授权前只能手动使用，全局设为开启也不能在这里提前显示为自动。
    const skills = Object.fromEntries(Object.entries(host.skillOverrides()).map(([name, mode]) =>
      [name, mode === 'on' && !name.startsWith('cosyee:') ? 'user-invocable-only' : mode] as const));
    const request: ResourceRequest = {
      type, cwd: dir, accountId: '', policy: {},
      spec: buildSessionSpec({
        engine: type,
        mode: 'chat',
        cwd: dir,
        account: { type, machine: 'local', accountId: '' },
        ephemeral: false,
        unattended: false,
      }),
    };
    // 仅静态说明，不含隐私库工具：它们取决于隐私库状态和用户授权，默认范围无法判断。
    const definitions = kind !== 'tools' ? [] : [
      { name: searchTool.name, description: searchTool.description, inputSchema: searchTool.inputSchema, category: toolCategory(searchTool.name) },
      ...defaultCosyeeTools(request).filter(t => host.recall || t.name !== SEARCH_TOOL),
    ];
    return resolveDefaultInventory(kind, {
      type, cwd: dir, definitions, pluginDir: host.pluginDir(),
      policy: { tools: { disable }, skills },
      ...(kind === 'mcp' && engineTools(type).privateMcp ? { defaultAccount: host.claudeAccount() } : {}),
    });
  };
}
