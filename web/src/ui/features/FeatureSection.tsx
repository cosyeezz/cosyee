import { useEffect, useId, useRef } from 'react';
import { type FeatureControl } from '../../core/features';
import { Fold, revealInPanel, useFoldOpen } from '../context/Fold';
import { Badge, Button, Switch, Text } from '../kit';
import { motionOK } from '../motion/reduced';
import './FeatureSection.css';

export function FeatureSection({ settings, error, busy, save, reload, locate, onLocated }: FeatureControl & {
  locate?: boolean; onLocated?: () => void;
}) {
  const [open, toggle] = useFoldOpen('features');
  const id = useId();
  const section = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!locate || !settings) return;
    if (!open) return toggle();
    const timer = window.setTimeout(() => {
      revealInPanel(section.current, motionOK());
      onLocated?.();
    }, 320);
    return () => window.clearTimeout(timer);
  }, [locate, settings, open, toggle, onLocated]);
  if (!settings && !error) return null;
  const state = settings?.features.observability;
  const restart = state && !state.locked && state.saved !== state.active;
  const label = state?.locked ? '由环境变量固定' : restart ? state.saved ? '重启后开启' : '重启后关闭' : state?.active ? '已生效' : '未开启';
  return <Fold title="运行设置" icon="settings" open={open} onToggle={toggle}
    tone={!state || restart ? 'warn' : 'on'} extra={!state ? '读取失败' : restart ? '重启后生效' : undefined}>
    <div className="cz-features" ref={section}>
      {error && !error.id && <div className="cz-features__failure" role="alert">
        <Text variant="caption">{error.message}</Text><Button size="sm" onClick={reload}>重试</Button>
      </div>}
      {state && <div className="cz-features__row">
        <div className="cz-features__text">
          <div className="cz-features__name">
            <span id={id}>系统健康</span>
            <Badge variant={busy || state.locked ? 'neutral' : restart ? 'warn' : state.active ? 'ok' : 'neutral'}>{busy ? '正在保存…' : label}</Badge>
          </div>
          <Text id={`${id}-hint`} variant="caption" tone="muted">记录服务延迟、资源占用与告警。</Text>
          {error?.id && <Text role="alert" variant="caption" className="cz-features__error">保存失败，{error.message}</Text>}
        </div>
        <Switch size="sm" aria-labelledby={id} aria-describedby={`${id}-hint`} checked={state.saved} disabled={state.locked}
          aria-disabled={!!busy || undefined} onCheckedChange={enabled => { if (!busy) save({ id: 'observability', enabled }); }} />
      </div>}
      {restart && <Text role="status" variant="caption">设置已保存，请在方便时手动重启服务。</Text>}
    </div>
  </Fold>;
}
