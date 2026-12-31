import type { ManageClient } from './client';
import { PageHead } from './shell';

export interface ModelsPageProps { client: ManageClient }

export function ModelsPage(_props: ModelsPageProps) {
  return <PageHead title="模型配置" />;
}
