import { createRequire } from 'node:module';
import { HubApi } from './api.js';
import { HubError } from './contract.js';
import { FrontInbox } from './front.js';
import { FrontRecovery } from './frontRecovery.js';
import { createFrontTextPort, type FrontTextDeps } from './frontText.js';
import { HubStore } from './store.js';
import { buildHubSnapshot } from './view.js';

// 同一文本适配器可用于独立库或受信任务库；历史仅限本库已结束的前台对话。
export function openFrontModel(file: string, resolve: () => FrontTextDeps | undefined) {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const connection = new DatabaseSync(file);
    const ports = new Map<string, ReturnType<typeof createFrontTextPort>>();
    let closing: Promise<void> | undefined;
    function current() {
      const deps = resolve();
      if (!deps || closing) return;
      const key = JSON.stringify(deps.binding);
      let port = ports.get(key);
      if (!port) {
        port = createFrontTextPort(connection, { ...deps, history(id) {
          // 只从本前台取更早的完整轮次；跳过未结请求，不发送内部标识或任务记录。
          const rows = connection.prepare(`SELECT original,reply,state FROM hub_front
            WHERE seq < (SELECT seq FROM hub_front WHERE operation=?) AND state IN ('answer','clarify')
            ORDER BY seq DESC LIMIT 8`).iterate(id);
          const history: { user: string; reply: string; kind: 'answer' | 'clarify' }[] = [];
          let budget = 12_000;
          for (const row of rows) {
            const original = String(row.original), reply = String(row.reply);
            budget -= original.length + reply.length;
            if (budget < 0) break;
            history.push({ user: JSON.parse(original), reply: JSON.parse(reply), kind: row.state as 'answer' | 'clarify' });
          }
          return history.reverse();
        } });
        ports.set(key, port);
      }
      return port;
    }
    return {
      available: () => !!current(),
      async answer(request: import('./front.js').FrontRequest) { return current()?.answer(request) ?? 'unknown' as const; },
      async inspect(request: import('./front.js').FrontRequest) { return current()?.inspect(request) ?? 'unknown' as const; },
      stop() {
        return closing ??= Promise.allSettled(Array.from(ports.values(), p => p.stop())).then(results => {
          connection.close();
          if (results.some(r => r.status === 'rejected')) throw new Error('前台停止未完成');
        });
      },
    };
}

// 独立于任务宿主。只开放前台收件，绝不创建负责人、工作树或执行任务。
export function openLocalFront(file: string, resolve: () => FrontTextDeps | undefined) {
  const store = new HubStore(file);
  let model: ReturnType<typeof openFrontModel> | undefined;
  let inbox: FrontInbox | undefined;
  let closing: Promise<void> | undefined;
  try {
    const port = model = openFrontModel(file, resolve);
    const front = inbox = new FrontInbox(file, port, () => {});
    const recovery = new FrontRecovery(front, () => console.warn('[hub] 前台收件对账未完成'));
    const api = new HubApi({
      store, now: Date.now, workspaceAllowed: () => false,
      transition: () => { throw new HubError(403, '前台不处理任务'); }, notify: () => {},
      readSnapshot() {
        const { revision, records } = front.snapshot();
        return buildHubSnapshot({ revision, tasks: [], entries: [] }, [], Date.now(), records);
      },
      routeAuto(op, text) {
        if (!port.available()) throw new HubError(503, '没有可用的前台账号');
        front.routeAuto(op, text);
        void recovery.wake();
      },
    });
    return {
      handle(...args: Parameters<HubApi['handle']>) {
        if (closing) return { status: 503, body: { error: '管家正在关闭' } };
        if (args[0] === 'POST' && !resolve()) return { status: 503, body: { code: 'HUB_NO_ROUTE', error: '管家需要可用的本机模型' } };
        return api.handle(...args);
      },
      recover() { if (port.available()) return recovery.wake(); },
      close() {
        return closing ??= Promise.allSettled([recovery.stop(), port.stop()]).then(results => {
          front.close(); store.close();
          if (results.some(r => r.status === 'rejected')) throw new Error('前台停止未完成');
        });
      },
    };
  } catch (error) {
    inbox?.close(); void model?.stop(); store.close();
    throw error;
  }
}
