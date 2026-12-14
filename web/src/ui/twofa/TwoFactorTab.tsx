import type { HubTabContext } from '../vault/hub/VaultHub';
import { useTwoFactorTab, type TwoFactorOptions } from './useTwoFactorTab';
import { TwoFactorList } from './TwoFactorList';
import { TwoFactorDetail } from './TwoFactorDetail';
import { TwoFactorOverlays } from './TwoFactorOverlays';
import './TwoFactorPanel.css';

export function TwoFactorTab({ ctx, ...options }: TwoFactorOptions & { ctx: HubTabContext }) {
  const state = useTwoFactorTab(ctx, options);
  return <>
    {ctx.panes(<TwoFactorList state={state} />, <TwoFactorDetail state={state} />)}
    <TwoFactorOverlays state={state} />
  </>;
}
