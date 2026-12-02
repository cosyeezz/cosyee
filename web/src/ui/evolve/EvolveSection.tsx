// 上下文面板「自我优化」小节：全局开关、说明文字、待处理问题概况与「打开面板」入口。
// 风格与「视频」节一致，使用面板已有的 Fold 与 Switch 组件；有对象达到阈值且开关开启时在节标题旁显示强调色圆点。
import { useState } from 'react';
import type { EvolveSummary } from '@cosyee/shared';
import { Fold } from '../context/Fold';
import { Switch } from '../context/Switch';
import { Icon } from '../icons/Icon';
import './EvolveSection.css';

export interface EvolveSectionProps {
  /** 来自 useEvolveFeed 的最新摘要；未加载到时为 null */
  summary: EvolveSummary | null;
  /** 打开自我优化面板 */
  onOpen?: () => void;
  /** 切换全局自我优化开关；不传时开关禁用 */
  onToggle?: (enabled: boolean) => void | Promise<void>;
}

export function EvolveSection({ summary, onOpen, onToggle }: EvolveSectionProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const enabled = summary?.enabled ?? true;
  const dueCount = summary?.due.length ?? 0;
  const targetCount = summary?.targets.length ?? 0;
  const totalIssues = summary ? summary.targets.reduce((n, t) => n + t.count, 0) : 0;

  const extra = !enabled
    ? '已关闭'
    : dueCount > 0
      ? `${dueCount} 项待优化`
      : totalIssues > 0
        ? `${totalIssues} 次问题`
        : summary
          ? '已开启'
          : undefined;

  const handleToggle = () => {
    if (!onToggle || busy) return;
    const res = onToggle(!enabled);
    if (res && typeof (res as Promise<void>).finally === 'function') {
      setBusy(true);
      void (res as Promise<void>).catch(() => {}).finally(() => setBusy(false));
    }
  };

  return (
    <Fold
      title="自我优化"
      icon="wand"
      hue={75}
      dot={enabled && dueCount > 0}
      tone={!enabled ? 'off' : undefined}
      extra={extra}
      open={open}
      onToggle={() => setOpen((v) => !v)}
    >
      <div className="cz-eset">
        <div className="cz-eset__row">
          <span className="cz-eset__label">启用自我优化</span>
          <Switch
            on={enabled}
            label={`${enabled ? '关闭' : '开启'}自我优化`}
            title={enabled ? '已开启：监控内置能力运行并收集问题' : '已关闭：暂停监控与问题记录'}
            disabled={!onToggle || busy}
            onChange={handleToggle}
          />
        </div>

        <p className="cz-eset__desc">
          {enabled
            ? '自动监控内置技能与委派运行状态并收集问题，修改始终由你确认后才生效。'
            : '已暂停监控、问题收集与提醒；新会话不再附带问题记录说明，已有记录仍可查看。'}
        </p>

        {enabled && (
          <div className={`cz-eset__stat${dueCount > 0 ? ' is-due' : ''}`}>
            {!summary ? (
              <span className="cz-eset__stat-muted">正在读取问题概况…</span>
            ) : dueCount > 0 ? (
              <>
                <span className="cz-eset__stat-main">
                  <span className="cz-eset__dot" aria-hidden="true" />
                  <strong>{dueCount}</strong> 个对象达到优化阈值
                </span>
                <span className="cz-eset__stat-sub">共 {totalIssues} 次未处理问题</span>
              </>
            ) : totalIssues > 0 ? (
              <span className="cz-eset__stat-main">
                {targetCount} 个对象有 <strong>{totalIssues}</strong> 次未处理问题
              </span>
            ) : (
              <span className="cz-eset__stat-muted">暂无待处理问题</span>
            )}
          </div>
        )}

        <div className="cz-eset__acts">
          <button
            type="button"
            className={`cz-ctx__btn cz-ctx__btn--block cz-eset__open${enabled && dueCount > 0 ? ' is-due' : ''}`}
            disabled={!onOpen}
            aria-haspopup="dialog"
            onClick={onOpen}
          >
            <Icon name="wand" size={14} />
            <span>打开面板</span>
          </button>
        </div>
      </div>
    </Fold>
  );
}
