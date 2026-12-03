// 设计系统全屏编辑页（停靠骨架 + 玻璃浮层/检查器）：
// 左侧由规范数据驱动的分组导航、中间真实 kit 陈列（支持单屏/对比）、悬浮检查器（600ms 防抖保存）、底部巡检状态条。
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import type {
  DesignCheckResult,
  DesignData,
  DesignSpec,
  DesignValidationItem,
} from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import {
  Badge,
  Button,
  IconButton,
  MeterBar,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SegmentedControl,
  StatusDot,
  TextField,
  Toast,
} from '../kit';
import { buildGallerySections, DesignGallery, type CellPick } from './DesignGallery';
import { DesignInspector } from './DesignInspector';

const DesignBoard = lazy(() =>
  import('./board/DesignBoard').then((m) => ({ default: m.DesignBoard })),
);
import {
  checkDesignContrast,
  groupLintByModule,
  parseSpec,
  shortRoleLabel,
  type ThemeMode,
} from './tokens';

function projectName(root: string | undefined): string {
  if (!root) return '当前项目';
  const parts = root.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || root;
}

function DesignSwitcher({
  designs,
  mode,
  curId,
  cmp,
  cmpId,
  onPick,
  onQuickCopy,
  busyCopy,
}: {
  designs: DesignData[];
  mode: ThemeMode;
  curId: string;
  cmp: boolean;
  cmpId: string;
  onPick: (id: string) => void;
  onQuickCopy: (name: string) => Promise<void>;
  busyCopy: boolean;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [ind, setInd] = useState<{ x: number; w: number } | null>(null);
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyName, setCopyName] = useState('');

  useLayoutEffect(() => {
    const el = wrapRef.current?.querySelector('.is-a') as HTMLElement | null;
    if (el) setInd({ x: el.offsetLeft, w: el.offsetWidth });
  }, [curId, designs, mode]);

  const submitCopy = async () => {
    const n = copyName.trim();
    if (!n) return;
    await onQuickCopy(n);
    setCopyName('');
    setCopyOpen(false);
  };

  return (
    <div ref={wrapRef} className="cz-ds-switcher">
      {ind && (
        <span
          className="cz-ds-switcher__ind"
          style={{ '--ds-ind-x': `${ind.x}px`, '--ds-ind-w': `${ind.w}px` } as CSSProperties}
          aria-hidden="true"
        />
      )}
      {designs.map((d) => {
        const isA = d.id === curId;
        const isB = cmp && d.id === cmpId && d.id !== curId;
        const pal = d.palette?.[mode] ?? {};
        const swatches = ['bg', 'bg-elev', 'accent', 'ok'];
        return (
          <button
            key={d.id}
            type="button"
            className={`cz-ds-dopt${isA ? ' is-a' : ''}${isB ? ' is-b' : ''}`}
            onClick={() => onPick(d.id)}
          >
            <span className="cz-ds-dopt__sw" aria-hidden="true">
              {swatches.map((r) => (
                <i key={r} style={{ '--ds-sw': pal[r] ?? 'var(--border)' } as CSSProperties} />
              ))}
            </span>
            <span className="cz-ds-dopt__name">{d.name || d.id}</span>
            {isB && <Badge>B</Badge>}
          </button>
        );
      })}
      <Popover open={copyOpen} onOpenChange={setCopyOpen}>
        <PopoverTrigger asChild>
          <IconButton size="sm" aria-label="从当前复制新设计">
            <Icon name="plus" size={13} />
          </IconButton>
        </PopoverTrigger>
        <PopoverContent align="start">
          <div className="ui-popover__title">复制当前设计</div>
          <TextField
            size="sm"
            placeholder="新设计名称"
            value={copyName}
            onChange={(e) => setCopyName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submitCopy();
            }}
            autoFocus
          />
          <div className="cz-ds-confirm__ft">
            <Button size="sm" variant="ghost" onClick={() => setCopyOpen(false)}>
              取消
            </Button>
            <Button size="sm" variant="primary" loading={busyCopy} onClick={() => void submitCopy()}>
              创建
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

export interface DesignEditorProps {
  root: string;
  sessionId: string;
  cwd?: string;
  spec: DesignSpec;
  designs: DesignData[];
  activeId: string | null;
  check: DesignCheckResult | null;
  checking: boolean;
  busy: string | null;
  applyError: string | null;
  appliedBanner: { id: string; name: string; prevId: string | null } | null;
  initialDesignId?: string;
  initialCmp?: boolean;
  initialTab?: 'gallery' | 'board';
  onBack: () => void;
  onSaveDesign: (design: DesignData) => Promise<DesignValidationItem | null>;
  onApplyDesign: (design: DesignData) => Promise<boolean>;
  onUndoApply: () => void;
  onRecheck: () => void;
  onCopyDesign: (name: string, sourceId?: string) => Promise<DesignData | null>;
  onGenerate?: (prompt: string, dir?: string) => void;
}

export function DesignEditor({
  root,
  sessionId,
  cwd,
  spec,
  designs,
  activeId,
  check,
  checking,
  busy,
  applyError,
  appliedBanner,
  initialDesignId,
  initialCmp = false,
  initialTab = 'gallery',
  onBack,
  onSaveDesign,
  onApplyDesign,
  onUndoApply,
  onRecheck,
  onCopyDesign,
  onGenerate,
}: DesignEditorProps) {
  const parsedSpec = useMemo(() => parseSpec(spec), [spec]);
  const sections = useMemo(() => buildGallerySections(parsedSpec), [parsedSpec]);

  const [localDesigns, setLocalDesigns] = useState<DesignData[]>(designs);
  useEffect(() => {
    setLocalDesigns(designs);
  }, [designs]);

  const appTheme = (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark') as ThemeMode;
  const [mode, setMode] = useState<ThemeMode>(appTheme);
  const [editorTab, setEditorTab] = useState<'gallery' | 'board'>(initialTab);
  const [cmp, setCmp] = useState(initialCmp);
  const [curId, setCurId] = useState<string>(
    () => initialDesignId ?? activeId ?? designs[0]?.id ?? '',
  );
  const [cmpId, setCmpId] = useState<string>(
    () => designs.find((d) => d.id !== (initialDesignId ?? activeId ?? designs[0]?.id))?.id ?? designs[0]?.id ?? '',
  );

  // 确保 curId / cmpId 在列表变化时仍有效
  useEffect(() => {
    if (!localDesigns.some((d) => d.id === curId) && localDesigns[0]) {
      setCurId(localDesigns[0].id);
    }
    if (!localDesigns.some((d) => d.id === cmpId) && localDesigns.length > 0) {
      setCmpId(localDesigns.find((d) => d.id !== curId)?.id ?? localDesigns[0].id);
    }
  }, [localDesigns, curId, cmpId]);

  const [sel, setSel] = useState<{ target: string; rect: DOMRect } | null>(null);
  const [activeSec, setActiveSec] = useState<string>(sections[0]?.id ?? 'color');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [applyOpen, setApplyOpen] = useState(false);

  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [validations, setValidations] = useState<Record<string, DesignValidationItem>>({});
  const saveTimerRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    };
  }, []);

  // 对比模式：左侧「当前设计」，右侧「编辑中设计」（当编辑的就是当前设计时，右侧显示另一个对比设计）
  const activeDesign = useMemo(
    () => localDesigns.find((d) => d.id === activeId) ?? localDesigns[0],
    [localDesigns, activeId],
  );
  const curDesign = useMemo(
    () => localDesigns.find((d) => d.id === curId) ?? localDesigns[0],
    [localDesigns, curId],
  );
  const cmpDesign = useMemo(() => {
    if (cmp && activeDesign && curDesign && curDesign.id !== activeDesign.id) {
      return curDesign;
    }
    return localDesigns.find((d) => d.id === cmpId) ?? localDesigns.find((d) => d.id !== curDesign?.id) ?? curDesign;
  }, [cmp, activeDesign, curDesign, localDesigns, cmpId]);

  const leftDesign = cmp && activeDesign ? activeDesign : curDesign;
  const rightDesign = cmp ? cmpDesign : null;

  const liveContrast = useMemo(
    () => (curDesign ? checkDesignContrast(spec, curDesign) : []),
    [spec, curDesign],
  );
  const hardContrastFails = useMemo(
    () => liveContrast.filter((c) => !c.ok && c.level !== 'warn'),
    [liveContrast],
  );
  const warnContrastFails = useMemo(
    () => liveContrast.filter((c) => !c.ok && c.level === 'warn'),
    [liveContrast],
  );

  const pick = useCallback<CellPick>((target, el) => {
    setSel({ target, rect: el.getBoundingClientRect() });
  }, []);

  const selDesignId = sel ? sel.target.split(':')[0] : null;
  const selDesign = selDesignId ? localDesigns.find((d) => d.id === selDesignId) ?? null : null;

  const scheduleSave = useCallback(
    (next: DesignData) => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      setSaveState('saving');
      setSaveError(null);
      saveTimerRef.current = window.setTimeout(async () => {
        saveTimerRef.current = null;
        try {
          const val = await onSaveDesign(next);
          if (val) setValidations((prev) => ({ ...prev, [next.id]: val }));
          setSaveState('saved');
        } catch (e) {
          setSaveState('error');
          setSaveError(e instanceof Error ? e.message : '保存失败');
        }
      }, 600);
    },
    [onSaveDesign],
  );

  const updateSelected = useCallback(
    (updater: (d: DesignData) => DesignData) => {
      if (!selDesignId) return;
      setLocalDesigns((list) =>
        list.map((d) => {
          if (d.id !== selDesignId) return d;
          const next = updater(d);
          scheduleSave(next);
          return next;
        }),
      );
    },
    [selDesignId, scheduleSave],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (sel) {
        e.stopPropagation();
        setSel(null);
      } else if (applyOpen) {
        e.stopPropagation();
        setApplyOpen(false);
      } else {
        onBack();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sel, applyOpen, onBack]);

  useEffect(() => {
    const c = canvasRef.current;
    if (!c || !leftDesign) return;
    const onScroll = () => {
      setSel(null);
      let best = sections[0]?.id ?? 'color';
      for (const s of sections) {
        const el = c.querySelector(`#${CSS.escape(`${leftDesign.id}-${s.id}`)}`) as HTMLElement | null;
        if (el && el.offsetTop - c.scrollTop < 140) best = s.id;
      }
      setActiveSec(best);
    };
    c.addEventListener('scroll', onScroll, { passive: true });
    return () => c.removeEventListener('scroll', onScroll);
  }, [leftDesign, sections]);

  const jumpTo = (secId: string) => {
    const c = canvasRef.current;
    if (!c || !leftDesign) return;
    const el = c.querySelector(`#${CSS.escape(`${leftDesign.id}-${secId}`)}`) as HTMLElement | null;
    if (el) c.scrollTo({ top: Math.max(0, el.offsetTop - 16), behavior: 'smooth' });
    setActiveSec(secId);
  };

  const handleConfirmApply = async () => {
    if (!curDesign) return;
    const ok = await onApplyDesign(curDesign);
    if (ok) setApplyOpen(false);
  };

  const handleQuickCopy = async (name: string) => {
    const created = await onCopyDesign(name, curDesign?.id);
    if (created) {
      setLocalDesigns((prev) => [...prev.filter((x) => x.id !== created.id), created]);
      setCurId(created.id);
    }
  };

  const lint = check?.lint;
  const total = lint?.total ?? 0;
  const baselineTotal = lint?.baselineTotal ?? 0;
  const diff = baselineTotal - total;
  const buckets = groupLintByModule(lint?.byFile);
  const bucketSum = buckets.reduce((a, b) => a + b.count, 0);
  const miniSegs = buckets.map((b) => ({
    key: b.key,
    pct: bucketSum > 0 ? Math.max(5, (b.count / bucketSum) * 100) : 0,
    color: b.color,
  }));

  const curVal =
    (curDesign ? validations[curDesign.id] : undefined) ??
    check?.validate?.designs?.find((v) => v.id === curDesign?.id) ??
    null;

  const totalErrors = (curVal?.errors?.length ?? 0) + hardContrastFails.length;
  const totalWarnings = (curVal?.warnings?.length ?? 0) + warnContrastFails.length;

  return (
    <div
      className="cz-ds-editor"
      onClick={() => setSel(null)}
      role="dialog"
      aria-label="设计系统编辑器"
    >
      <header className="cz-ds-top">
        <IconButton size="sm" aria-label="返回浮层" onClick={onBack}>
          <Icon name="arrow-left" size={15} />
        </IconButton>
        <span className="cz-ds-top__t">设计系统</span>
        <Badge className="cz-ds-top__proj">{projectName(root)}</Badge>
        <span className="cz-ds-top__sep" aria-hidden="true" />
        <SegmentedControl
          size="sm"
          value={editorTab}
          onChange={(v) => {
            setSel(null);
            setEditorTab(v);
          }}
          items={[
            { value: 'gallery', label: '陈列页' },
            { value: 'board', label: '画板' },
          ]}
        />
        <span className="cz-ds-top__sep" aria-hidden="true" />
        <DesignSwitcher
          designs={localDesigns}
          mode={mode}
          curId={curId}
          cmp={cmp}
          cmpId={rightDesign?.id ?? cmpId}
          busyCopy={busy === 'copy'}
          onQuickCopy={handleQuickCopy}
          onPick={(id) => {
            setSel(null);
            if (cmp && activeDesign && id !== activeDesign.id) {
              setCurId(id);
              setCmpId(id);
            } else {
              setCurId(id);
            }
          }}
        />
        <span className="cz-ds-grow" />
        <div className="cz-ds-tools">
          <SegmentedControl
            size="sm"
            value={mode}
            onChange={(v) => {
              setSel(null);
              setMode(v);
            }}
            items={[
              { value: 'dark', label: '深色' },
              { value: 'light', label: '浅色' },
            ]}
          />
          {editorTab === 'gallery' && (
            <SegmentedControl
              size="sm"
              value={cmp ? 'cmp' : 'single'}
              onChange={(v) => {
                setSel(null);
                setCmp(v === 'cmp');
              }}
              items={[
                { value: 'single', label: '单屏' },
                { value: 'cmp', label: '对比' },
              ]}
            />
          )}
          <Popover open={applyOpen} onOpenChange={setApplyOpen}>
            <PopoverTrigger asChild>
              <Button size="sm" variant="primary" disabled={!curDesign}>
                应用
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="cz-ds-confirm">
              <div className="ui-popover__title">把「{curDesign?.name || curDesign?.id}」应用到项目</div>
              <ul className="cz-ds-confirm__list">
                <li>
                  <Icon name="check" size={12} />
                  <span>生成 tokens.css 与组件变量</span>
                </li>
                <li>
                  <Icon name="check" size={12} />
                  <span>保留试穿效果，实时查看换装</span>
                </li>
                <li>
                  <Icon name="undo" size={12} />
                  <span>支持一键撤回上一个设计</span>
                </li>
              </ul>
              {hardContrastFails.length > 0 && (
                <div className="cz-ds-msg cz-ds-msg--warn">
                  <Icon name="alert" size={12} />
                  <span>还有 {hardContrastFails.length} 项对比度未达标，仍可应用</span>
                </div>
              )}
              {applyError && <div className="cz-ds-msg cz-ds-msg--err">{applyError}</div>}
              <div className="cz-ds-confirm__ft">
                <Button size="sm" variant="ghost" onClick={() => setApplyOpen(false)}>
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={busy === 'apply'}
                  onClick={() => void handleConfirmApply()}
                >
                  应用
                </Button>
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </header>

      {editorTab === 'board' ? (
        <Suspense fallback={null}>
          <DesignBoard
            root={root}
            sessionId={sessionId}
            cwd={cwd}
            spec={spec}
            design={curDesign ?? null}
            mode={mode}
            onGenerate={onGenerate}
          />
        </Suspense>
      ) : (
        <>
      <div className="cz-ds-body">
        <nav className="cz-ds-nav" aria-label="规范分组导航">
          {(['规范', '组件'] as const).map((group) => {
            const items = sections.filter((s) => s.group === group);
            if (items.length === 0) return null;
            return (
              <div key={group} className="cz-ds-nav__grp">
                <div className="cz-ds-nav__lbl">{group}</div>
                {items.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className={`cz-ds-nav__it${activeSec === s.id ? ' is-on' : ''}`}
                    onClick={() => jumpTo(s.id)}
                  >
                    <Icon name={s.icon} size={14} />
                    <span className="cz-ds-nav__name">{s.label}</span>
                    <span className="cz-ds-nav__meta">{s.meta}</span>
                    {s.id === 'color' && hardContrastFails.length > 0 && (
                      <StatusDot tone="danger" className="cz-ds-nav__bad" />
                    )}
                  </button>
                ))}
              </div>
            );
          })}
        </nav>

        <div className="cz-ds-canvas" ref={canvasRef}>
          <div className={`cz-ds-cols${cmp && rightDesign ? ' is-cmp' : ''}`}>
            {leftDesign && (
              <div className="cz-ds-col">
                {cmp && rightDesign && (
                  <div className="cz-ds-col__hd">
                    <Badge>当前</Badge>
                    <span className="cz-ds-col__name">{leftDesign.name || leftDesign.id}</span>
                    <span className="cz-ds-muted cz-ds-ellipsis">{leftDesign.desc}</span>
                  </div>
                )}
                <DesignGallery
                  spec={spec}
                  design={leftDesign}
                  mode={mode}
                  pick={pick}
                  sel={sel?.target ?? null}
                  scope={leftDesign.id}
                />
              </div>
            )}
            {cmp && rightDesign && (
              <div className="cz-ds-col">
                <div className="cz-ds-col__hd">
                  <Badge variant="accent">编辑中</Badge>
                  <span className="cz-ds-col__name">{rightDesign.name || rightDesign.id}</span>
                  <span className="cz-ds-muted cz-ds-ellipsis">{rightDesign.desc}</span>
                </div>
                <DesignGallery
                  spec={spec}
                  design={rightDesign}
                  mode={mode}
                  pick={pick}
                  sel={sel?.target ?? null}
                  scope={rightDesign.id === leftDesign?.id ? `${rightDesign.id}-b` : rightDesign.id}
                />
              </div>
            )}
          </div>
        </div>
      </div>

      <footer className="cz-ds-status">
        {drawerOpen && (
          <div className="cz-ds-checkpanel">
            <div className="cz-ds-checkpanel__col">
              <div className="cz-ds-checkpanel__h">程序检查 · 「{curDesign?.name || curDesign?.id}」</div>
              {totalErrors === 0 && totalWarnings === 0 ? (
                <div className="cz-ds-checkpanel__ok">
                  <Icon name="check" size={12} />
                  <span>对比度、完整性全部通过</span>
                </div>
              ) : (
                <>
                  {curVal?.errors?.map((err) => (
                    <div key={err} className="cz-ds-checkpanel__it">
                      <Badge variant="danger">错误</Badge>
                      <span>{err}</span>
                    </div>
                  ))}
                  {hardContrastFails.map((f) => (
                    <div key={`${f.mode}-${f.fg}-${f.bg}`} className="cz-ds-checkpanel__it">
                      <Badge variant="danger">{f.mode === 'dark' ? '深' : '浅'}</Badge>
                      <span>
                        {shortRoleLabel(f.fg, parsedSpec.roles.color[f.fg])} /{' '}
                        {shortRoleLabel(f.bg, parsedSpec.roles.color[f.bg])}
                      </span>
                      <span className="cz-ds-grow" />
                      <strong className="cz-ds-num">{f.ratio.toFixed(1)}</strong>
                      <span className="cz-ds-muted">/ {f.min}</span>
                    </div>
                  ))}
                  {warnContrastFails.map((f) => (
                    <div key={`w-${f.mode}-${f.fg}-${f.bg}`} className="cz-ds-checkpanel__it">
                      <Badge variant="neutral">{f.mode === 'dark' ? '深' : '浅'}</Badge>
                      <span>
                        {shortRoleLabel(f.fg, parsedSpec.roles.color[f.fg])} /{' '}
                        {shortRoleLabel(f.bg, parsedSpec.roles.color[f.bg])}
                      </span>
                      <span className="cz-ds-grow" />
                      <strong className="cz-ds-num">{f.ratio.toFixed(1)}</strong>
                      <span className="cz-ds-muted">建议 ≥ {f.min}</span>
                    </div>
                  ))}
                  {curVal?.warnings?.map((w) => (
                    <div key={w} className="cz-ds-checkpanel__it">
                      <Badge variant="neutral">提示</Badge>
                      <span className="cz-ds-muted">{w}</span>
                    </div>
                  ))}
                </>
              )}
            </div>

            <div className="cz-ds-checkpanel__col">
              <div className="cz-ds-checkpanel__h">
                存量违规 · {lint ? `${total} 处（基线 ${baselineTotal}）` : '未检查'}
              </div>
              {lint?.issues?.length ? (
                lint.issues.slice(0, 8).map((iss, idx) => (
                  <div key={`${iss.file}:${iss.line}:${idx}`} className="cz-ds-checkpanel__it">
                    <code className="cz-ds-code">
                      {iss.file}:{iss.line}
                    </code>
                    <span className="cz-ds-muted cz-ds-ellipsis">{iss.msg}</span>
                  </div>
                ))
              ) : (
                <div className="cz-ds-muted">{lint ? '无违规项' : '点击右侧「重新检查」运行巡检'}</div>
              )}
            </div>
          </div>
        )}

        <div className="cz-ds-status__bar">
          <Button
            size="sm"
            variant="ghost"
            className="cz-ds-status__main"
            onClick={() => setDrawerOpen((o) => !o)}
          >
            <span className="cz-ds-status__num">{lint ? total : '—'}</span>
            <span className="cz-ds-status__txt">
              处违规<span className="cz-ds-muted"> · 基线 {baselineTotal}</span>
            </span>
            {lint && diff > 0 && <span className="cz-ds-pop__trend cz-ds-pop__trend--down">↓{diff}</span>}
            {lint && diff < 0 && <span className="cz-ds-pop__trend cz-ds-pop__trend--up">↑{-diff}</span>}
            {miniSegs.length > 0 && (
              <span className="cz-ds-status__mini">
                <MeterBar ariaLabel="模块分布" segments={miniSegs} />
              </span>
            )}
          </Button>
          <span className="cz-ds-top__sep" aria-hidden="true" />
          <Badge variant={totalErrors > 0 ? 'danger' : totalWarnings > 0 ? 'neutral' : 'ok'}>
            <StatusDot tone={totalErrors > 0 ? 'danger' : totalWarnings > 0 ? 'muted' : 'ok'} />
            {totalErrors > 0
              ? `程序检查 ${totalErrors} 项未过`
              : totalWarnings > 0
                ? `程序检查 通过（${totalWarnings} 提示）`
                : '程序检查 通过'}
          </Badge>
          <span className="cz-ds-grow" />
          <Button size="sm" variant="ghost" loading={checking} onClick={onRecheck}>
            <Icon name="refresh" size={12} />
            重新检查
          </Button>
          <IconButton
            size="sm"
            aria-label={drawerOpen ? '收起检查明细' : '展开检查明细'}
            onClick={() => setDrawerOpen((o) => !o)}
          >
            <Icon name={drawerOpen ? 'chevron-down' : 'chevron-up'} size={14} />
          </IconButton>
        </div>
      </footer>
        </>
      )}

      {editorTab === 'gallery' && sel && selDesign && (
        <DesignInspector
          target={sel.target}
          spec={spec}
          design={selDesign}
          mode={mode}
          anchor={sel.rect}
          saveState={saveState}
          saveError={saveError}
          validation={validations[selDesign.id] ?? null}
          onUpdate={updateSelected}
          onClose={() => setSel(null)}
        />
      )}

      {appliedBanner && (
        <div className="cz-ds-toast-wrap">
          <Toast
            variant="ok"
            action={appliedBanner.prevId ? '撤回' : undefined}
            onAction={onUndoApply}
          >
            已应用「{appliedBanner.name}」
          </Toast>
        </div>
      )}
    </div>
  );
}
