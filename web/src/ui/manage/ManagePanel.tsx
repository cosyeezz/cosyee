import { useState } from 'react';
import { createManageClient } from '../../core/manageClient';
import { ManageDialog, type ManageDialogProps } from './ManageDialog';

export default function ManagePanel(props: Omit<ManageDialogProps, 'client'>) {
  const [client] = useState(createManageClient);
  return <ManageDialog {...props} client={client} />;
}
