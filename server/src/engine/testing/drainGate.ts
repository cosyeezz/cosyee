import { DrainGate } from '../../session/coordinator/drain.js';
import type { DeliveryLane } from '../runtime/deliveryLane.js';
import { SessionMailbox } from '../../session/mailbox.js';
import type { HoldReason } from '../../session/types.js';
import type { DrainReason } from '../../claude/runnerTypes.js';

/** 裸引擎夹具没有 Manager，仍通过真实闸门、信箱和流程扣推进。 */
export function testDrainGate(box: DeliveryLane, id: string) {
  if (!(box instanceof SessionMailbox)) throw new Error('需要真实信箱');
  const mailbox = box;
  const gate = new DrainGate({ draining: false, holding: false });
  let parked = false;
  function publish() {
    const reasons = new Set<HoldReason>();
    if (gate.reason) reasons.add(gate.reason === 'account' ? 'switch' : gate.reason === 'threshold' ? 'restart' : gate.reason);
    if (parked) reasons.add('handoff');
    mailbox.setFlowHolds(id, reasons);
    gate.notify();
  }
  return { gate,
    setDraining(enabled: boolean, reason: DrainReason = 'restart') {
      gate.local = enabled ? reason : undefined;
      publish();
    },
    handoff(active: boolean) { parked = active; publish(); },
  };
}
