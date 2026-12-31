import { createHash } from 'node:crypto';
import type { FrontPort, FrontRequest, FrontResult } from './front.js';
import { IntentRouter, type IntentHost, type IntentTarget } from './intentRouter.js';
import { HubError } from './contract.js';

// A front operation already owns its journal ID. Derive one stable, separate ID for the confirmed write.
export function createRouteCards(file: string, host: IntentHost, front: FrontPort) {
  const router = new IntentRouter(file, host);
  async function classify(request: FrontRequest, result: Promise<FrontResult>): Promise<FrontResult> {
    const reply = await result;
    if (!reply || typeof reply !== 'object' || !reply.intent || reply.id !== request.id) return reply;
    if (reply.intent !== 'new' && reply.intent !== 'supplement') throw new HubError(503, '无法核实前台意图');
    const clientId = 'route:' + createHash('sha256').update(request.id).digest('hex');
    const card = router.stage(clientId, request.text, reply.intent);
    const available = card.workspaces.length || card.tasks.length;
    return { id: request.id, kind: 'clarify', text: available ? '请核对任务或工作空间，确认后才会发送。' : '没有可用的授权目标，未发送任务。' };
  }
  const port: FrontPort = {
    answer: request => classify(request, front.answer(request)),
    inspect: request => classify(request, front.inspect(request)),
  };
  return { port, close: () => router.close(), recover: () => router.reconcileReceipts(),
    action(key: string, target?: IntentTarget) {
      const { clientId } = router.byVersion(key, !!target);
      if (target) router.select(clientId, key, target);
      else router.confirm(clientId, key);
    },
    entries() {
      return router.openCards().filter(c => (c.signal === 'new' || c.signal === 'supplement') && (c.workspaces.length || c.tasks.length))
        .map(c => ({ kind: 'route' as const, key: c.version, text: c.text, signal: c.signal as 'new' | 'supplement',
          workspaceIds: c.workspaces.map(w => w.workspaceId), taskIds: c.tasks.map(t => t.itemId),
          ...(c.selected ? { selected: c.selected } : {}), ...(c.state === 'sending' ? { frozen: true } : {}) }));
    },
  };
}
