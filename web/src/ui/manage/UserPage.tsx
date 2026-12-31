import type { ManageClient } from './client';
import { PageHead } from './shell';

export interface UserPageProps { client: ManageClient }

export function UserPage(_props: UserPageProps) {
  return <PageHead title="用户" />;
}
