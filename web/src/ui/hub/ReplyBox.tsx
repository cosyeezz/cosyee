// 单行回复框：回车或点按钮发送，空内容不发
import { useState } from 'react';
import { Icon } from '../icons/Icon';
import { IconButton } from '../kit';

export function ReplyBox({ id, placeholder, label, onSend }: { id?: number; placeholder: string; label: string; onSend: (text: string) => void }) {
  const [draft, setDraft] = useState('');
  const send = () => {
    const t = draft.trim();
    if (!t) return;
    onSend(t);
    setDraft('');
  };
  return (
    <div className="cz-hub-reply">
      {id != null && <span className="cz-hub-reply__id">#{id}</span>}
      <input
        className="cz-hub-reply__input"
        placeholder={placeholder}
        aria-label={label}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
        }}
        autoFocus
      />
      <IconButton aria-label="发送" size="sm" variant="neutral" onClick={send} disabled={!draft.trim()}>
        <Icon name="send" size={13} />
      </IconButton>
    </div>
  );
}
