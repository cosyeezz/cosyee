import { Menu } from '../menus/Menu';
import { MailBatchDialog } from './MailBatchDialog';
import { exitSelection } from './mailSelection';
import type { MailData } from './useMailData';

export function MailOverlays({ data }: { data: MailData }) {
  const { rowMenu, rowMenuItems, setRowMenu, batchDialog, client, setBatchNotice, formatBatchResult,
    selId, closeReader, setSel, loadList, listLimit, setBatchDialog } = data;
  return (
    <>
      {rowMenu && (
        <Menu
          anchor={rowMenu.anchor ?? null}
          at={rowMenu.at}
          placement="bottom"
          align="end"
          items={rowMenuItems}
          onClose={() => setRowMenu(null)}
        />
      )}

      {batchDialog && (
        <MailBatchDialog
          target={batchDialog}
          onBatch={(req) => client.batch(req)}
          onDone={(res) => {
            setBatchNotice(formatBatchResult('archive', res));
            if (selId) closeReader();
            setSel(exitSelection());
            void loadList({ quiet: true, limit: listLimit.current });
          }}
          onClose={() => setBatchDialog(null)}
        />
      )}
    </>
  );
}
