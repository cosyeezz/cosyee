import { UsageOverview, type UsageOverviewTarget } from '../ledger/UsageOverview';
import { PageHead } from './shell';
import './usage.css';

export interface UsagePageProps { target?: UsageOverviewTarget | null }

export function UsagePage({ target }: UsagePageProps) {
  return <UsageOverview inline key={target ? `${target.backend}:${target.account}` : 'all'} initial={target} onClose={() => {}}
    renderHead={(controls, caption) => <PageHead title="用量" meta={caption}>{controls}</PageHead>} />;
}
