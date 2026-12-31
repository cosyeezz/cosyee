import type { ManageClient } from './client';
import { PageHead } from './shell';

export interface UsagePageProps { client: ManageClient }

export function UsagePage(_props: UsagePageProps) {
  return <PageHead title="用量" />;
}
