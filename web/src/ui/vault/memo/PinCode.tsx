import { formatTotpCode } from '../../../core/twofa/totp';
import type { VaultMemoClient } from '../../../core/vault/memoClient';
import { CountdownRing } from '../../twofa/CountdownRing';
import { usePinOtp } from './usePinOtp';

export function PinCode({ client, itemId, id, period }: {
  client: VaultMemoClient;
  itemId: string;
  id: string;
  period: number;
}) {
  const { code, error } = usePinOtp(client, itemId, id, period);
  if (error) return <span className="vh-dim" title={error}>取码失败</span>;
  return <>
    <span className="cz-2fa-code">{code ? formatTotpCode(code) : '··· ···'}</span>
    <CountdownRing period={period} />
  </>;
}
