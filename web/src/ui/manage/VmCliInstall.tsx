import { useEffect, useRef, useState } from 'react';
import { ENGINE_LABELS, MAIN_ENGINE_IDS, supportsVm, type VmCliStatus, type VmEngineId } from '@cosyee/shared';
import { Button } from '../kit';
import type { ManageClient } from './client';

function describe(status: VmCliStatus) {
  switch (status.state) {
    case 'missing': return '未安装';
    case 'old': return '已安装旧版，使用时自动更新';
    case 'current': return `已安装 ${status.version}`;
    case 'installing': return `安装中 · ${status.reason}`;
    case 'failed': return `安装失败 · ${status.reason}`;
    case 'fallback': return `更新失败，仍用旧版 · ${status.reason}`;
    case 'unknown': return status.reason;
  }
}

function Row({ client, type, locked }: { client: Pick<ManageClient, 'vmCli'>; type: VmEngineId; locked: boolean }) {
  const [status, setStatus] = useState<VmCliStatus>();
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController>();
  useEffect(() => {
    let timer: number;
    const read = async () => {
      const controller = new AbortController();
      request.current = controller;
      try {
        const next = await client.vmCli(type, 'GET', controller.signal);
        if (!controller.signal.aborted) setStatus(next);
      } catch {
        if (!controller.signal.aborted) setStatus({ state: 'unknown', reason: '读取状态失败' });
      }
    };
    if (!busy && !status) void read();
    else if (!busy && status?.state === 'installing') timer = window.setTimeout(read, 1000);
    return () => { request.current?.abort(); window.clearTimeout(timer); };
  }, [client, type, status, busy]);
  const installing = status?.state === 'installing';
  async function change() {
    setBusy(true);
    try { setStatus(await client.vmCli(type, installing ? 'DELETE' : 'POST')); }
    catch { setStatus({ state: 'failed', reason: '操作失败，请重试' }); }
    finally { setBusy(false); }
  }
  return <div className="cz-am-install">
    <strong>{ENGINE_LABELS[type]}</strong>
    <span role="status" className={status?.state === 'failed' || status?.state === 'fallback' ? 'cz-am-install__err' : undefined}>
      {status ? describe(status) : '正在检查…'}
    </span>
    {status && status.state !== 'current' && !locked && (
      <Button size="sm" loading={busy} disabled={busy} onClick={() => void change()}>
        {installing ? '取消' : status.state === 'old' ? '更新' : status.state === 'failed' || status.state === 'fallback' ? '重试' : '安装'}
      </Button>
    )}
  </div>;
}

export function VmCliInstall({ client, locked }: { client: Pick<ManageClient, 'vmCli'>; locked: boolean }) {
  return <>
    <h4 className="cz-mg-sub">虚拟机命令行</h4>
    {MAIN_ENGINE_IDS.map(type => supportsVm(type)
      ? <Row key={type} client={client} type={type} locked={locked} />
      : <div key={type} className="cz-am-install"><strong>{ENGINE_LABELS[type]}</strong>暂不支持虚拟机，仅可在本机使用</div>)}
  </>;
}
