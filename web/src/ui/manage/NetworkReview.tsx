import { useSyncExternalStore } from 'react';
import { Dialog } from '../kit';
import { ReviewContent } from '../evolve/topology/dialogs';
import type { TopologyModel } from '../evolve/topology/topology';

export function NetworkReview({ model }: { model: TopologyModel }) {
  const { review, view, error, busy } = useSyncExternalStore(model.subscribe, model.snapshot);
  if (!review || !view || (busy === 'preview' && !error)) return null;
  const locked = view.blocked || (view.readOnly ? '网络配置只读' : '');
  return <Dialog title={review.title} dismiss="outside" busy={!!busy} onClose={model.cancel}>
    <ReviewContent view={view} review={locked ? { ...review, invalid: locked } : review} plain error={error}
      flowMode={busy === 'apply' ? 'confirming' : 'review'} busy={busy} onCancel={model.cancel}
      onConfirm={() => { if (!locked && !review.conflict) void model.confirm(); else if (!locked) void model.replay(); }}
      onReplay={() => void model.replay()} />
  </Dialog>;
}
