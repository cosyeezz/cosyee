// 上下文栏「辅助模型」小节（全局）：统一配置翻译、标题生成等宿主级辅助能力。
// 各能力共用通用候选组件 ModelRoutePicker（支持主候选 + fallbacks 按顺序轮询切换），并保留各自专属参数。
// 翻译运行态（预热中 / 就绪 / 翻译中 / 出错）由服务端 WS translate.state 推送，MainApp 转发为 cosyee:translate-state。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  TRANSLATE_LANGS,
  translateLangLabel,
  type AuxiliaryModelsConfig,
  type AuxiliaryModelsState,
  type AuxiliaryTranslateConfig,
  type AuxiliaryTranslateRuntime,
  type SubagentRoute,
  type TranslateLang,
  type TranslateState,
} from '@cosyee/shared';
import { auxiliaryApi } from '../../core/translateApi';
import type { MenuEntry } from '../menus/Menu';
import { StatusDot, type StatusDotTone } from '../kit';
import { Fold, useFoldOpen, type FoldTone } from './Fold';
import { ModelRoutePicker } from './ModelRoutePicker';
import { Switch } from './Switch';
import { Pick as RoutePick } from './routeControls';
import type { SubagentsProps } from './Subagents';
import './TranslateSection.css';

export const TRANSLATE_STATE_EVENT = 'cosyee:translate-state';

type ModelSource = Pick<
  SubagentsProps,
  'state' | 'modelList' | 'modelMap' | 'claudeModels' | 'onLoadClaudeModels' | 'delegateModels' | 'onLoadDelegateModels'
>;

const langItems = (cur: TranslateLang, onPick: (l: TranslateLang) => void, disabled?: TranslateLang): MenuEntry[] =>
  TRANSLATE_LANGS.map((l) => ({
    key: l.code,
    label: l.label,
    checked: l.code === cur,
    disabled: l.code === disabled,
    onSelect: () => onPick(l.code),
  }));

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function translateStatusView(cfg: AuxiliaryTranslateConfig | null, rt: AuxiliaryTranslateRuntime | null): { tone: StatusDotTone; text: string } {
  if (!cfg || !cfg.route) return { tone: 'muted', text: '未开启' };
  switch (rt?.status) {
    case 'starting': return { tone: 'warn', text: '正在预热…' };
    case 'ready': return { tone: 'ok', text: cfg.warm ? '热进程就绪' : '就绪（按需启动）' };
    case 'busy': return { tone: 'accent', text: '翻译中' };
    case 'error': return { tone: 'danger', text: rt.error ? `出错：${rt.error}` : '出错' };
    default: return { tone: 'muted', text: cfg.warm ? '未启动' : '按需启动' };
  }
}

export function TranslateSection({ sub }: { sub: ModelSource }) {
  const [open, toggleOpen] = useFoldOpen('translate');
  const [state, setState] = useState<AuxiliaryModelsState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const inflight = useRef(0);

  useEffect(() => {
    let alive = true;
    auxiliaryApi.config().then(
      (s) => { if (alive) setState(s); },
      (e) => { if (alive) setError(errText(e)); },
    );
    const onState = (e: Event) => {
      const s = (e as CustomEvent<TranslateState>).detail;
      if (!s) return;
      setState((cur) => {
        if (!cur) return cur;
        const runtime: AuxiliaryTranslateRuntime = { status: s.status, error: s.error, modelLabel: s.modelLabel };
        return inflight.current > 0
          ? { ...cur, translate: runtime }
          : { config: { ...cur.config, translate: s.config }, translate: runtime };
      });
    };
    window.addEventListener(TRANSLATE_STATE_EVENT, onState);
    return () => {
      alive = false;
      window.removeEventListener(TRANSLATE_STATE_EVENT, onState);
    };
  }, []);

  const save = useCallback((next: AuxiliaryModelsConfig) => {
    const id = ++seq.current;
    inflight.current++;
    setError(null);
    setState((cur) => (cur ? { ...cur, config: next } : cur));
    auxiliaryApi.saveConfig(next).then(
      (s) => {
        inflight.current = Math.max(0, inflight.current - 1);
        if (id === seq.current) setState(s);
      },
      (e) => {
        inflight.current = Math.max(0, inflight.current - 1);
        if (id !== seq.current) return;
        setError(errText(e));
        auxiliaryApi.config().then(setState, () => {});
      },
    );
  }, []);

  const { accounts, defaultAccounts } = sub.state;
  const config = state?.config ?? null;
  const translateCfg = config?.translate ?? null;
  const titleCfg = config?.title ?? null;
  const trRoute = translateCfg?.route ?? null;
  const tiRoute = titleCfg?.route ?? null;

  const setTranslateRoute = (route: SubagentRoute | null) => {
    if (config) save({ ...config, translate: { ...config.translate, route } });
  };
  const setTitleRoute = (route: SubagentRoute | null) => {
    if (config) save({ ...config, title: { ...config.title, route } });
  };

  const trStatus = translateStatusView(translateCfg, state?.translate ?? null);
  const activeNames = [trRoute ? '翻译' : null, tiRoute ? '标题生成' : null].filter(Boolean);
  const tone: FoldTone = activeNames.length === 0 ? 'off' : state?.translate.status === 'error' ? 'warn' : 'on';
  const extra = !state ? undefined : activeNames.length > 0 ? activeNames.join(' · ') : '未开启';

  const pickerSources = {
    accounts,
    defaultAccounts,
    claudeModels: sub.claudeModels,
    delegateModels: sub.delegateModels,
    onLoadClaude: sub.onLoadClaudeModels,
    onLoadDelegate: sub.onLoadDelegateModels,
    fallbackModelList: sub.modelList,
    fallbackModelMap: sub.modelMap,
  };

  return (
    <Fold title="辅助模型" icon="translate" iconSize={15} tone={tone} extra={extra} open={open} onToggle={toggleOpen} className="cz-ctx__section--translate">
      {!config || !translateCfg || !titleCfg ? (
        <p className="cz-sub__route-hint">{error ? `读取辅助模型设置失败：${error}` : '读取中…'}</p>
      ) : (
        <div className="cz-trs__stack">
          {accounts.length === 0 && !trRoute && !tiRoute && (
            <p className="cz-sub__route-empty">当前没有可用账号，请先在账号管理中添加或登录。</p>
          )}

          <div className="cz-sub__route">
            <div className="cz-sub__route-head">
              <span className="cz-sub__route-title">翻译</span>
              {trRoute && (
                <span className="cz-sub__route-tags cz-trs__status">
                  <StatusDot tone={trStatus.tone} />
                  <span title={trStatus.text}>{trStatus.text}</span>
                </span>
              )}
            </div>
            <ModelRoutePicker
              allowFallbacks
              prefix="翻译"
              autoLabel="未开启"
              autoNote="不使用翻译辅助模型，并结束热进程"
              route={trRoute}
              disabled={accounts.length === 0 && !trRoute}
              onChange={setTranslateRoute}
              {...pickerSources}
            />
            <div className="cz-sub__fields cz-trs__langs">
              <div className="cz-sub__field">
                <span className="cz-sub__field-label">译成</span>
                <RoutePick
                  name="翻译目标语言"
                  label={translateLangLabel(translateCfg.target)}
                  items={langItems(translateCfg.target, (l) => {
                    if (l === translateCfg.target) return;
                    // 新目标与「原文已是目标语言时」相同：两者互换，避免译成原文本身的语言
                    save({
                      ...config,
                      translate: {
                        ...translateCfg,
                        target: l,
                        alt: l === translateCfg.alt ? translateCfg.target : translateCfg.alt,
                      },
                    });
                  })}
                  minWidth={160}
                />
              </div>
              <div className="cz-sub__field">
                <span className="cz-sub__field-label" title={`选中的文字本身已是${translateLangLabel(translateCfg.target)}时，改译成这种语言`}>
                  原文已是{translateLangLabel(translateCfg.target)}时
                </span>
                <RoutePick
                  name="原文已是目标语言时译成"
                  label={translateLangLabel(translateCfg.alt)}
                  items={langItems(
                    translateCfg.alt,
                    (l) => {
                      if (l !== translateCfg.alt) save({ ...config, translate: { ...translateCfg, alt: l } });
                    },
                    translateCfg.target,
                  )}
                  minWidth={160}
                />
              </div>
            </div>
            <div className="cz-sub__route-head">
              <span className="cz-trs__warm">保持热进程</span>
              <Switch
                on={translateCfg.warm}
                label="保持翻译热进程"
                disabled={!trRoute}
                onChange={() => save({ ...config, translate: { ...translateCfg, warm: !translateCfg.warm } })}
              />
            </div>
            <p className="cz-sub__route-hint">
              选中助手回复里的文字点「翻译」译成{translateLangLabel(translateCfg.target)}，原文已是{translateLangLabel(translateCfg.target)}时译成{translateLangLabel(translateCfg.alt)}；候选失败按顺序切换。
            </p>
          </div>

          <div className="cz-sub__route">
            <div className="cz-sub__route-head">
              <span className="cz-sub__route-title">标题生成</span>
              {tiRoute && (
                <span className="cz-sub__route-tags cz-trs__status">
                  <StatusDot tone="ok" />
                  <span>按需调用</span>
                </span>
              )}
            </div>
            <ModelRoutePicker
              allowFallbacks
              prefix="标题生成"
              autoLabel="未开启"
              autoNote="不自动生成会话标题，沿用首条消息作为标题"
              route={tiRoute}
              disabled={accounts.length === 0 && !tiRoute}
              onChange={setTitleRoute}
              {...pickerSources}
            />
            <p className="cz-sub__route-hint">
              新会话收到消息后由宿主按候选顺序调用生成简短标题，兼容所有主会话引擎；各 Agent 自带标题生成已关闭。
            </p>
          </div>

          {error && <p className="cz-sub__route-hint cz-trs__err" role="alert">{error}</p>}
        </div>
      )}
    </Fold>
  );
}
