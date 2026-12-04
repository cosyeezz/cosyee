// 管家输入框：磨砂胶囊。onSend 不传时（前台未接入）不可发送。
import { useState } from 'react';
import { Icon } from '../icons/Icon';
import { IconButton } from '../kit';

export function HubComposer({ onSend }: { onSend?: (text: string) => void }) {
  const [text, setText] = useState('');
  const ready = !!onSend;
  const send = () => {
    const t = text.trim();
    if (!t || !onSend) return;
    onSend(t);
    setText('');
  };
  return (
    <div className="cz-hub-composer">
      <textarea
        className="cz-hub-composer__input"
        rows={1}
        value={text}
        placeholder={ready ? '交代一件事，或者接着说…' : '管家尚未接入'}
        aria-label="交代一件事"
        disabled={!ready}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="cz-hub-composer__bar">
        <span className="cz-hub-grow" />
        <IconButton aria-label="发送" size="md" variant="neutral" className="cz-hub-send" onClick={send} disabled={!ready || !text.trim()}>
          <Icon name="arrow-up" size={15} />
        </IconButton>
      </div>
    </div>
  );
}
