import { useEffect, useRef, useState } from 'react';
import type { DirectExperience } from '@cosyee/shared';
import { canUseLocalDirect, experienceRequest, type ExperienceRequest } from '../../core/direct';
import { Button } from '../kit';
import { formatAbsoluteTime } from '../sidebar/formatTime';
import './DirectExperiences.css';

interface Props {
  kick: number;
  request?: ExperienceRequest;
}

export function DirectExperiences({ kick, request = canUseLocalDirect() ? experienceRequest : undefined }: Props) {
  const [items, setItems] = useState<DirectExperience[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<DirectExperience | 'all' | null>(null);
  const [limit, setLimit] = useState(10);
  const writing = useRef(false);
  const seq = useRef(0);

  async function load(action?: Parameters<ExperienceRequest>[0], id?: string) {
    if (!request || writing.current) return;
    const token = ++seq.current;
    writing.current = !!action;
    setBusy(true);
    setError('');
    setConfirm(null);
    try {
      const result = await request(action, id);
      if (!Array.isArray(result?.items)) throw new Error('本机服务暂不支持直连经验');
      if (token === seq.current) setItems(result.items);
    } catch (e) {
      if (token === seq.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      writing.current = false;
      if (token === seq.current) setBusy(false);
    }
  }
  useEffect(() => { void load(); }, [kick, request]);

  const confirmation = confirm && <div className="direct-history__row" role="alert">
    <div className="direct-history__info">{confirm === 'all' ? '清空全部个人经验？' : `删除「${confirm.title}」？`}无法撤销，不影响当前连接和出厂策略。</div>
    <Button size="sm" onClick={() => setConfirm(null)}>取消</Button>
    <Button size="sm" variant="danger" onClick={() => void (confirm === 'all' ? load('clear') : load('delete', confirm.id))}>
      {confirm === 'all' ? '确认清空' : '确认删除'}
    </Button>
  </div>;

  return (
    <section className="cz-evolve-sec direct-history">
      <h3 className="cz-evolve-sec__title">我的直连经验<em>{items.length}</em>
        {!!items.length && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm('all')}>清空</Button>}
      </h3>
      {confirm === 'all' && confirmation}
      {!request ? <div>请在本机客户端管理直连经验</div>
        : error ? <div role="alert">{error} <Button size="sm" onClick={() => void load()}>重新加载</Button></div>
        : !items.length && <div className="cz-evolve-sec__empty">{busy ? '读取中…' : '暂无经验。AI 协助恢复直连后，验证有效的方法会保存在这里。'}</div>}
      {items.slice(0, limit).map(item => (
        <div key={item.id} className="direct-history__row">
          <div className="direct-history__info">
            <strong>{item.title}</strong> · {item.enabled ? '已启用' : '已停用'}
            <div>{item.peer} · {item.manual ? 'AI 待复核 · 仅供参考' : 'AI 经验 · 可自动复验'}</div>
            <div>成功 {item.successes} 次 · 失败 {item.failures} 次 · {formatAbsoluteTime(item.updatedAt)} 更新</div>
          </div>
          <Button size="sm" disabled={busy} onClick={() => void load(item.enabled ? 'disable' : 'enable', item.id)}>{item.enabled ? '停用' : '启用'}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm(item)}>删除</Button>
          {confirm === item && confirmation}
        </div>
      ))}
      {items.length > limit && <Button size="sm" onClick={() => setLimit(limit + 10)}>显示更多</Button>}
    </section>
  );
}
