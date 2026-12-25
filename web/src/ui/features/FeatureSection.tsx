// 上下文面板「全局设置」里的「新功能」小节：开关显示已保存的设置，状态文字说明当前是否生效。
import { Fragment, useEffect, useId, useRef } from 'react';
import { FEATURE_IDS, type EnginePlacement, type FeatureControl, type FeatureId, type FeatureState } from '../../core/features';
import { Fold, revealInPanel, useFoldOpen } from '../context/Fold';
import { Badge, Button, SegmentedControl, Switch, Text, type BadgeVariant } from '../kit';
import { motionOK } from '../motion/reduced';
import './FeatureSection.css';

const LABELS: Record<FeatureId, { name: string; hint: string }> = {
  engineV2: { name: '新引擎', hint: '统一管理各主代理的会话、工具与出口。' },
  usageV2: { name: '新用量', hint: '按请求记录用量明细。已有旧账本时，切换前仍以旧账本为准。' },
  observability: { name: '系统健康', hint: '记录服务延迟、资源占用与告警。' },
};

/** 比上下文栏展开动画略长 */
const LOCATE_MS = 320;

const PLACES = [{ value: 'direct', label: '本机' }, { value: 'wsl2', label: '虚拟机' }] as const;
const PLACE_NOTES: Record<EnginePlacement, readonly string[]> = {
  direct: ['直接使用本机网络。'],
  wsl2: [
    '虚拟机里只有 Codex 与 Pi。',
    '每个账号都要先在“虚拟机与网络”里绑定出口。',
    '代理默认关闭。本机直连不了外网时先选系统代理，否则下载会失败。',
    '虚拟机打不开时，服务照常启动，但虚拟机里的会话不能用，也不会退回本机。需要改回时，先到“虚拟机与网络”解除绑定，再在这里改为本机。服务启动不了时，设置环境变量 COSYEE_ENGINE_V2=off 启动。',
  ],
};

/** 当前已启用，但下次启动会换位置 */
const moving = ({ saved, active, placement }: FeatureState) =>
  !!placement && saved && active && placement.saved !== placement.active;
const pending = (state: FeatureState) => !state.locked && (state.saved !== state.active || moving(state));

function status(state: FeatureState): [string, BadgeVariant] {
  if (state.locked) return ['由环境变量固定', 'neutral'];
  if (pending(state) && moving(state)) return [state.placement?.saved === 'wsl2' ? '重启后改用虚拟机' : '重启后改用本机', 'warn'];
  if (pending(state)) return [state.saved ? '重启后开启' : '重启后关闭', 'warn'];
  return state.active ? ['已生效', 'ok'] : ['未开启', 'neutral'];
}

export function FeatureSection({ features, error, busy, save, reload, locate = false, onLocated }: FeatureControl & {
  /** 展开并滚到运行位置；完成后调用 onLocated */
  locate?: boolean;
  onLocated?: () => void;
}) {
  const [open, toggle] = useFoldOpen('features');
  const id = useId();
  const placeRef = useRef<HTMLDivElement>(null);
  const ready = !!features;
  useEffect(() => {
    if (!locate || !ready) return;
    if (!open) return toggle();
    // 等面板滑出、小节展开完再滚，否则量到的位置不对
    const timer = window.setTimeout(() => {
      revealInPanel(placeRef.current, motionOK());
      placeRef.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"], button[aria-pressed="true"]')?.focus({ preventScroll: true });
      onLocated?.();
    }, LOCATE_MS);
    return () => window.clearTimeout(timer);
  }, [locate, ready, open, toggle, onLocated]);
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
          const { saved, active, locked, placement } = features[key];
          const place = placement && (saved || active) ? (locked && placement.active) || placement.saved : undefined;
          // 正在保存的这一项不真正禁用控件，否则键盘焦点会丢
          const disabled = locked || (!!busy && busy !== key);
          return (
            <Fragment key={key}>
              <div className="cz-features__row">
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
                  checked={saved} disabled={disabled}
                  aria-disabled={busy === key || undefined}
                  onCheckedChange={(enabled) => { if (!busy) save(key, enabled); }}
                />
              </div>
              {place && (
                <div className="cz-features__place" ref={placeRef}>
                  <SegmentedControl
                    size="sm" aria-label="新引擎运行位置" aria-describedby={`${id}-place`}
                    items={PLACES} value={place} disabled={disabled} aria-disabled={busy === key || undefined}
                    onChange={(next) => { if (!busy && next !== place) save(key, saved, next); }}
                  />
                  {placement?.problem && <Text role="status" variant="caption" className="cz-features__error">这次不能运行：{placement.problem}</Text>}
                  <ul id={`${id}-place`} className="cz-features__notes">
                    {PLACE_NOTES[place].map((note) => <li key={note}><Text variant="caption" tone="muted">{note}</Text></li>)}
                  </ul>
                </div>
              )}
            </Fragment>
          );
        })}
        {restart && <Text role="status" variant="caption">设置已保存，请在方便时手动重启服务。</Text>}
      </div>
    </Fold>
  );
}
