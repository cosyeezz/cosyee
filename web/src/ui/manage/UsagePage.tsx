import type { UsageOverviewTarget } from '../ledger/UsageOverview';
import { PageHead } from './shell';

export interface UsagePageProps { target?: UsageOverviewTarget | null }

export function UsagePage(_props: UsagePageProps) {
  return <PageHead title="用量" />;
}
