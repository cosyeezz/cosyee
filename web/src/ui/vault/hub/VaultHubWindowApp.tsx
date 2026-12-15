import { useEffect } from 'react';
import type { PanelWindowProps } from '../../popout/registry';
import { VaultHost } from '../VaultHost';
import { VaultHub } from './VaultHub';
import { windowTarget } from './windowTarget';

export function VaultHubWindowApp({ initialSearch, onTabChange, openEvent, onClose }: PanelWindowProps) {
  const payload = openEvent?.payload as { query?: Record<string, string>; code?: string } | undefined;
  const target = windowTarget(new URLSearchParams(payload?.query ?? initialSearch), openEvent?.seq ?? 0);
  useEffect(() => onTabChange?.(target.tab), [onTabChange, target.tab, target.seq]);
  return (
    <>
      <VaultHub open mode="window" target={target} handoffCode={payload?.code}
        onTabChange={onTabChange} onClose={onClose} />
      <VaultHost />
    </>
  );
}
