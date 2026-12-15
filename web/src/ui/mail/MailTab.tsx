import type { HubTabContext } from '../vault/hub/VaultHub';
import { defaultClient, type MailClient, type View } from './mailClient';
import { useMailData } from './useMailData';
import { MailDetail } from './MailDetail';
import { MailList } from './MailList';
import { MailOverlays } from './MailOverlays';
import { MailRail } from './MailRail';
import './MailPanel.css';

interface Props {
  ctx: HubTabContext;
  client?: MailClient;
  initialView?: View;
  initialSelectMode?: boolean;
}

export function MailTab(props: Props) {
  const { gate } = props.ctx;
  return gate.locked ? null : <UnlockedMail key={gate.generation} {...props} />;
}

function UnlockedMail({ ctx, client = defaultClient, initialView, initialSelectMode }: Props) {
  const data = useMailData(ctx, client, initialView, initialSelectMode);
  return <>
    {ctx.panes(<>{!ctx.mobile && <MailRail data={data} />}<MailList data={data} mobile={ctx.mobile} /></>, <MailDetail data={data} />)}
    <MailOverlays data={data} />
  </>;
}
