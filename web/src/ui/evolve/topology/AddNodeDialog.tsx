import { useMemo, useState } from 'react';
import type { LineChange as TopologyChange } from '@cosyee/shared';
import { uuid } from '../../../core/browser';
import { Button, Dialog } from '../../kit';

/** 分享链接一行一个；http(s) 当订阅；其余整段当一个 Clash 节点，由服务端校验。 */
export function parseNodeInput(text: string): { changes: TopologyChange[]; label: string } | null {
  const value = text.trim();
  if (!value) return null;
  const lines = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.every(line => /^[a-z][a-z0-9+.-]*:\/\//i.test(line))) {
    return { changes: [{ op: 'node.add', id: uuid(), uri: value }], label: '按 Clash 节点配置添加，一次一个' };
  }
  const changes = lines.map((line): TopologyChange => /^https?:\/\//i.test(line)
    ? { op: 'subscription.add', id: uuid(), url: line } : { op: 'node.add', id: uuid(), uri: line });
  const subs = changes.filter(change => change.op === 'subscription.add').length;
  return {
    changes,
    label: [subs && `${subs} 个订阅地址`, changes.length - subs && `${changes.length - subs} 个节点`]
      .filter(Boolean).join('、').replace(/^/, '识别到 '),
  };
}

export function AddNodeBox({ busy, submitLabel = '添加', onSubmit }: {
  busy: boolean; submitLabel?: string; onSubmit: (changes: TopologyChange[]) => void;
}) {
  const [text, setText] = useState('');
  const parsed = useMemo(() => parseNodeInput(text), [text]);
  return (
    <div className="ntc-add">
      <textarea
        className="ui-textarea ntc-add__box" data-autofocus rows={5} value={text} onChange={e => setText(e.target.value)}
        placeholder="粘贴分享链接、Clash 节点配置或订阅地址，链接可一行一个" aria-label="节点内容" spellCheck={false} autoComplete="off"
      />
      <div className="ntc-add__foot">
        <span className="ntc-add__kind" role="status">{parsed?.label}</span>
        <Button size="sm" variant="primary" disabled={!parsed} loading={busy} onClick={() => parsed && onSubmit(parsed.changes)}>{submitLabel}</Button>
      </div>
    </div>
  );
}

export function AddNodeDialog({ busy, onSubmit, onClose }: {
  busy: boolean; onSubmit: (changes: TopologyChange[]) => void; onClose: () => void;
}) {
  return (
    <Dialog title="添加节点" dismiss="form" size="lg" scrimClassName="ntc-dialog-scrim" onClose={onClose}>
      <AddNodeBox busy={busy} onSubmit={onSubmit} />
    </Dialog>
  );
}
