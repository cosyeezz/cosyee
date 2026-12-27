import { isMainEngineId, supportsVm } from '@cosyee/shared';
import { HttpError } from '../workspaces.js';
import type { CliManager } from './cliManager.js';

export async function cliRoute(manager: CliManager | undefined, method: string, type: string | null) {
  if (!manager) throw new HttpError(503, '虚拟机不可用');
  if (!isMainEngineId(type) || !supportsVm(type)) throw new HttpError(400, '此命令行暂不支持虚拟机');
  if (method === 'POST') {
    void manager.start(type).catch(() => {});
  } else if (method === 'DELETE') await manager.cancel(type);
  else if (method !== 'GET') throw new HttpError(405, '请求方法不支持');
  return manager.status(type);
}
