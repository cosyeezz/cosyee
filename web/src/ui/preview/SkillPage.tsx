// Skill 专属预览与编辑页：状态分段（GooeyIndicator）、概览卡、MdEditor 正文编辑/只读预览、保存与 409 冲突处理、恢复内置版、调用统计。
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { ContextUsage, SkillDetail, SkillMode, ToolStats, Turn } from '@cosyee/shared';
import { ApiError, api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { LocalPath } from '../files/PathActions';
import { MdEditor } from '../mdEditor/MdEditor';
import { GooeyIndicator } from '../motion/GooeyIndicator';
import { formatTokens } from '../context/formatTokens';
import { skillInfo } from '../context/skillCatalog';
import { skillPolicyText } from '../evolve/skillopt/types';
import { CallsCard } from './CallsCard';
import { isBuiltinAppSkill, SKILL_MODES_META, skillSourceLabel } from './helpers';

const SAVE_TOAST_MS = 4500;

export interface SkillPageProps {
  name: string;
  nonce: number;
  session: string | null;
  cwd: string | null;
  usage?: ContextUsage;
  turns?: Turn[];
  toolStats?: ToolStats;
  maximized: boolean;
  onToggleMax: () => void;
  onRequestClose: () => void;
  onDirtyChange: (dirty: boolean) => void;
  dirtyBanner?: ReactNode;
  onSkillMode?: (name: string, mode: SkillMode) => void;
  onSkillReveal?: (name: string) => void;
  sessionTitle?: (sessionId: string) => string | undefined;
  onJumpSession?: (sessionId: string) => void;
}

interface ConflictState {
  hash: string;
  message: string;
}

export function SkillPage({
  name,
  nonce,
  session,
  cwd,
  usage,
  turns,
  toolStats,
  maximized,
  onToggleMax,
  onRequestClose,
  onDirtyChange,
  dirtyBanner,
  onSkillMode,
  onSkillReveal,
  sessionTitle,
  onJumpSession,
}: SkillPageProps) {
  const [reloadN, setReloadN] = useState(0);
  const [state, setState] = useState<{
    data: SkillDetail | null;
    loading: boolean;
    error: string | null;
  }>({ data: null, loading: true, error: null });

  const [draft, setDraft] = useState('');
  const [savedRaw, setSavedRaw] = useState('');
  const [localMode, setLocalMode] = useState<SkillMode | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveToast, setSaveToast] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [resetConfirm, setResetConfirm] = useState(false);
  const [resetting, setResetting] = useState(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const contextSkill = useMemo(
    () => usage?.skills.find((s) => s.name === name) ?? null,
    [usage, name],
  );

  // 加载 skill 详情
  useEffect(() => {
    let cancelled = false;
    setState((prev) => ({
      data: prev.data?.name === name ? prev.data : null,
      loading: true,
      error: null,
    }));
    setSaveError(null);
    setConflict(null);
    setResetConfirm(false);

    api
      .getSkillDetail(name, session, cwd)
      .then((detail) => {
        if (cancelled) return;
        setState({ data: detail, loading: false, error: null });
        setDraft(detail.raw);
        setSavedRaw(detail.raw);
        setLocalMode(null);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setState({
          data: null,
          loading: false,
          error: e instanceof Error ? e.message : String(e),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [name, session, cwd, nonce, reloadN]);

  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    },
    [],
  );

  const detail = state.data;
  const dirty = !!detail?.writable && draft !== savedRaw;

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  const policy = localMode && contextSkill?.skillPolicy?.global === localMode
    ? contextSkill.skillPolicy
    : detail?.skillPolicy ?? contextSkill?.skillPolicy;
  const activeMode: SkillMode = localMode ?? policy?.global ?? detail?.mode ?? contextSkill?.mode ?? 'on';
  const builtin = isBuiltinAppSkill(name);
  const cliBuiltin = !!detail && !detail.writable && detail.raw === '' && !detail.dir && !detail.path;
  const sourceLabel = skillSourceLabel(name, detail?.source ?? contextSkill?.source, cliBuiltin);
  const tokens = detail?.tokens ?? contextSkill?.tokens ?? null;
  const catalog = useMemo(() => skillInfo(name), [name]);

  const showToast = useCallback((msg: string) => {
    setSaveToast(msg);
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setSaveToast(null);
    }, SAVE_TOAST_MS);
  }, []);

  const performSave = useCallback(
    async (baseHashOverride?: string) => {
      if (!detail || !detail.writable || saving) return;
      setSaving(true);
      setSaveError(null);
      setConflict(null);
      try {
        const res = await api.saveSkill({
          name,
          session,
          cwd,
          raw: draft,
          baseHash: baseHashOverride ?? detail.hash,
        });
        setSavedRaw(draft);
        setState((prev) =>
          prev.data
            ? {
                ...prev,
                data: {
                  ...prev.data,
                  raw: draft,
                  hash: res.hash,
                  customized: res.customized ?? prev.data.customized,
                },
              }
            : prev,
        );
        showToast(policy ? '已保存，使用方式以能力管理中的策略为准' : '已保存，新会话生效；手动 skill 下次 /名字 调用即生效');
      } catch (e: unknown) {
        const err = e as (ApiError & { hash?: string }) | (Error & { status?: number; hash?: string; data?: Record<string, unknown> });
        const status = err?.status;
        const conflictHash =
          typeof err?.hash === 'string'
            ? err.hash
            : typeof err?.data?.hash === 'string'
              ? err.data.hash
              : '';
        if (status === 409) {
          setConflict({
            hash: conflictHash,
            message: err.message || '文件已被外部修改，与当前打开的版本不一致',
          });
        } else {
          setSaveError(err instanceof Error ? err.message : String(e));
        }
      } finally {
        setSaving(false);
      }
    },
    [detail, saving, name, session, cwd, draft, showToast, policy],
  );

  const handleSave = useCallback(() => {
    if (!dirty) return;
    void performSave();
  }, [dirty, performSave]);

  const handleLoadExternal = useCallback(() => {
    setConflict(null);
    setSaveError(null);
    setReloadN((n) => n + 1);
  }, []);

  const handleForceOverwrite = useCallback(() => {
    if (!conflict) return;
    void performSave(conflict.hash);
  }, [conflict, performSave]);

  const handleConfirmReset = useCallback(async () => {
    if (resetting) return;
    setResetting(true);
    setSaveError(null);
    setConflict(null);
    try {
      await api.saveSkill({ name, session, cwd, reset: true });
      setResetConfirm(false);
      showToast('已恢复内置版，新会话生效');
      setReloadN((n) => n + 1);
    } catch (e: unknown) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setResetting(false);
    }
  }, [resetting, name, session, cwd, showToast]);

  const handleSelectMode = useCallback(
    (next: SkillMode) => {
      if (!onSkillMode || next === activeMode) return;
      setLocalMode(next);
      onSkillMode(name, next);
    },
    [onSkillMode, activeMode, name],
  );

  const handleSegKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!onSkillMode) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const idx = SKILL_MODES_META.findIndex((m) => m.mode === activeMode);
    if (idx < 0) return;
    const step = e.key === 'ArrowRight' ? 1 : -1;
    const nextIdx = (idx + step + SKILL_MODES_META.length) % SKILL_MODES_META.length;
    const next = SKILL_MODES_META[nextIdx]!;
    handleSelectMode(next.mode);
    const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    buttons[nextIdx]?.focus();
  };

  const frontmatterEntries = useMemo(() => {
    if (!detail?.frontmatter) return [];
    // 有正文时编辑器预览顶部已渲染全部 frontmatter，概览只留描述与 token，不重复列字段
    if (detail.raw) return [];
    return Object.entries(detail.frontmatter).filter(([k, v]) => k !== 'description' && v.trim() !== '');
  }, [detail]);

  const descriptionText =
    detail?.frontmatter?.description?.trim() ||
    catalog?.purpose ||
    contextSkill?.description?.trim() ||
    '暂无描述';

  const tokenText = tokens !== null ? `约 ${formatTokens(tokens)} token` : '—';

  const footerParts = [
    detail?.path ?? null,
    detail?.hash ? `#${detail.hash}` : null,
    tokens !== null ? `约 ${tokens.toLocaleString()} token` : null,
  ].filter(Boolean);

  return (
    <>
      <header className="cz-fp__head">
        <div className="cz-fp__title">
          <Icon name="tool-skill" size={16} />
          <span className="cz-fp__name" title={name}>
            {name}
          </span>
          <span className="cz-ep__badge">{sourceLabel}</span>
          {builtin && detail?.customized && (
            <span className="cz-ep__badge is-accent">已自定义</span>
          )}
          {dirty && <span className="cz-ep__dirty-dot" title="有未保存的修改" aria-label="有未保存的修改" />}
        </div>
        <button
          type="button"
          className="cz-fp__icon-btn"
          aria-label={maximized ? '还原' : '最大化'}
          title={maximized ? '还原' : '最大化'}
          onClick={onToggleMax}
        >
          <Icon name={maximized ? 'window-restore' : 'maximize'} size={16} />
        </button>
        <button
          type="button"
          className="cz-fp__icon-btn"
          aria-label="关闭"
          title="关闭 (Esc)"
          onClick={onRequestClose}
        >
          <Icon name="close" size={16} />
        </button>
        {detail?.dir && <LocalPath path={detail.dir} className="cz-fp__path" />}
      </header>

      <div className="cz-fp__bar cz-ep__bar">
        <div
          className="cz-ep__seg"
          role="radiogroup"
          aria-label={policy ? '全局技能状态' : '技能状态'}
          onKeyDown={handleSegKeyDown}
        >
          <GooeyIndicator activeKey={activeMode} selector=".cz-ep__seg-btn.is-on" />
          {SKILL_MODES_META.map((m) => {
            const on = activeMode === m.mode;
            return (
              <button
                key={m.mode}
                type="button"
                role="radio"
                aria-checked={on}
                tabIndex={on ? 0 : -1}
                disabled={!onSkillMode}
                title={`全局设为「${m.label}」`}
                className={`cz-ep__seg-btn${on ? ' is-on' : ''}`}
                onClick={() => handleSelectMode(m.mode)}
              >
                <Icon name={m.icon} size={13} />
                <span>{m.label}</span>
              </button>
            );
          })}
        </div>

        <span className="cz-fp__spacer" />

        {onSkillReveal && detail?.dir && (
          <button
            type="button"
            className="cz-fp__btn"
            onClick={() => onSkillReveal(name)}
          >
            <Icon name="folder-reveal" size={14} />
            <span>打开位置</span>
          </button>
        )}

        {builtin && detail?.customized && (
          <button
            type="button"
            className="cz-fp__btn"
            disabled={resetting}
            onClick={() => setResetConfirm((v) => !v)}
          >
            <Icon name="undo" size={14} />
            <span>恢复内置版</span>
          </button>
        )}

        <button
          type="button"
          className="cz-fp__icon-btn"
          aria-label="重新加载"
          title="重新加载"
          onClick={() => setReloadN((n) => n + 1)}
        >
          <Icon name="refresh" size={14} />
        </button>
      </div>

      {policy && (
        <div className="cz-ep__banner" role="status">
          <span className="cz-ep__banner-text">
            上方仅改全局 · {activeMode !== policy.global && '上次读取：'}{skillPolicyText(policy)}
          </span>
        </div>
      )}

      {dirtyBanner}

      {resetConfirm && (
        <div className="cz-ep__banner is-warn" role="alertdialog" aria-label="确认恢复内置版">
          <Icon name="alert" size={14} />
          <span className="cz-ep__banner-text">恢复内置版将覆盖当前自定义内容，确定继续吗？</span>
          <div className="cz-ep__banner-acts">
            <button
              type="button"
              className="cz-ep__banner-btn"
              disabled={resetting}
              onClick={() => setResetConfirm(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="cz-ep__banner-btn is-danger"
              disabled={resetting}
              onClick={() => void handleConfirmReset()}
            >
              {resetting ? '恢复中…' : '确认恢复'}
            </button>
          </div>
        </div>
      )}

      {conflict && (
        <div className="cz-ep__banner is-warn" role="alert">
          <Icon name="alert" size={14} />
          <span className="cz-ep__banner-text">{conflict.message}</span>
          <div className="cz-ep__banner-acts">
            <button type="button" className="cz-ep__banner-btn" onClick={handleLoadExternal}>
              载入外部版本
            </button>
            <button
              type="button"
              className="cz-ep__banner-btn is-primary"
              disabled={saving}
              onClick={handleForceOverwrite}
            >
              仍然覆盖
            </button>
          </div>
        </div>
      )}

      {saveError && (
        <div className="cz-ep__banner is-danger" role="alert">
          <Icon name="alert" size={14} />
          <span className="cz-ep__banner-text">{saveError}</span>
          <div className="cz-ep__banner-acts">
            <button type="button" className="cz-ep__banner-btn" onClick={() => setSaveError(null)}>
              关闭
            </button>
          </div>
        </div>
      )}

      {saveToast && (
        <div className="cz-ep__banner is-ok" role="status" aria-live="polite">
          <Icon name="check" size={14} />
          <span className="cz-ep__banner-text">{saveToast}</span>
        </div>
      )}

      <div className="cz-fp__body cz-ep__body" aria-busy={state.loading}>
        {state.error ? (
          <div className="cz-fp__state" role="alert">
            <p>{state.error}</p>
            <button type="button" className="cz-fp__btn" onClick={() => setReloadN((n) => n + 1)}>
              重试
            </button>
          </div>
        ) : !detail ? (
          <div className="cz-ep__grid" aria-label="正在加载技能详情">
            <div className="cz-ep__main">
              <div className="cz-ep__skel-card cz-ep__skel-card--tall">
                <span className="cz-ep__skel cz-ep__skel--head" />
                <span className="cz-ep__skel cz-ep__skel--line" />
                <span className="cz-ep__skel cz-ep__skel--line" />
                <span className="cz-ep__skel cz-ep__skel--short" />
              </div>
            </div>
            <div className="cz-ep__side">
              <div className="cz-ep__skel-card">
                <span className="cz-ep__skel cz-ep__skel--head" />
                <span className="cz-ep__skel cz-ep__skel--line" />
                <span className="cz-ep__skel cz-ep__skel--short" />
              </div>
              <div className="cz-ep__skel-card">
                <span className="cz-ep__skel cz-ep__skel--head" />
                <span className="cz-ep__skel cz-ep__skel--line" />
              </div>
            </div>
          </div>
        ) : (
          <div className="cz-ep__grid cz-ep__fade-in">
            <div className="cz-ep__main">
              {cliBuiltin ? (
                <section className="cz-ep__card cz-ep__info-card" aria-label="只读说明">
                  <div className="cz-ep__info-icon">
                    <Icon name="lock" size={20} />
                  </div>
                  <h3 className="cz-ep__info-title">CLI 自带技能</h3>
                  <p className="cz-ep__info-desc">
                    {detail.readonlyReason || 'CLI 自带 skill，内容在程序内，无法查看或编辑。'}
                  </p>
                </section>
              ) : (
                <div className="cz-ep__editor-wrap">
                  {!detail.writable && detail.readonlyReason && (
                    <div className="cz-ep__ro-note" role="note">
                      <Icon name="lock" size={14} />
                      <span>{detail.readonlyReason}</span>
                    </div>
                  )}
                  <div className="cz-ep__editor-box">
                    <MdEditor
                      value={draft}
                      onChange={setDraft}
                      onSave={detail.writable ? handleSave : undefined}
                      readOnly={!detail.writable}
                      dirty={dirty}
                      baseFile={detail.path ?? undefined}
                      storageKey="cz-ep-skill"
                      initialMode={detail.writable ? 'split' : 'preview'}
                      toolbarExtra={
                        detail.writable ? (
                          <button
                            type="button"
                            className={`cz-ep__save-btn${dirty ? ' is-dirty' : ''}`}
                            disabled={!dirty || saving}
                            onClick={handleSave}
                          >
                            {saving ? '保存中…' : '保存'}
                          </button>
                        ) : null
                      }
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="cz-ep__side">
              <section className="cz-ep__card cz-ep__overview" aria-label="概览">
                <div className="cz-ep__card-head">
                  <h3 className="cz-ep__card-title">概览</h3>
                  <span className="cz-ep__tok-pill">
                    {tokenText}
                  </span>
                </div>
                <p className="cz-ep__desc">{descriptionText}</p>
                {frontmatterEntries.length > 0 && (
                  <dl className="cz-ep__kv">
                    {frontmatterEntries.map(([k, v]) => (
                      <div key={k} className="cz-ep__kv-row">
                        <dt>{k}</dt>
                        <dd>{v}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </section>

              <div className="cz-ep__calls">
                <CallsCard
                  kind="skill"
                  name={name}
                  turns={turns}
                  toolStats={toolStats}
                  sessionTitle={sessionTitle}
                  onJumpSession={onJumpSession}
                />
              </div>
            </div>
          </div>
        )}
      </div>

      <footer className="cz-fp__foot">{footerParts.join(' · ')}</footer>
    </>
  );
}
