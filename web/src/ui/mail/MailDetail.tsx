import { MailAccounts } from './MailAccounts';
import { MailArchived } from './MailArchived';
import { MailDigests } from './MailDigests';
import { MailReader } from './MailReader';
import { MailSettingsView } from './MailSettings';
import type { MailData } from './useMailData';

export function MailDetail({ data }: { data: MailData }) {
  const { view, settings, saveSettings, client, setDigestTarget, setView, digestTarget, digestSeq,
    locateMessage, stale, loadList, listLimit, accounts, acctErr, presets, reauthId, setReauthId,
    loadAccounts, msg, msgLoading, msgErr, acctById, toggleSeen, seenBusy, selId, openMessage,
    retriage, retriaging, retriageErr } = data;
  return (
    view === 'settings' ? (
      <div className="cz-mail-body cz-mail-body--page">
        <MailSettingsView
          settings={settings}
          onSave={saveSettings}
          onRunDigest={(kind) => client.digestRun(kind)}
          onOpenDigest={(id) => {
            setDigestTarget(id);
            setView('digests');
          }}
        />
      </div>
    ) : view === 'digests' ? (
      <div className="cz-mail-body cz-mail-body--full">
        <MailDigests
          initialDigestId={digestTarget}
          key={digestSeq}
          twoLevel
          loadDigests={client.digests}
          loadDigest={client.digest}
          runDigest={(kind) => client.digestRun(kind)}
          onBatch={(req) => client.batch(req)}
          onOpenMessage={locateMessage}
          onArchived={() => {
            stale.current = true;
            void loadList({ quiet: true, limit: listLimit.current });
          }}
        />
      </div>
    ) : view === 'archived' ? (
      <div className="cz-mail-body cz-mail-body--full">
        <MailArchived
          accounts={accounts ?? []}
          loadArchived={client.archivedList}
          onBatch={(req) => client.batch(req)}
          onChanged={() => {
            stale.current = true;
            void loadList({ quiet: true, limit: listLimit.current });
          }}
        />
      </div>
    ) : view === 'accounts' || !accounts ? (
      <div className="cz-mail-body cz-mail-body--page">
        {acctErr && <div className="cz-mail-err cz-mail-banner" role="alert">{acctErr}</div>}
        {accounts && (
          <MailAccounts
            client={client}
            withUnlock={data.withUnlock}
            accounts={accounts}
            presets={presets}
            startAdding={accounts.length === 0}
            reauthId={reauthId}
            data={data}
            onChanged={() => {
              setReauthId(null);
              void loadAccounts().then((a) => {
                if (a && a.length > 0) {
                  stale.current = true;
                  void loadList();
                  setView('inbox');
                }
              });
            }}
          />
        )}
      </div>
    ) : (
      <MailReader
        message={msg}
        loading={msgLoading}
        error={msgErr}
        account={msg ? acctById.get(msg.accountId) : undefined}
        remoteDefault={settings.remoteImages}
        key={selId}
        attachment={client.attachment}
        twoFaCode={client.twoFaCode}
        onToggleSeen={(s) => void toggleSeen(s)}
        seenBusy={seenBusy}
        onRetry={() => selId && void openMessage(selId)}
        onRetriage={() => void retriage()}
        retriaging={!!msg && retriaging === msg.id}
        retriageError={retriageErr}
      />
    )
  );
}
