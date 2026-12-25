// 上下文面板「全局设置」里的「运行设置」小节：运行位置和功能开关。控件显示已保存的设置，状态文字说明当前是否生效。
import { useEffect, useId, useRef } from 'react';
import { FEATURE_IDS, type EnginePlacement, type FeatureControl, type FeatureId, type FeatureState } from '../../core/features';
import { Fold, revealInPanel, useFoldOpen } from '../context/Fold';
import { Badge, Button, SegmentedControl, Switch, Text, type BadgeVariant } from '../kit';
import { motionOK } from '../motion/reduced';
import './FeatureSection.css';

const LABELS: Record<FeatureId, { name: string; hint: string }> = {
  usageV2: { name: '新用量', hint: '按请求记录用量明细。已有旧账本时，切换前仍以旧账本为准。' },
  observability: { name: '系统健康', hint: '记录服务延迟、资源占用与告警。' },
};

/** 比上下文栏展开动画略长 */
const LOCATE_MS = 320;

const PLACES = [{ value: 'direct', label: '本机' }, { value: 'wsl2', label: '虚拟机' }] as const;
const PLACE_NOTES: Record<EnginePlacement, readonly string[]> = {
  direct: ['直接使用本机网络。还选着节点的账号在本机不能用。'],
  wsl2: [
    '账号在虚拟机里运行，要先在“虚拟机与网络”里选好网络。CodeBuddy 和 DeepSeek Harness 只能直连。',
    '代理默认关闭。本机直连不了外网时先选系统代理，否则下载会失败。',
    '虚拟机打不开时，里面的会话不能用，也不会退回本机。',
  ],
};

const pending = (state: FeatureState) => !state.locked && state.saved !== state.active;

function status(state: FeatureState): [string, BadgeVariant] {
  if (state.locked) return ['由环境变量固定', 'neutral'];
  if (pending(state)) return [state.saved ? '重启后开启' : '重启后关闭', 'warn'];
  return state.active ? ['已生效', 'ok'] : ['未开启', 'neutral'];
}

export function FeatureSection({ settings, error, busy, save, reload, locate = false, onLocated }: FeatureControl & {
  /** 展开并滚到运行位置；完成后调用 onLocated */
  locate?: boolean;
  onLocated?: () => void;
}) {
  const [open, toggle] = useFoldOpen('features');
  const id = useId();
  const placeRef = useRef<HTMLDivElement>(null);
  const ready = !!settings;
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
  if (!settings && !error) return null;
  const { features, placement } = settings ?? {};
  const moving = !!placement && placement.saved !== placement.active;
  const restart = moving || (!!features && FEATURE_IDS.some((key) => pending(features[key])));
  const failed = (key: typeof busy) => error?.id === key && error?.id && (
    <Text role="alert" variant="caption" className="cz-features__error">保存失败，{error.message}</Text>
  );
  return (
    <Fold
      title="运行设置" icon="settings" open={open} onToggle={toggle}
      tone={!placement || restart || placement.problem ? 'warn' : 'on'}
      extra={!placement ? '读取失败' : placement.problem ? '不能运行' : restart ? '重启后生效' : placement.active === 'wsl2' ? '在虚拟机运行' : '在本机运行'}
    >
      <div className="cz-features">
        {error && !error.id && (
          <div className="cz-features__failure" role="alert">
            <Text variant="caption">{error.message}</Text>
            <Button size="sm" onClick={reload}>重试</Button>
          </div>
        )}
        {placement && (
          <div className="cz-features__place" ref={placeRef}>
            <div className="cz-features__name">
              <span id={`${id}-place`}>运行位置</span>
              {busy === 'placement' ? <Badge>正在保存…</Badge>
                : moving && <Badge variant="warn">{placement.saved === 'wsl2' ? '重启后改用虚拟机' : '重启后改用本机'}</Badge>}
            </div>
            {/* 正在保存的这一项不真正禁用控件，否则键盘焦点会丢 */}
            <SegmentedControl
              size="sm" aria-labelledby={`${id}-place`} aria-describedby={`${id}-place-notes`}
              items={PLACES} value={placement.saved} disabled={!!busy && busy !== 'placement'} aria-disabled={busy === 'placement' || undefined}
              onChange={(next) => { if (!busy && next !== placement.saved) save({ placement: next }); }}
            />
            {failed('placement')}
            {placement.problem && <Text role="status" variant="caption" className="cz-features__error">这次不能运行：{placement.problem}</Text>}
            <ul id={`${id}-place-notes`} className="cz-features__notes">
              {PLACE_NOTES[placement.saved].map((note) => <li key={note}><Text variant="caption" tone="muted">{note}</Text></li>)}
            </ul>
          </div>
        )}
        {features && FEATURE_IDS.map((key) => {
          const { name, hint } = LABELS[key];
          const { saved, locked } = features[key];
          const [label, variant] = status(features[key]);
          return (
            <div key={key} className="cz-features__row">
              <div className="cz-features__text">
                <div className="cz-features__name">
                  <span id={`${id}-${key}`}>{name}</span>
                  <Badge variant={variant}>{busy === key ? '正在保存…' : label}</Badge>
                </div>
                <Text id={`${id}-${key}-hint`} variant="caption" tone="muted">{hint}</Text>
                {failed(key)}
              </div>
              <Switch
                size="sm" aria-labelledby={`${id}-${key}`} aria-describedby={`${id}-${key}-hint`}
                checked={saved} disabled={locked || (!!busy && busy !== key)}
                aria-disabled={busy === key || undefined}
                onCheckedChange={(enabled) => { if (!busy) save({ id: key, enabled }); }}
              />
            </div>
          );
        })}
        {restart && <Text role="status" variant="caption">设置已保存，请在方便时手动重启服务。</Text>}
      </div>
    </Fold>
  );
}
