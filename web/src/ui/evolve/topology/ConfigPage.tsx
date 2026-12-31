import { useState } from 'react';
import type { TopologyMemberInfo, TopologyView } from '@cosyee/shared';
import { AnchorPanel, NodeList } from './NodePicker';
import { nodeUsage } from './dialogs';
import { isDirect, requiresReview, type TopologyModel } from './topology';

/** 只有浏览器身份可以在图上改线路。账号位置由登录流程决定。 */
export function BrowserRoute({ view, info, anchor, model, close }: {
  view: TopologyView; info: TopologyMemberInfo; anchor: HTMLElement; model: TopologyModel; close(): void;
}) {
  const [pending, setPending] = useState(false);
  const nodeId = view.namespaces.find(ns => ns.id === info.namespaceId)?.nodeId;
  async function choose(id: string | null) {
    const { member } = info;
    if (member.kind !== 'browser' || pending || view.blocked || view.readOnly || info.locked) return;
    if (id === null ? isDirect(info) : id === nodeId) { close(); return; }
    const change = id === null ? { op: 'assign', member, direct: true } as const : { op: 'assign', member, nodeId: id } as const;
    setPending(true);
    const review = await model.preview(change);
    if (review?.impact && !review.conflict && !requiresReview([change], review.impact)) await model.confirm();
    setPending(false);
    close();
  }
  return <AnchorPanel anchor={anchor} label={`${info.label}的线路`} onClose={close}>
    <NodeList nodes={view.nodes} subscriptions={view.subscriptions} value={nodeId ?? undefined} usage={nodeUsage(view)}
      direct={{ active: isDirect(info), only: info.directOnly, onPick: () => void choose(null) }} onPick={id => void choose(id)} />
  </AnchorPanel>;
}
