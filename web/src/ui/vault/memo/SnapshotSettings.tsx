import { useEffect, useRef, useState } from 'react';
import { api } from '../../../core/api';
import { Button, Dialog, SettingRow, TextField } from '../../kit';
import type {
  SnapshotRequest, SnapshotRecord, SnapshotRestorePreview, SnapshotStatusResponse,
  SnapshotDestinationCheck, VaultRestoreRemoteDiff,
} from '../../../../../shared/src/snapshot';

const request = (input: SnapshotRequest) => api.vaultSnapshots(input);
const date = (v?: string) => v ? new Date(v).toLocaleString() : '暂无';
const size = (n?: number) => n == null ? '未知' : Math.ceil(n / 1024).toLocaleString() + ' KB';

export function SnapshotSettings() {
  const [status, setStatus] = useState<SnapshotStatusResponse>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [records, setRecords] = useState<SnapshotRecord[]>();
  const [target, setTarget] = useState('');
  const [check, setCheck] = useState<SnapshotDestinationCheck>();
  const [code, setCode] = useState('');
  const [preview, setPreview] = useState<SnapshotRestorePreview>();
  const previewTrigger = useRef<HTMLButtonElement | null>(null);
  const closePreview = () => {
    setPreview(undefined);
    setCode('');
    previewTrigger.current?.focus({ preventScroll: true });
  };
  const [diff, setDiff] = useState<VaultRestoreRemoteDiff>();
  const [selection, setSelection] = useState('');
  const run = async (task?: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await task?.();
      setStatus(await request({ action: 'status' }));
    } catch (e) { setError(e instanceof Error ? e.message : '快照操作失败'); }
    finally { setBusy(false); }
  };
  useEffect(() => { void run(); }, []);
  const review = status?.restoreSession?.phase === 'offline_review';
  const remote = status?.config.remote;
  const restore = async () => {
    if (!preview?.integrityOk) return;
    const { snapshotId, deviceId, source } = preview.snapshot;
    await request({ action: 'restore', snapshotId, deviceId, source, recoveryCode: code || undefined, previewToken: preview.previewToken, confirm: true });
    setPreview(undefined);
    setCode('');
    setRecords(undefined);
    setDiff(undefined);
  };
  return <section className="cz-vault-settings__group" aria-label="整库加密备份">
    <h3 className="cz-vault-settings__group-title">整库加密备份 · {status?.modeLabel ?? '读取中'}</h3>
    {error && !preview && <p role="alert">{error}</p>}
    {!status && !busy && <Button onClick={() => void run()}>重新读取</Button>}
    {status && <>
      <p>分片同步 {date(status.lastShardSyncAt)} · 整库快照 {date(status.lastSuccessAt)}</p>
      <p>来源 {status.lastSourceDeviceId || '暂无'} · {size(status.lastSizeBytes)} · 保留 {status.config.retention.daily} 个日版本、{status.config.retention.weekly} 个周版本</p>
      {status.lastError && <p role="alert">{status.lastError}</p>}
      <p>整库密文包含本机字段和历史记录。恢复码、设备密钥、浏览器目录及外部文件需另行保管。</p>
      {review ? <>
        <strong>离线复核中，自动同步已暂停</strong>
        <Button disabled={busy} onClick={() => void run(async () => {
          setDiff(undefined);
          const r = await request({ action: 'restore.remoteDiff' });
          if (!r.diff) throw new Error('暂时无法获取远端差异，请保持离线');
          setDiff(r.diff);
        })}>预览远端差异</Button>
        {diff && <>
          <p>仅本机 {diff.localOnlyItems} · 仅远端 {diff.remoteOnlyItems} · 修改 {diff.modifiedItems}</p>
          <Button disabled={busy} onClick={() => void run(async () => {
            await request({ action: 'restore.complete', mode: 'merge' });
            setDiff(undefined);
          })}>逐条合并并恢复同步</Button>
          <details><summary>指定条目恢复为新修订</summary>
            <TextField aria-label="条目 ID" placeholder="多个 ID 用逗号分隔" value={selection} onChange={e => setSelection(e.target.value)} />
            <Button disabled={busy || !selection.trim()} onClick={() => void run(async () => {
              await request({ action: 'restore.complete', mode: 'promote_selected', itemIds: selection.split(',').map(v => v.trim()).filter(Boolean) });
              setDiff(undefined);
            })}>确认生成新修订</Button>
          </details>
        </>}
        <TextField type="password" autoComplete="off" aria-label="原库恢复码" placeholder="重启后跨密钥回退需原库恢复码" value={code} onChange={e => setCode(e.target.value)} />
        <Button disabled={busy} onClick={() => void run(async () => {
          await request({ action: 'restore.rollback', recoveryCode: code || undefined });
          setCode('');
        })}>回退到替换前</Button>
      </> : <>
        <SettingRow label="本机一致性快照">
          <Button size="sm" disabled={busy} onClick={() => void run(async () => {
            await request({ action: 'create' });
            setRecords(undefined);
          })}>立即备份</Button>
          <Button size="sm" disabled={busy} onClick={() => void run(async () => {
            setRecords((await request({ action: 'list' })).snapshots);
          })}>查看恢复点</Button>
        </SettingRow>
        {records && <>
          <p>仅显示完整恢复点。另机恢复需填写恢复码。</p>
          <TextField type="password" autoComplete="off" aria-label="恢复码" value={code} onChange={e => setCode(e.target.value)} />
          {!records.length && <p>暂无可用恢复点</p>}
          {records.map(({ snapshotId, source, deviceId, createdAt }) =>
            <SettingRow key={[source, deviceId, snapshotId].join('/')} label={date(createdAt) + ' · ' + deviceId + (source === 'local' ? ' · 本机' : ' · 远端')}>
              <Button size="sm" aria-disabled={busy} onClick={event => {
                if (busy) return;
                previewTrigger.current = event.currentTarget;
                void run(async () => setPreview(await request({
                  action: 'preview', snapshotId, source, deviceId, recoveryCode: code || undefined,
                })));
              }}>隔离预检</Button>
            </SettingRow>)}
        </>}
        <details>
          <summary>远端备份设置</summary>
          {remote?.enabled ? <SettingRow label={remote.target ?? '已启用'}>
            <Button disabled={busy} onClick={() => void run(async () => {
              await request({ action: 'config.update', config: { remote: { enabled: false } } });
              setCheck(undefined);
            })}>改为仅本地</Button>
          </SettingRow> : <>
            <TextField value={target} aria-label="独立私有备份目录" placeholder="已挂载的私有备份目录"
              onChange={e => { setTarget(e.target.value); setCheck(undefined); }} disabled={busy} />
            <Button disabled={busy || !target.trim()} onClick={() => void run(async () => setCheck(
              await request({ action: 'remote.verify', config: { kind: 'directory', target: target.trim() } })
            ))}>核验目的地和容量</Button>
            {check && <p>{check.error || '可用空间 ' + size(check.availableBytes)}</p>}
            {check?.ok && check.supportsRetention && <Button disabled={busy} onClick={() => void run(async () => {
              await request({ action: 'config.update', config: { remote: { enabled: true, kind: 'directory',
                target: target.trim(), acknowledgedLocalFieldsUpload: true } } });
            })}>同意本机字段随密文上传并启用</Button>}
          </>}
        </details>
      </>}
    </>}
    {preview && <Dialog scrimClassName="cz-login-dialog-scrim" title="确认替换整个隐私库" size="md" busy={busy} dismiss="form"
      onClose={closePreview} footer={<>
        <Button disabled={busy} onClick={closePreview}>取消</Button>
        <Button variant="danger" disabled={busy || !preview.integrityOk} onClick={() => void run(restore)}>确认替换并离线复核</Button>
      </>}>
      <strong>{preview.snapshot.deviceId} · {date(preview.snapshot.createdAt)}</strong>
      <p>恢复点之后的修改可能丢失。替换前保存回退副本，替换后需重新核对本机身份。</p>
      <p>{preview.warning} 预检有效至 {date(preview.previewExpiresAt)}</p>
      {(['accounts','sites','rules'] as const).map((key, i) => <p key={key}>
        {['账号','网站','规则'][i]} {preview.counts.current?.[key] ?? '未知'} → {preview.counts.snapshot[key]}
      </p>)}
      {preview.missingExternalDeps.map(d => <p key={d.id}>{d.label} · {d.note}</p>)}
      {error && <p role="alert">{error}</p>}
    </Dialog>}
  </section>;
}
