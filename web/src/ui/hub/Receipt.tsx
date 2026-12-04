// 派活回执：一行，说明投到哪、复用还是新开；点开事项详情
import { Icon } from '../icons/Icon';

export interface ReceiptProps {
  id?: number;
  title: string;
  machine?: string;
  how: string;
  onOpen?: (id: number) => void;
}

export function Receipt({ id, title, machine, how, onOpen }: ReceiptProps) {
  const body = (
    <>
      <Icon name="arrow-right" size={12} className="cz-hub-receipt__ic" />
      {id != null && <span className="cz-hub-receipt__id">#{id}</span>}
      <span className="cz-hub-receipt__title">{title}</span>
      <span className="cz-hub-receipt__meta">{machine ? `${machine} · ${how}` : how}</span>
    </>
  );
  if (id == null || !onOpen) return <div className="cz-hub-receipt is-static">{body}</div>;
  return (
    <button type="button" className="cz-hub-receipt" onClick={() => onOpen(id)}>
      {body}
    </button>
  );
}
