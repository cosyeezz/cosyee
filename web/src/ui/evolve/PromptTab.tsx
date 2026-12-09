// 「Prompt」页：优化主代理 / 子代理 / 工具的提示词。子页由面板顶部分段切换，这里只渲染当前一组。
// 左列：这一组的对象（待处理次数、字数预算）；右列：用途与字数、上报的问题、提示词文件、优化记录。
// 底部「优化」新建会话发送 /cosyee:evolve <对象>，方案在那个会话的对话里确认后执行（不再有面板审批）。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { EvolveChange, EvolveFileInfo, EvolveIssue, EvolveSummary } from '@cosyee/shared';
import { api } from '../../core/api';
import { Chevron } from '../context/Fold';
import { Icon } from '../icons/Icon';
import { LiquidCapsule } from '../motion/LiquidCapsule';
import { Bar, charsTone } from './Bar';
import { ChangeCard } from './ChangeCard';
import { Count } from './IssueRow';
import { changeTargets, EVOLVE_COMMAND, isIssueList, PROMPT_TARGETS, promptSection, promptTargetDesc, promptTargetName, type PromptTab as Section } from './model';
import { TargetIssues } from './TargetIssues';

export interface PromptTabProps {
  section: Section;
  summary: EvolveSummary | null;
  rev: number;
  kick: number;
  /** 打开时要选中的对象（属于本组时生效） */
  focusTarget?: string | null;
  focusNonce?: number;
  onNotice: (msg: string) => void;
  onJump: (sessionId: string) => void;
  /** 新建会话并发送这段文字，随后关闭面板 */
  onStart: (text: string) => void;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function PromptTab({ section, summary, rev, kick, focusTarget, focusNonce = 0, onNotice, onJump, onStart }: PromptTabProps) {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // 待处理问题：一次拉全部，按对象分
  const [open, setOpen] = useState<EvolveIssue[] | null>(null);
  const [openErr, setOpenErr] = useState<string | null>(null);
  const loadOpen = useCallback(() => {
    api.evolveIssues('open').then(
      (r) => {
        if (!alive.current) return;
        if (isIssueList(r)) { setOpen(r.issues); setOpenErr(null); } else setOpenErr('返回的数据格式不对');
      },
      (e) => { if (alive.current) setOpenErr(errText(e)); },
    );
  }, []);
  useEffect(() => { loadOpen(); }, [loadOpen, rev, kick]);

  const [changes, setChanges] = useState<EvolveChange[] | null>(null);
  useEffect(() => {
    api.evolveChanges().then(
      (r) => { if (alive.current) setChanges(r && Array.isArray(r.changes) ? r.changes : []); },
      () => { if (alive.current) setChanges((c) => c ?? []); },
    );
  }, [rev, kick]);

  // 左列：本组固定对象 + summary 里属于本组的其它对象
  const targets = useMemo(() => {
    const list = [...PROMPT_TARGETS[section]];
    for (const t of summary?.targets ?? []) if (promptSection(t.target) === section && !list.includes(t.target)) list.push(t.target);
    return list;
  }, [section, summary]);
  const counts = useMemo(() => {
    const m = new Map<string, { count: number; severe: boolean }>();
    for (const i of open ?? []) {
      const c = m.get(i.target) ?? { count: 0, severe: false };
      c.count += 1;
      c.severe ||= i.severe;
      m.set(i.target, c);
    }
    return m;
  }, [open]);

  const [sel, setSel] = useState<string | null>(focusTarget && promptSection(focusTarget) === section ? focusTarget : null);
  const lastNonce = useRef(focusNonce);
  useEffect(() => {
    if (focusNonce === lastNonce.current) return;
    lastNonce.current = focusNonce;
    if (focusTarget && promptSection(focusTarget) === section) setSel(focusTarget);
  }, [focusNonce, focusTarget, section]);
  const target = sel && targets.includes(sel) ? sel : targets[0] ?? null;

  // 选中对象的文件（当前用户副本，含字数与出厂字数）
  const [files, setFiles] = useState<Record<string, EvolveFileInfo[] | string>>({});
  useEffect(() => {
    if (!target) return;
    api.evolveList(target).then(
      (r) => { if (alive.current) setFiles((f) => ({ ...f, [target]: r && Array.isArray(r.files) ? r.files : '返回的数据格式不对' })); },
      (e) => { if (alive.current) setFiles((f) => ({ ...f, [target]: errText(e) })); },
    );
  }, [target, rev, kick]);
  const fileState = target ? files[target] : undefined;
  const fileList = Array.isArray(fileState) ? fileState : [];

  const tSummary = summary?.targets.find((t) => t.target === target);
  const chars = tSummary?.chars ?? (() => {
    const text = fileList.filter((f) => !f.file.endsWith('.json'));
    if (text.length === 0) return undefined;
    return {
      current: text.reduce((n, f) => n + f.chars, 0),
      factory: text.reduce((n, f) => n + f.factoryChars, 0),
      limit: text.reduce((n, f) => n + f.charLimit, 0),
    };
  })();
  const myIssues = useMemo(() => (open ? open.filter((i) => i.target === target) : null), [open, target]);
  const myChanges = useMemo(() => {
    if (!target || !changes) return [];
    const fileSet = new Set(fileList.map((f) => f.file));
    return changes
      .filter((c) => changeTargets(c, open ?? []).includes(target as never) || c.files.some((f) => fileSet.has(f.file)))
      .sort((a, b) => b.at - a.at);
  }, [changes, target, fileList, open]);

  const [openFiles, setOpenFiles] = useState<Set<string>>(new Set());
  const [histOpen, setHistOpen] = useState(false);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const revert = async (id: string) => {
    setBusy((s) => new Set(s).add(id));
    try {
      await api.evolveRevert(id);
      onNotice('已回退');
      const r = await api.evolveChanges();
      if (alive.current && r && Array.isArray(r.changes)) setChanges(r.changes);
    } catch (e) {
      onNotice(`回退失败：${errText(e)}`);
    } finally {
      if (alive.current) setBusy((s) => { const n = new Set(s); n.delete(id); return n; });
    }
  };

  // 对象列表在窄宽度下变成横排（容器查询），液态胶囊随之换成横向
  const listRef = useRef<HTMLDivElement>(null);
  const [horizontal, setHorizontal] = useState(false);
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const f = () => setHorizontal(getComputedStyle(el).flexDirection === 'row');
    f();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(f);
    ro.observe(el.closest('.cz-evolve') ?? el);
    return () => ro.disconnect();
  }, []);

  const command = target ? `${EVOLVE_COMMAND} ${target}` : EVOLVE_COMMAND;
  const issueN = myIssues?.length ?? 0;

  return (
    <>
      <div className="cz-evolve__body cz-evolve-prompt">
        <nav className="cz-evolve__aside" aria-label="提示词对象">
          <div ref={listRef} className="cz-evolve__objs">
            <LiquidCapsule activeKey={`${section}:${target}`} selector=".cz-evolve-obj.is-active" axis={horizontal ? 'x' : 'y'} />
            {targets.map((t) => {
              const c = counts.get(t);
              return (
                <div className="cz-evolve-obj-wrap" key={t}>
                  <button
                    type="button"
                    className={`cz-evolve-obj${t === target ? ' is-active' : ''}`}
                    aria-current={t === target}
                    onClick={() => setSel(t)}
                    title={`${promptTargetName(t)}（${t}）`}
                  >
                    <span className="cz-evolve-obj__top">
                      <span className="cz-evolve-obj__name">{promptTargetName(t)}</span>
                      {c?.severe && <span className="cz-evolve-dot is-severe" title="有严重问题" />}
                      <Count value={c?.count ?? 0} className={`cz-evolve-obj__count${c?.count ? '' : ' is-zero'}`} />
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
        </nav>

        <section className="cz-evolve__main" aria-live="polite">
          {target && (
            <div className="cz-evolve-target">
              <div className="cz-evolve-target__line">
                <strong>{promptTargetName(target)}</strong>
                <code>{target}</code>
              </div>
              <div className="cz-evolve-prompt__desc">{promptTargetDesc(target)}</div>
              {chars && chars.limit > 0 && (
                <div className="cz-evolve-target__chars">
                  <span>字数</span>
                  <Bar p={chars.current / Math.max(1, chars.limit)} mark={chars.factory / Math.max(1, chars.limit)} tone={charsTone(chars)} />
                  <span className="cz-evolve-dim">{chars.current} / 预算 {chars.limit}（出厂 {chars.factory}）</span>
                </div>
              )}
              {(tSummary?.upstreamPending?.length ?? 0) > 0 && (
                <div className="cz-evolve-target__note">
                  <Icon name="info" size={12} />
                  出厂版本有更新：{tSummary!.upstreamPending!.join('、')}。合并交给优化会话处理。
                </div>
              )}
            </div>
          )}

          <h3 className="cz-evolve-sec__title">上报的问题<em>{issueN}</em></h3>
          {openErr && open === null ? (
            <div className="cz-evolve-state is-error" role="alert">
              <div className="cz-evolve-state__desc">暂时读不到问题：{openErr}</div>
            </div>
          ) : (
            <TargetIssues
              issues={myIssues}
              onChanged={loadOpen}
              onJump={onJump}
              onNotice={onNotice}
              emptyText="这个对象没有待处理的上报。执行中遇到的规则冲突、文档不符、子代理核验不通过等会记在这里。"
            />
          )}

          <h3 className="cz-evolve-sec__title">提示词文件<em>{fileList.length}</em></h3>
          {typeof fileState === 'string' ? (
            <div className="cz-evolve-dim">读不到文件：{fileState}</div>
          ) : fileState === undefined ? (
            <div className="cz-evolve-dim">读取中…</div>
          ) : fileList.length === 0 ? (
            <div className="cz-evolve-dim">这个对象没有可改的文件。</div>
          ) : (
            <div className="cz-evolve-prompt__files">
              {fileList.map((f) => {
                const on = openFiles.has(f.file);
                const changed = f.chars !== f.factoryChars;
                return (
                  <article key={f.file} className={`cz-evolve-pfile${on ? ' is-open' : ''}`}>
                    <button
                      type="button"
                      className="cz-evolve-pfile__head"
                      aria-expanded={on}
                      onClick={() => setOpenFiles((s) => { const n = new Set(s); if (n.has(f.file)) n.delete(f.file); else n.add(f.file); return n; })}
                    >
                      <span className="cz-evolve-pfile__name" title={f.file}>{f.file.split('/').pop()}</span>
                      {changed && <span className="cz-evolve-tag is-up" title={`出厂 ${f.factoryChars} 字`}>已改动</span>}
                      {f.upstream && <span className="cz-evolve-tag is-up">有出厂更新</span>}
                      <span className="cz-evolve-pfile__n">{f.chars}{f.charLimit > 0 ? ` / ${f.charLimit}` : ''} 字</span>
                      <Chevron open={on} size={11} />
                    </button>
                    {on && <pre className="cz-evolve-pfile__body">{f.content || '（空）'}</pre>}
                  </article>
                );
              })}
            </div>
          )}

          <section className={`cz-evolve-prompt__hist${histOpen ? ' is-open' : ''}`}>
            <button type="button" className="cz-evolve-pfile__head" aria-expanded={histOpen} onClick={() => setHistOpen((v) => !v)}>
              <span className="cz-evolve-pfile__name">优化记录</span>
              <span className="cz-evolve-pfile__n">{changes === null ? '读取中…' : `${myChanges.length} 次`}</span>
              <Chevron open={histOpen} size={11} />
            </button>
            {histOpen && (
              <div className="cz-evolve-changes">
                {myChanges.map((c) => <ChangeCard key={c.id} change={c} busy={busy.has(c.id)} onRevert={(id) => void revert(id)} />)}
                {changes !== null && myChanges.length === 0 && <div className="cz-evolve-dim">还没有改过这个对象。</div>}
              </div>
            )}
          </section>
        </section>
      </div>

      <footer className="cz-evolve__foot">
        <span className="cz-evolve__foot-hint">
          新建会话并发送 <code>{command}</code>，方案在对话里确认后执行
        </span>
        <span className="cz-evolve__foot-acts">
          <button
            type="button"
            className="cz-evolve-btn is-primary"
            disabled={!target}
            title={`新建会话并直接发送 ${command}`}
            onClick={() => onStart(command)}
          >
            <Icon name="wand" size={13} />
            优化{issueN > 0 && <span className="cz-evolve-btn__n">{issueN}</span>}
          </button>
        </span>
      </footer>
    </>
  );
}
