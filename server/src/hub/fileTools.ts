import type { CapabilityToolSpec } from '../engine/contract.js';
import { HubError, type HubTask, type TaskStore } from './contract.js';
import type { HubRoleCall } from './roleTools.js';
import type { HubWorkspaces, RegisteredTree } from './workspace.js';
import { createTreeFiles } from './treeFiles.js';
import { canImplement } from './rules.js';

export interface FileAuthority {
  /** Only trusted, pre-approved relative paths, never derived from tool input. */
  scope(task: HubTask, session: string): readonly { path: string; writable: boolean }[];
  /** Acquire before registration; always release after revocation, including registration failure. */
  acquire?(tree: RegisteredTree): () => void;
  exclusive(tree: RegisteredTree): boolean;
}
function deny(): never { throw new HubError(403, '没有该文件的当前操作许可'); }
export function createFileTools(store: Pick<TaskStore, 'get'>, spaces: Pick<HubWorkspaces, 'registeredTree'>, authority: FileAuthority) {
  const files = createTreeFiles(store, spaces);
  function paths(task: HubTask, id: string, write: boolean) {
    if (write && !canImplement(task, { role: 'architect', sessionId: id })) return [];
    return authority.scope(task, id).filter(entry => !write || entry.writable === true).map(entry => entry.path);
  }
  function definitions(task: HubTask, id: string): CapabilityToolSpec[] {
    const specs: CapabilityToolSpec[] = [];
    for (const write of [false, true]) {
      const permitted = paths(task, id, write);
      if (!permitted.length) continue;
      const file = { type: 'string', enum: permitted, description: '本任务获准的相对文件名。' };
      specs.push({ name: write ? 'hub_replace_file' : 'hub_read_file', category: 'task',
        description: write ? '在批准的实现阶段替换一个隔离树文件，版本变化时先重读。成功只表示写入，不代表测试或交付通过。' : '核对隔离树中的文件内容和版本，不修改业务代码。',
        inputSchema: { type: 'object', additionalProperties: false, properties: write ? { file,
          expectedVersion: { type: 'string', description: '原样传入读取结果中的 version；仅创建新文件时传空串。' },
          text: { type: 'string', description: '要保存的完整 UTF-8 文件内容。' } } : { file },
          required: write ? ['file', 'expectedVersion', 'text'] : ['file'] } });
    }
    return specs;
  }
  function execute(call: HubRoleCall, name: string, args: unknown, valid: () => boolean) {
    if (!args || typeof args !== 'object' || Object.getPrototypeOf(args) !== Object.prototype) deny();
    const input = args as Record<string, unknown>;
    const write = name === 'hub_replace_file';
    const { file, text, expectedVersion } = input;
    if ((!write && name !== 'hub_read_file') || typeof file !== 'string' || Object.keys(input).sort().join() !==
        (write ? 'expectedVersion,file,text' : 'file')) deny();
    const task = store.get(call.taskId), id = call.sessionId;
    if (!task || task.revision !== call.revision || !paths(task, id, write).includes(file) || !valid()) deny();
    const tree = spaces.registeredTree(task);
    if (!tree) deny();
    const effect = write ? 'write' : 'read';
    const binding = { taskId: task.id, revision: task.revision, ownerId: id, tree: tree.identity };
    const release = authority.acquire?.(tree);
    let resource: ReturnType<typeof files.register> | undefined;
    try {
      resource = files.register({ ...binding, path: file, effect,
        exclusive: t => valid() && paths(task, id, write).includes(file) && authority.exclusive(t) });
      const original = { ...binding, runner: 'owner' as const, sessionId: id, request: { kind: effect as 'read' | 'write', resource } };
      const operation = { original, resource, path: file, current: () => ({ ...original, allowed: valid(), readOnly: !write }) };
      if (!write) return JSON.parse(files.execute(operation) ?? deny()) as { text: string; version: string };
      if (typeof text !== 'string' || typeof expectedVersion !== 'string') deny();
      files.execute({ ...operation, text, expectedVersion: expectedVersion || null });
      return { status: 'written' as const };
    } finally {
      if (resource) files.revoke(resource);
      release?.();
    }
  }
  return { definitions, execute };
}
