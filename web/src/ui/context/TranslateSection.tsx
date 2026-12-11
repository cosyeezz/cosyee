// 上下文栏「翻译」小节（全局）：选一个专用于选中翻译的子代理（账号类型 + 模型，不开思考、不带工具），
// 以及是否常驻热进程。状态（预热中 / 就绪 / 翻译中 / 出错）由服务端 WS translate.state 推送，
// MainApp 转发成 window 事件 cosyee:translate-state。协议见 shared/src/translate.ts。
import { useCallback, useEffect, useRef, useState } from 'react';
import { TRANSLATE_LANGS, backendForGroup, translateLangLabel, type DelegateAccountGroup, type SubagentRoute, type TranslateConfig, type TranslateLang, type TranslateRoute, type TranslateState } from '@cosyee/shared';
import { translateApi } from '../../core/translateApi';
import { BrandIcon } from '../icons/BrandIcon';
import type { MenuEntry } from '../menus/Menu';
import { StatusDot, type StatusDotTone } from '../kit';
import { Fold, useFoldOpen, type FoldTone } from './Fold';
import { Switch } from './Switch';
import {
  Pick as RoutePick, brandOf, buildGroupMenuItems, buildRouteControls, formatRouteSummary, resolveGroupDefaultAccountId,
} from './routeControls';
import type { SubagentsProps } from './Subagents';
import './TranslateSection.css';

export const TRANSLATE_STATE_EVENT = 'cosyee:translate-state';

type ModelSource = Pick<SubagentsProps, 'state' | 'modelList' | 'modelMap' | 'claudeModels' | 'onLoadClaudeModels' | 'delegateModels' | 'onLoadDelegateModels'>;

const toSub = (r: TranslateRoute): SubagentRoute => ({ backend: r.backend, group: r.group, model: r.model, effort: null });
const fromSub = (r: SubagentRoute): TranslateRoute => ({ backend: r.backend, group: r.group, model: r.model });

const langItems = (cur: TranslateLang, onPick: (l: TranslateLang) => void, disabled?: TranslateLang): MenuEntry[] =>
  TRANSLATE_LANGS.map((l) => ({ key: l.code, label: l.label, checked: l.code === cur, disabled: l.code === disabled, onSelect: () => onPick(l.code) }));

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function statusView(s: TranslateState | null): { tone: StatusDotTone; text: string } {
  if (!s || !s.config.route) return { tone: 'muted', text: '未选择翻译子代理' };
  switch (s.status) {
    case 'starting': return { tone: 'warn', text: '正在预热…' };
    case 'ready': return { tone: 'ok', text: s.config.warm ? '热进程就绪' : '就绪（按需启动）' };
    case 'busy': return { tone: 'accent', text: '翻译中' };
    case 'error': return { tone: 'danger', text: s.error ? `出错：${s.error}` : '出错' };
    default: return { tone: 'muted', text: s.config.warm ? '未启动' : '按需启动' };
  }
}

export function TranslateSection({ sub }: { sub: ModelSource }) {
  const [open, toggleOpen] = useFoldOpen('translate');
  const [state, setState] = useState<TranslateState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    let alive = true;
    translateApi.config().then((s) => { if (alive) setState(s); }, (e) => { if (alive) setError(errText(e)); });
    const onState = (e: Event) => {
      const s = (e as CustomEvent<TranslateState>).detail;
      if (s) setState(s);
    };
    window.addEventListener(TRANSLATE_STATE_EVENT, onState);
    return () => {
      alive = false;
      window.removeEventListener(TRANSLATE_STATE_EVENT, onState);
    };
  }, []);

  const save = useCallback((next: TranslateConfig) => {
    const id = ++seq.current;
    setError(null);
    setState((cur) => (cur ? { ...cur, config: next } : cur));
    translateApi.saveConfig(next).then(
      (s) => { if (id === seq.current) setState(s); },
      (e) => {
        if (id !== seq.current) return;
        setError(errText(e));
        translateApi.config().then(setState, () => {});
      },
    );
  }, []);

  const { accounts, defaultAccounts } = sub.state;
  const config = state?.config ?? null;
  const route = config?.route ?? null;
  const subRoute = route ? toSub(route) : null;
  const summary = formatRouteSummary(subRoute, accounts, defaultAccounts, sub.claudeModels, sub.delegateModels, sub.modelList, sub.modelMap);
  const setRoute = (r: SubagentRoute | null) => { if (config) save({ ...config, route: r ? fromSub(r) : null }); };

  const groupItems: MenuEntry[] = buildGroupMenuItems({
    accounts,
    defaultAccounts,
    currentRoute: subRoute,
    onSelect: (group: DelegateAccountGroup) => {
      if (route?.group === group) return;
      // 换账号类型：模型回到该类型默认（各后端模型 id 不通用）
      setRoute({ backend: backendForGroup(group), group, model: null, effort: null });
    },
  });
  if (route) {
    groupItems.push({ kind: 'sep', key: 'sep-off' }, { key: 'off', label: '关闭翻译', note: '不再使用翻译子代理，并结束热进程', onSelect: () => setRoute(null) });
  }

  const controls = subRoute
    ? buildRouteControls({
        route: subRoute,
        defaultAccountId: resolveGroupDefaultAccountId(subRoute.group, accounts, defaultAccounts),
        onChangeRoute: (r) => setRoute({ ...r, effort: null }),
        claudeModels: sub.claudeModels,
        onLoadClaudeModels: sub.onLoadClaudeModels,
        delegateModels: sub.delegateModels,
        onLoadDelegateModels: sub.onLoadDelegateModels,
        fallbackModelList: sub.modelList,
        fallbackModelMap: sub.modelMap,
      })
    : null;
  // 翻译不跟随主会话：Claude 的「跟随主会话」项改叫「默认」
  const modelItems = controls?.modelItems.map((m) =>
    'key' in m && m.key === 'cm:follow' ? { ...m, label: '默认', note: '使用该账号的默认模型' } : m,
  ) ?? [];
  const modelLabel = controls ? (route?.model ? controls.modelLabel : '默认') : '';

  const st = statusView(state);
  const tone: FoldTone = !route ? 'off' : state?.status === 'error' ? 'warn' : 'on';
  const extra = !state ? undefined : route ? `${summary.groupLabel} · ${summary.modelText ?? '默认'}` : '未开启';

  return (
    <Fold title="翻译" icon="translate" tone={tone} extra={extra} open={open} onToggle={toggleOpen} className="cz-ctx__section--translate">
      {!config ? (
        <p className="cz-sub__route-hint">{error ? `读取翻译设置失败：${error}` : '读取中…'}</p>
      ) : (
        <div className="cz-sub__route">
          <div className="cz-sub__route-head">
            <span className="cz-sub__route-title">翻译子代理</span>
            <span className="cz-sub__route-tags cz-trs__status">
              <StatusDot tone={st.tone} />
              <span title={st.text}>{st.text}</span>
            </span>
          </div>
          {accounts.length === 0 && !route ? (
            <p className="cz-sub__route-empty">当前没有可用账号，请先在账号管理中添加或登录。</p>
          ) : (
            <div className="cz-sub__fields">
              <div className={`cz-sub__field${controls ? '' : ' is-full'}`}>
                <span className="cz-sub__field-label">账号类型</span>
                <RoutePick
                  name="翻译账号类型"
                  label={summary.groupLabel}
                  icon={summary.group ? <BrandIcon kind={brandOf(summary.group)} size={14} /> : undefined}
                  items={groupItems}
                  minWidth={228}
                />
              </div>
              {controls && (
                <div className="cz-sub__field">
                  <span className="cz-sub__field-label">模型</span>
                  <RoutePick name="翻译模型" label={modelLabel} items={modelItems} onOpen={controls.onOpenModel} />
                </div>
              )}
            </div>
          )}
          <div className="cz-sub__fields cz-trs__langs">
            <div className="cz-sub__field">
              <span className="cz-sub__field-label">译成</span>
              <RoutePick
                name="翻译目标语言"
                label={translateLangLabel(config.target)}
                items={langItems(config.target, (l) => {
                  if (l === config.target) return;
                  // 新目标与「原文已是目标语言时」相同：两者互换，避免译成原文本身的语言
                  save({ ...config, target: l, alt: l === config.alt ? config.target : config.alt });
                })}
                minWidth={160}
              />
            </div>
            <div className="cz-sub__field">
              <span className="cz-sub__field-label" title={`选中的文字本身已是${translateLangLabel(config.target)}时，改译成这种语言`}>原文已是{translateLangLabel(config.target)}时</span>
              <RoutePick
                name="原文已是目标语言时译成"
                label={translateLangLabel(config.alt)}
                items={langItems(config.alt, (l) => { if (l !== config.alt) save({ ...config, alt: l }); }, config.target)}
                minWidth={160}
              />
            </div>
          </div>
          <div className="cz-sub__route-head">
            <span className="cz-trs__warm">保持热进程</span>
            <Switch
              on={config.warm}
              label="保持翻译热进程"
              disabled={!route}
              onChange={() => save({ ...config, warm: !config.warm })}
            />
          </div>
          {error && <p className="cz-sub__route-hint cz-trs__err" role="alert">{error}</p>}
          <p className="cz-sub__route-hint">
            选中助手回复里的文字点「翻译」，译成{translateLangLabel(config.target)}；原文已是{translateLangLabel(config.target)}时译成{translateLangLabel(config.alt)}。不带工具与技能、不开思考；热进程常驻时请求即刻发出，关闭则每次现启动。
          </p>
        </div>
      )}
    </Fold>
  );
}
