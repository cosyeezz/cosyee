import type { AccountKind, ManagedAccountView } from '@cosyee/shared';
import type { ManageClient } from './client';
import { PageHead } from './shell';
import type { PageNotice, RunManageTask } from './types';

export interface ModelsPageProps {
  accounts: ManagedAccountView[];
  client: ManageClient;
  busyKeys: ReadonlySet<string>;
  runTask: RunManageTask;
  notice: PageNotice | null;
  onAdd: (kind: AccountKind) => void;
}

export function ModelsPage(_props: ModelsPageProps) {
  return <PageHead title="模型配置" />;
}
