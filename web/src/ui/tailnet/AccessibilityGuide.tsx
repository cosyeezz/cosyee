import { useState } from 'react';
import type { RemoteResult } from '@cosyee/shared';
import { Button } from '../kit';
import './TailnetPanel.css';

interface Props {
  nodeId: string;
  /** 服务端返回的说明（已打开 Windows App，可以先双击书签连接） */
  message?: string;
  remoteConnect: (nodeId: string) => Promise<RemoteResult>;
  remoteAction: (nodeId: string, action: 'open-accessibility') => Promise<RemoteResult>;
  /** 重试连接成功且不再需要引导时调用，message 用来弹提示 */
  onResolved: (message: string) => void;
  onClose: () => void;
}

/** Mac 没给 Cosyee 辅助功能权限，书签没能自动按下时的授权引导（connect 返回 guide=accessibility） */
export default function AccessibilityGuide({ nodeId, message, remoteConnect, remoteAction, onResolved, onClose }: Props) {
  const [busy, setBusy] = useState<'open' | 'retry' | null>(null);
  const [note, setNote] = useState(message ?? '');
  const [error, setError] = useState('');
  const run = async (kind: 'open' | 'retry') => {
    setBusy(kind);
    setError('');
    try {
      if (kind === 'open') {
        setNote((await remoteAction(nodeId, 'open-accessibility')).message);
        return;
      }
      const r = await remoteConnect(nodeId);
      if (r.guide === 'accessibility') setNote(r.message);
      else onResolved(r.message);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div role="group" aria-label="辅助功能授权引导">
      <div className="cz-tn-cred__title">Cosyee 没有辅助功能权限，没法自动进入书签</div>
      <ol className="cz-ag__steps">
        <li>点下面按钮打开 系统设置 → 隐私与安全性 → 辅助功能。</li>
        <li>列表里已有 Cosyee 的，选中后点「−」删掉（重新构建后旧授权会失效，只拨开关不管用）。</li>
        <li>点「+」添加 /Applications/Cosyee.app 并打开开关。</li>
        <li>回来点「重试连接」，仍不行就重启 Cosyee。</li>
      </ol>
      <div className="cz-tn-cred__hint">{error || note || 'Windows App 已经打开，现在也可以直接双击书签连接。'}</div>
      <div className="cz-tn-cred__acts">
        <Button size="sm" variant="ghost" onClick={onClose} disabled={busy !== null}>
          关闭
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void run('open')} disabled={busy !== null}>
          打开辅助功能设置
        </Button>
        <Button size="sm" onClick={() => void run('retry')} disabled={busy !== null}>
          重试连接
        </Button>
      </div>
    </div>
  );
}
