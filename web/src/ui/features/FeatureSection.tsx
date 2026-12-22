// 上下文面板「全局设置」里的「新功能」小节：开关显示已保存的设置，状态文字说明当前是否生效。
import { useId } from 'react';
import { FEATURE_IDS, type FeatureControl, type FeatureId, type FeatureState } from '../../core/features';
import { Fold, useFoldOpen } from '../context/Fold';
import { Badge, Button, Switch, Text, type BadgeVariant } from '../kit';
import './FeatureSection.css';

const LABELS: Record<FeatureId, { name: string; hint: string }> = {
  engineV2: { name: '新引擎', hint: '统一管理各主代理的会话、工具与出口。' },
  usageV2: { name: '新用量', hint: '按请求记录用量明细，与旧用量并行统计。' },
  observability: { name: '系统健康', hint: '记录服务延迟、资源占用与告警。' },
};

const pending = (state: FeatureState) => !state.locked && state.saved !== state.active;

function status(state: FeatureState): [string, BadgeVariant] {
  if (state.locked) return ['由环境变量固定', 'neutral'];
  if (pending(state)) return [state.saved ? '重启后开启' : '重启后关闭', 'warn'];
  return state.active ? ['已生效', 'ok'] : ['未开启', 'neutral'];
}

export function FeatureSection({ features, error, busy, save, reload }: FeatureControl) {
  const [open, toggle] = useFoldOpen('features');
  const id = useId();
  if (!features && !error) return null;
  const restart = !!features && FEATURE_IDS.some((key) => pending(features[key]));
  const active = features ? FEATURE_IDS.filter((key) => features[key].active).length : 0;
  return (
    <Fold
      title="新功能" icon="star" open={open} onToggle={toggle}
      tone={!features || restart ? 'warn' : active ? 'on' : 'off'}
      extra={!features ? '读取失败' : restart ? '重启后生效' : active ? `${active} 项已生效` : '未开启'}
    >
      <div className="cz-features">
        {error && !error.id && (
          <div className="cz-features__failure" role="alert">
            <Text variant="caption">{error.message}</Text>
            <Button size="sm" onClick={reload}>重试</Button>
          </div>
        )}
        {features && FEATURE_IDS.map((key) => {
          const { name, hint } = LABELS[key];
          const [label, variant] = status(features[key]);
          const failed = error?.id === key ? error.message : undefined;
          return (
            <div key={key} className="cz-features__row">
              <div className="cz-features__text">
                <div className="cz-features__name">
                  <span id={`${id}-${key}`}>{name}</span>
                  <Badge variant={variant}>{busy === key ? '正在保存…' : label}</Badge>
                </div>
                <Text id={`${id}-${key}-hint`} variant="caption" tone="muted">{hint}</Text>
                {failed && <Text role="alert" variant="caption" className="cz-features__error">保存失败，{failed}</Text>}
              </div>
              <Switch
                size="sm" aria-labelledby={`${id}-${key}`} aria-describedby={`${id}-${key}-hint`}
                // 正在保存的这一个不真正禁用，否则键盘焦点会丢
                checked={features[key].saved} disabled={features[key].locked || (!!busy && busy !== key)}
                aria-disabled={busy === key || undefined}
                onCheckedChange={(enabled) => { if (!busy) save(key, enabled); }}
              />
            </div>
          );
        })}
        {restart && <Text role="status" variant="caption">设置已保存，请在方便时手动重启服务。</Text>}
      </div>
    </Fold>
  );
}
