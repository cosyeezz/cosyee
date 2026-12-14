// 邮件独立窗口内容（由 ui/popout/PanelWindowApp 按注册表挂载，路径 /?panel=mail[&message=<id>|&digest=<id>]）。
// 只处理邮件特有状态：读取初始 ?message= / ?digest=，以及收到主窗口 open(payload) 时切换到对应邮件或整理。
import { useEffect, useState } from 'react';
import type { PanelWindowProps } from '../popout/registry';
import { VaultHub } from '../vault/hub/VaultHub';

function initialParam(key: string, search: string = location.search): string | null {
  const id = new URLSearchParams(search).get(key);
  return id && id.length > 0 ? id : null;
}

function payloadTarget(payload: unknown): { messageId?: string; digestId?: string } {
  if (typeof payload === 'string' && payload.length > 0) return { messageId: payload };
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    const out: { messageId?: string; digestId?: string } = {};
    if (typeof rec.messageId === 'string' && rec.messageId.length > 0) out.messageId = rec.messageId;
    if (typeof rec.digestId === 'string' && rec.digestId.length > 0) out.digestId = rec.digestId;
    return out;
  }
  return {};
}

export function MailWindowApp({ openEvent, onDock, onClose }: PanelWindowProps) {
  const [target, setTarget] = useState<string | null>(() => initialParam('message'));
  const [digestTarget, setDigestTarget] = useState<string | null>(() => initialParam('digest'));

  useEffect(() => {
    if (!openEvent) return;
    const p = payloadTarget(openEvent.payload);
    if (p.digestId) {
      setTarget(null);
      setDigestTarget(p.digestId);
    } else if (p.messageId) {
      setDigestTarget(null);
      setTarget(p.messageId);
    }
  }, [openEvent]);

  return (
    <VaultHub key={JSON.stringify([target, digestTarget])}
      open
      mode="window"
      onClose={onClose}
      onPopout={onDock}
      target={{ tab: 'mail', seq: 1, messageId: target ?? undefined, digestId: digestTarget ?? undefined }}
    />
  );
}
