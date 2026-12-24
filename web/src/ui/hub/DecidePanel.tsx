// 决定卡：必须由用户选，没有倒计时；每个选项写明后果。
import { Icon } from '../icons/Icon';
import { PanelFrame } from './PanelFrame';
import type { DecideEntry, HubAction, HubItem } from './types';

export function DecidePanel({ entry, item, onAction }: { entry: DecideEntry; item?: HubItem; onAction?: (a: HubAction) => void }) {
  if (entry.settled) return <PanelFrame label="你的决定" settled={entry.settled} />;
  return (
    <PanelFrame label="需要你决定" waiting itemId={entry.itemId} title={item?.title} aside={item?.project}>
      <p className="cz-hub-result__concl">{entry.question}</p>
      <div className="cz-hub-choices">
        {entry.options.slice(0, 3).map((o) => (
          <button
            key={o.id}
            type="button"
            className={`cz-hub-choice${o.danger ? ' is-danger' : ''}`}
            disabled={!onAction}
            onClick={() => onAction?.({ type: 'decide', key: entry.key, optionId: o.id })}
          >
            <span className="cz-hub-choice__name">{o.label}</span>
            <span className="cz-hub-choice__effect">{o.effect}</span>
            <Icon name="chevron-right" size={14} />
          </button>
        ))}
      </div>
    </PanelFrame>
  );
}
