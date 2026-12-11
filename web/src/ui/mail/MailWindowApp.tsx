// 邮件独立窗口内容（由 ui/popout/PanelWindowApp 按注册表挂载，路径 /?panel=mail[&message=<id>]）。
// 只处理邮件特有状态：读取初始 ?message=，以及收到主窗口 open(payload) 时切换到对应邮件。
import { useEffect, useState } from 'react';
import type { PanelWindowProps } from '../popout/registry';
import MailPanel from './MailPanel';

function initialMessageId(search: string = location.search): string | null {
  const id = new URLSearchParams(search).get('message');
  return id && id.length > 0 ? id : null;
}

function payloadMessageId(payload: unknown): string | null {
  if (typeof payload === 'string' && payload.length > 0) return payload;
  if (payload && typeof payload === 'object') {
    const id = (payload as Record<string, unknown>).messageId;
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return null;
}

export function MailWindowApp({ openEvent, onDock, onClose }: PanelWindowProps) {
  const [target, setTarget] = useState<string | null>(() => initialMessageId());

  useEffect(() => {
    if (!openEvent) return;
    const id = payloadMessageId(openEvent.payload);
    if (id) setTarget(id);
  }, [openEvent]);

  return <MailPanel open mode="window" onClose={onClose} onDock={onDock} initialMessageId={target} />;
}
