// 会话开头的「系统提示词」胶囊 + 右侧抽屉：左侧按来源分组的分节目录，右侧是全文原样，点目录跳到对应位置。
// 数据来自 /api/sessions/:id/system-prompt（主会话）或 …/subagent/:toolUseId/system-prompt（委派）。
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SpSegment, SpSource, SystemPromptVersion, SystemPromptView } from '@cosyee/shared';
import { IconButton } from '../../kit';
import { Icon } from '../../icons/Icon';
import { SelectionToolbar, type SelectionSource } from '../SelectionToolbar';
import { TranslationRow } from '../translate/AnswerTranslations';
import type { TranslationActions, TranslationItem } from '../translate/useTranslations';
import { SP_MSG_PREFIX, SP_PRE_ID, splitForTranslations } from './spTranslate';
import './systemPrompt.css';

const SRC_LABEL: Record<SpSource, string> = { cli: 'CLI 内置', app: '应用追加', user: '用户偏好', context: '环境上下文', skill: 'Skill' };
const SRC_ORDER: SpSource[] = ['cli', 'app', 'user', 'context', 'skill'];

const fmtK = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function fmtAt(at: number | null, i: number): string {
  if (at == null) return `第 ${i + 1} 版`;
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** 相对上一版新增或原文变化的段 */
function changedIds(view: SystemPromptView, vi: number): Set<string> {
  if (vi <= 0) return new Set();
  const prev = new Map(view.versions[vi - 1].segments.map((s) => [s.id, s.text]));
  return new Set(view.versions[vi].segments.filter((s) => prev.get(s.id) !== s.text).map((s) => s.id));
}

/** 占比取整且合计 100（最大余数法） */
function percents(vals: number[]): number[] {
  const sum = vals.reduce((a, b) => a + b, 0);
  if (!sum) return vals.map(() => 0);
  const raw = vals.map((v) => (v / sum) * 100);
  const out = raw.map(Math.floor);
  let left = 100 - out.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) {
    if (left <= 0) break;
    out[i] += 1;
    left -= 1;
  }
  return out;
}

interface Block { id: string | null; text: string; seg?: SpSegment }

/** 按段起点把全文切成块；块拼起来就是全文原样 */
function toBlocks(ver: SystemPromptVersion): Block[] {
  const segs = [...ver.segments].sort((a, b) => a.start - b.start);
  const out: Block[] = [];
  const first = segs[0]?.start ?? ver.text.length;
  if (first > 0) out.push({ id: null, text: ver.text.slice(0, first) });
  segs.forEach((s, i) => {
    const end = i + 1 < segs.length ? segs[i + 1].start : ver.text.length;
    out.push({ id: s.id, text: ver.text.slice(s.start, Math.max(s.start, end)), seg: s });
  });
  return out;
}

export interface SystemPromptCapsuleProps {
  kind: 'main' | 'delegate';
  /** 拉取视图；变了（换会话 / 换子代理）就重新拉 */
  load: () => Promise<SystemPromptView>;
  /** 变化时重新拉取（主会话用轮数：新一轮可能带来新版本） */
  refreshKey?: unknown;
  /** 选中翻译（不传则抽屉里没有「翻译」）：turnId 是 sysprompt:<段 id>，译文按所在会话保存 */
  onTranslate?: (source: SelectionSource) => void;
  translations?: readonly TranslationItem[];
  translationActions?: TranslationActions;
}

interface DrawerTranslate {
  onTranslate: (source: SelectionSource) => void;
  items: readonly TranslationItem[];
  actions: TranslationActions;
}

const SP_BLOCK_SELECTOR = '.sp-block[data-sp-tr]';
const spTurnId = (el: Element) => SP_MSG_PREFIX + (el.getAttribute('data-sp-tr') || SP_PRE_ID);

export function SystemPromptCapsule({ kind, load, refreshKey, onTranslate, translations, translationActions }: SystemPromptCapsuleProps) {
  const [view, setView] = useState<SystemPromptView | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    load().then((v) => alive && setView(v), () => {});
    return () => { alive = false; };
  }, [load, refreshKey]);
  if (!view) return null;
  const cur = view.versions[view.versions.length - 1];
  const none = !cur;
  const present = cur ? SRC_ORDER.filter((s) => cur.segments.some((x) => x.source === s)) : [];
  return (
    <>
      <button
        type="button"
        className={`sp-cap${none ? ' is-none' : ''}`}
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        title={none ? view.note : undefined}
      >
        {present.length > 0 && (
          <span className="sp-cap__dots" aria-hidden>
            {present.map((s) => <i key={s} className={`sp-dot sp-src-${s}`} />)}
          </span>
        )}
        <span className="sp-cap__label">{kind === 'main' ? '系统提示词' : '委派提示词'}</span>
        <span className="sp-cap__meta">{cur ? `${cur.segments.length} 段 · ${fmtK(cur.chars)} 字` : '未记录'}</span>
        {view.versions.length > 1 && <span className="sp-cap__upd">已更新</span>}
        <Icon name="chevron-right" size={14} />
      </button>
      {open && createPortal(
        <Drawer
          view={view}
          kind={kind}
          onClose={() => setOpen(false)}
          tr={onTranslate && translationActions ? { onTranslate, items: translations ?? [], actions: translationActions } : undefined}
        />,
        document.body,
      )}
    </>
  );
}

function Drawer({ view, kind, onClose, tr }: { view: SystemPromptView; kind: 'main' | 'delegate'; onClose: () => void; tr?: DrawerTranslate }) {
  const [vi, setVi] = useState(Math.max(0, view.versions.length - 1));
  const ver = view.versions[vi] as SystemPromptVersion | undefined;
  const [active, setActive] = useState<string | null>(ver?.segments[0]?.id ?? null);
  const [flash, setFlash] = useState<string | null>(null);
  const [shut, setShut] = useState(false);
  const [copied, setCopied] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const tocRef = useRef<HTMLElement>(null);
  const changed = useMemo(() => changedIds(view, vi), [view, vi]);
  const blocks = useMemo(() => (ver ? toBlocks(ver) : []), [ver]);
  const firstMsg = ver?.segments.find((s) => s.channel === 'message')?.id ?? null;
  // 译文按块分组（msgId = sysprompt:<段 id>）；原文找不到（段内容变了）的不显示
  const trItems = tr?.items;
  const trByBlock = useMemo(() => {
    const m = new Map<string, TranslationItem[]>();
    for (const it of trItems ?? []) {
      const id = it.source.msgId;
      if (!id.startsWith(SP_MSG_PREFIX)) continue;
      const key = id.slice(SP_MSG_PREFIX.length);
      const list = m.get(key);
      if (list) list.push(it);
      else m.set(key, [it]);
    }
    return m;
  }, [trItems]);

  const close = useCallback(() => {
    setShut(true);
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    setTimeout(onClose, reduce ? 0 : 160);
  }, [onClose]);

  // Esc 只关抽屉：捕获阶段处理并标记，外层子代理浮层不会跟着关
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [close]);

  // 滚动时目录高亮跟随：取起点已过视口上部 30% 线的最后一块；滚到底时取最后一块
  useEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    let raf = 0;
    const pick = () => {
      raf = 0;
      const nodes = [...root.querySelectorAll<HTMLElement>('[data-id]')];
      if (!nodes.length) return;
      let hit = nodes[0];
      if (root.scrollTop + root.clientHeight >= root.scrollHeight - 2) hit = nodes[nodes.length - 1];
      else {
        const line = root.getBoundingClientRect().top + root.clientHeight * 0.3;
        for (const n of nodes) {
          if (n.getBoundingClientRect().top <= line) hit = n;
          else break;
        }
      }
      if (hit.dataset.id) setActive(hit.dataset.id);
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(pick); };
    root.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      root.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [blocks]);

  // 目录（窄宽时是横向芯片条）把当前项滚进可见区
  useEffect(() => {
    if (!active) return;
    tocRef.current?.querySelector<HTMLElement>(`[data-toc="${CSS.escape(active)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active]);

  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 1400);
    return () => clearTimeout(t);
  }, [flash]);

  const jump = (id: string) => {
    setActive(id);
    setFlash(id);
    const el = bodyRef.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    el?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  };

  const copy = () => {
    if (!ver) return;
    void navigator.clipboard?.writeText(ver.text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };

  const groups = ver
    ? SRC_ORDER.map((s) => ({ s, segs: ver.segments.filter((x) => x.source === s) })).filter((g) => g.segs.length)
    : [];
  const total = ver?.chars ?? 0;
  const groupChars = (segs: SpSegment[]) => segs.reduce((n, s) => n + s.text.length, 0);
  const pct = useMemo(() => percents(groups.map((g) => groupChars(g.segs))), [ver]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className={`sp-layer${shut ? ' is-shut' : ''}`}>
      <div className="sp-scrim" onMouseDown={close} />
      <aside className="sp-drawer" role="dialog" aria-modal="true" aria-label={kind === 'main' ? '系统提示词' : '委派提示词'}>
        <header className="sp-head">
          <div className="sp-head__row">
            <h2 className="sp-head__title">{kind === 'main' ? '系统提示词' : '委派提示词'}</h2>
            {view.versions.length > 1 && (
              <div className="sp-ver" role="group" aria-label="版本">
                {view.versions.map((v, i) => (
                  <button
                    key={v.hash + i}
                    type="button"
                    className={`sp-ver__item${i === vi ? ' is-on' : ''}`}
                    aria-pressed={i === vi}
                    onClick={() => setVi(i)}
                  >
                    {fmtAt(v.at, i)}{i === view.versions.length - 1 ? ' · 当前' : ''}
                  </button>
                ))}
              </div>
            )}
            <span className="sp-spacer" />
            {ver && (
              <IconButton aria-label={copied ? '已复制' : '复制全文'} title={copied ? '已复制' : '复制全文'} size="sm" onClick={copy}>
                <Icon name={copied ? 'check' : 'copy'} size={14} />
              </IconButton>
            )}
            <IconButton aria-label="关闭" title="关闭 (Esc)" size="sm" onClick={close}>
              <Icon name="close" size={14} />
            </IconButton>
          </div>
          {ver && (
            <>
              <div className="sp-stat">
                <span className="sp-stat__num">{total.toLocaleString()}</span>
                <span className="sp-stat__unit">字 · {ver.segments.length} 段</span>
              </div>
              <div className="sp-bar" aria-hidden>
                {groups.map((g) => <i key={g.s} className={`sp-src-${g.s}`} style={{ flexGrow: groupChars(g.segs) }} />)}
              </div>
              <div className="sp-legend">
                {groups.map((g, gi) => (
                  <span key={g.s}>
                    <i className={`sp-dot sp-src-${g.s}`} />
                    {SRC_LABEL[g.s]} {pct[gi]}%
                  </span>
                ))}
              </div>
            </>
          )}
          {view.note && ver && (
            <p className="sp-note">
              <Icon name="info" size={12} />
              <span>{view.note}</span>
            </p>
          )}
        </header>

        {ver ? (
          <div className="sp-main">
            <nav className="sp-toc" aria-label="分节目录" ref={tocRef}>
              {groups.map((g) => (
                <div key={g.s} className="sp-toc__group">
                  <div className="sp-toc__label"><i className={`sp-dot sp-src-${g.s}`} />{SRC_LABEL[g.s]}</div>
                  {g.segs.map((s) => (
                    <button
                      key={s.id}
                      data-toc={s.id}
                      type="button"
                      className={`sp-toc__item${active === s.id ? ' is-on' : ''}`}
                      aria-current={active === s.id ? 'location' : undefined}
                      title={[s.heading, s.descZh].filter(Boolean).join('\n') || s.title}
                      onClick={() => jump(s.id)}
                    >
                      <span className="sp-toc__name">{s.title}</span>
                      {changed.has(s.id) && <span className="sp-toc__chg" aria-label="相对上一版有变化" />}
                      <span className="sp-toc__n">{fmtK(s.text.length)}</span>
                    </button>
                  ))}
                </div>
              ))}
            </nav>
            <div className="sp-body" ref={bodyRef} tabIndex={0} aria-label="全文">
              <div className="sp-text">
                {blocks.map((b, i) => (
                  <div key={b.id ?? `pre${i}`} className="sp-block-wrap">
                    {b.id && b.id === firstMsg && <div className="sp-channel" aria-hidden>随首条消息发送</div>}
                    <div
                      className={`sp-block${b.seg ? ` sp-src-${b.seg.source}` : ''}${flash === b.id ? ' is-flash' : ''}${b.id && changed.has(b.id) ? ' is-changed' : ''}`}
                      data-id={b.id ?? undefined}
                      data-sp-tr={tr ? b.id ?? SP_PRE_ID : undefined}
                    >
                      {tr && trByBlock.has(b.id ?? SP_PRE_ID)
                        ? splitForTranslations(b.text, trByBlock.get(b.id ?? SP_PRE_ID)!).map((p, pi) => (
                            <Fragment key={pi}>
                              {p.text}
                              {p.after.length > 0 && (
                                <div className="cz-tr-host sp-tr" data-cz-translation="">
                                  <div className="cz-tr" role="group" aria-label="译文">
                                    {p.after.map((it) => <TranslationRow key={it.key} item={it} actions={tr.actions} showSource={p.after.length > 1} />)}
                                  </div>
                                </div>
                              )}
                            </Fragment>
                          ))
                        : b.text}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <div className="sp-empty">{view.note ?? '没有记录'}</div>
        )}
      </aside>
      {tr && ver && (
        <SelectionToolbar
          scrollRef={bodyRef}
          resetKey={String(vi)}
          onTranslate={tr.onTranslate}
          answerSelector={SP_BLOCK_SELECTOR}
          turnIdOf={spTurnId}
        />
      )}
    </div>
  );
}
