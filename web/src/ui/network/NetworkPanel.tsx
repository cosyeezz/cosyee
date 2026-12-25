import { useCallback, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../icons/Icon';
import { useMorph } from '../motion/morph';
import { useDismiss } from '../sidebar/useDismiss';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { NetworkTopology } from '../evolve/topology/NetworkTopology';
import '../context/ContextPanel.css';
import '../sidebar/Sidebar.css';
import '../evolve/EvolvePanel.css';
import './NetworkPanel.css';

export interface NetworkPanelProps {
  onClose: () => void;
  /** 打开后直接定位到这个账号（topologyMemberKey） */
  member?: string;
}

export function NetworkPanel({ onClose, member }: NetworkPanelProps) {
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  const close = useCallback(() => requestClose(onClose), [requestClose, onClose]);

  useFocusTrap(panelRef);
  useDismiss(true, panelRef, close);

  useEffect(() => {
    if (!panelRef.current?.contains(document.activeElement)) {
      panelRef.current?.focus({ preventScroll: true });
    }
  }, []);

  return createPortal(
    <div ref={scrimRef} className="cz-evolve__scrim cz-modal-scrim">
      <div
        ref={panelRef}
        className="cz-evolve cz-modal"
        role="dialog"
        aria-modal="true"
        aria-label="虚拟机与网络"
        tabIndex={-1}
      >
        <header className="cz-evolve__head">
          <div className="cz-evolve__title">
            <span className="cz-evolve__title-ico"><Icon name="globe" size={15} /></span>
            <h2>虚拟机与网络</h2>
          </div>
          <div className="cz-evolve__head-acts">
            <button type="button" className="cz-evolve-icon-btn" aria-label="关闭" title="关闭" onClick={close}>
              <Icon name="close" size={14} />
            </button>
          </div>
        </header>
        <div className="cz-netpanel__body">
          <NetworkTopology active focusMember={member} />
        </div>
      </div>
    </div>,
    document.body,
  );
}
