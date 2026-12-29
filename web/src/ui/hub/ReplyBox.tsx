// 单行回复框：回车或点按钮发送，空内容不发
import { useState } from 'react';
import { Icon } from '../icons/Icon';
import { IconButton } from '../kit';
import { afterAccepted, type HubSubmission } from './types';

export function ReplyBox({ id, placeholder, label, onSend, value, onDraft }: {
  id?: number;
  placeholder: string;
  label: string;
  onSend?: (text: string) => HubSubmission;
  value?: string;
  onDraft?: (text: string, accepted?: string) => void;
}) {
  const [local, setLocal] = useState('');
  const draft = onDraft ? value ?? '' : local;
  const [sending, setSending] = useState(false);
  const send = () => {
    if (!draft.trim() || !onSend || sending) return;
    const result = afterAccepted(onSend(draft), () => onDraft ? onDraft('', draft) : setLocal(''));
    if (result) {
      setSending(true);
      void result.finally(() => setSending(false));
    }
  };
  return (
    <div className="cz-hub-reply">
      {id != null && <span className="cz-hub-reply__id">#{id}</span>}
      <input
        className="cz-hub-reply__input"
        placeholder={placeholder}
        aria-label={label}
        value={draft}
        readOnly={sending || !onSend}
        onChange={(e) => (onDraft ?? setLocal)(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
        }}
        autoFocus={!!onSend}
      />
      <IconButton aria-label="发送" size="sm" variant="neutral" onClick={send} disabled={!onSend || sending || !draft.trim()}>
        <Icon name="send" size={13} />
      </IconButton>
    </div>
  );
}
