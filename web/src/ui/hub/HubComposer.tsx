// 管家输入框：磨砂胶囊。发送只把话追加到本地会话流，不调后端。
import { useState } from 'react';
import { Icon } from '../icons/Icon';
import { IconButton } from '../kit';

export function HubComposer({ onSend }: { onSend: (text: string) => void }) {
  const [text, setText] = useState('');
  const send = () => {
    const t = text.trim();
    if (!t) return;
    onSend(t);
    setText('');
  };
  return (
    <div className="cz-hub-composer">
      <textarea
        className="cz-hub-composer__input"
        rows={1}
        value={text}
        placeholder="交代一件事，或者接着说…"
        aria-label="交代一件事"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="cz-hub-composer__bar">
        <IconButton aria-label="添加附件" size="sm">
          <Icon name="plus" size={15} />
        </IconButton>
        <span className="cz-hub-grow" />
        <span className="cz-hub-composer__hint">前台 · Haiku 5.5</span>
        <IconButton aria-label="发送" size="md" variant="neutral" className="cz-hub-send" onClick={send} disabled={!text.trim()}>
          <Icon name="arrow-up" size={15} />
        </IconButton>
      </div>
    </div>
  );
}
