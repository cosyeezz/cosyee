// 「Prompt」页：按注入顺序显示最终提示词（与运行时同一组拼装函数产出，见 server/src/systemPrompt/assemble.ts）。
// 主会话 / 子代理：左列目录（序号、来源、字数），右列逐段卡片（展开看全文、来源、所属对象的上报问题与优化记录）。
// 用户偏好：见 PromptPref.tsx。底部「优化」新建会话发送 /cosyee:evolve <对象>，方案在那个会话的对话里确认后执行。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DelegatePromptPreview, EvolveChange, EvolveIssue, EvolveSummary, MainPromptPreview, PromptEditable, PromptSourceKind } from '@cosyee/shared';
import { api } from '../../core/api';
import { Chevron } from '../context/Fold';
import { Icon } from '../icons/Icon';
import { Badge, Select } from '../kit';
import { LiquidCapsule } from '../motion/LiquidCapsule';
import { ChangeCard } from './ChangeCard';
import { ExecutionMode } from './ExecutionMode';
import { Count } from './IssueRow';
import { changeTargets, EVOLVE_COMMAND, isIssueList, PROMPT_MAIN_EXTRA_TARGETS, promptSection, promptTargetDesc, promptTargetName, type PromptTab as Section } from './model';
import { PromptCatalog } from './PromptCatalog';
import { PromptPref } from './PromptPref';
import { PromptReceipt } from './PromptReceipt';
import { TargetIssues } from './TargetIssues';
import './PromptTab.css';

export interface PromptTabProps {
  section: Section;
  summary: EvolveSummary | null;
  rev: number;
  kick: number;
  /** 主会话视图按这个会话的配置拼（委派、跨机等）；没有时按默认配置 */
  sessionId?: string | null;
  /** 打开时要选中的对象（属于本页时生效） */
  focusTarget?: string | null;
  focusNonce?: number;
  onNotice: (msg: string) => void;
  onJump: (sessionId: string) => void;
  /** 新建会话并发送这段文字，随后关闭面板 */
  onStart: (text: string) => void;
  /** 切到 Prompt 的另一页（「用户偏好」段跳去编辑） */
  onSection: (s: Section) => void;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const SOURCE_LABEL: Record<PromptSourceKind, string> = { factory: '出厂文件', user: '用户副本', code: '代码常量', backend: '后端自带' };
const EDIT_LABEL: Record<PromptEditable, string> = { evolve: '可优化', direct: '可直接编辑', code: '代码常量', backend: '后端内置' };
const EDIT_TITLE: Record<PromptEditable, string> = {
  evolve: '通过自我优化修改（新建优化会话，方案确认后写入用户副本）',
  direct: '在「用户偏好」页直接编辑',
  code: '写在代码里，改动要改源码',
  backend: '委派后端自带，本应用改不了',
};

/** 目录与卡片共用的一项 */
interface Item {
  key: string;
  group: 'seg' | 'tool' | 'msg' | 'extra';
  title: string;
  text?: string;
  parameters?: MainPromptPreview['tools'][number]['parameters'];
  sourceKind?: PromptSourceKind;
  sourceRef?: string;
  editable?: PromptEditable;
  condition?: string;
  target?: string;
  note?: string;
}

const GROUP_LABEL: Record<Item['group'], string> = { seg: '系统提示词', tool: '工具描述', msg: '首条消息', extra: '不在提示词里' };

/** 待处理问题与变更记录：一次拉全部，按对象分 */
function useEvolveData(rev: number, kick: number) {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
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
  const loadChanges = useCallback(() => {
    api.evolveChanges().then(
      (r) => { if (alive.current) setChanges(r && Array.isArray(r.changes) ? r.changes : []); },
      () => { if (alive.current) setChanges((c) => c ?? []); },
    );
  }, []);
  useEffect(() => { loadChanges(); }, [loadChanges, rev, kick]);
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
  return { alive, open, openErr, loadOpen, changes, loadChanges, counts };
}
export type EvolveData = ReturnType<typeof useEvolveData>;

export function PromptTab(props: PromptTabProps) {
  const data = useEvolveData(props.rev, props.kick);
  if (props.section === 'pref') return <PromptPref data={data} rev={props.rev} kick={props.kick} onNotice={props.onNotice} onJump={props.onJump} />;
  return <PromptDoc {...props} data={data} />;
}

function PromptDoc({ section, sessionId, rev, kick, focusTarget, focusNonce = 0, onNotice, onJump, onStart, onSection, data }: PromptTabProps & { data: EvolveData }) {
  const { counts } = data;
  const isSub = section === 'sub';

  // 子代理视图：后端与代理（focusTarget 是 agent:x 时落在 x）
  const [backend, setBackend] = useState('claude');
  const [agent, setAgent] = useState(() => (focusTarget?.startsWith('agent:') ? focusTarget.slice('agent:'.length) : 'research'));

  const [view, setView] = useState<MainPromptPreview | DelegatePromptPreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [modeRev, setModeRev] = useState(0);
  useEffect(() => {
    let current = true;
    const p = isSub ? api.evolvePromptSub(backend, agent) : api.evolvePromptMain(sessionId);
    p.then(
      (v) => {
        if (!current) return;
        if (Array.isArray(v?.segments)) { setView(v); setErr(null); } else setErr('返回内容不对');
      },
      (e) => { if (current) setErr(errText(e)); },
    );
    return () => { current = false; };
  }, [isSub, backend, agent, sessionId, rev, kick, modeRev]);

  const items = useMemo<Item[]>(() => {
    if (!view) return [];
    const segs: Item[] = view.segments.map((s) => ({
      key: s.id, group: 'seg', title: s.title, text: s.text,
      sourceKind: s.source.kind, sourceRef: s.source.ref, editable: s.editable, condition: s.condition, target: s.target,
    }));
    if (view.view === 'main') {
      return [
        ...segs,
        ...view.tools.map((t): Item => ({ key: `tool:${t.name}`, group: 'tool', title: t.name, text: t.description, parameters: t.parameters, editable: t.target ? 'evolve' : 'code', sourceKind: t.target ? 'factory' : 'code', ...(t.target ? { sourceRef: 'delegate/tools.json', target: t.target } : {}), condition: t.condition })),
        ...PROMPT_MAIN_EXTRA_TARGETS.map((t): Item => ({ key: t, group: 'extra', title: promptTargetName(t), note: promptTargetDesc(t), target: t, editable: 'evolve' })),
      ];
    }
    return [...segs, ...view.firstMessage.map((m): Item => ({ key: `msg:${m.id}`, group: 'msg', title: m.title, note: m.note }))];
  }, [view]);

  const [openKeys, setOpenKeys] = useState<Set<string>>(new Set());
  const [active, setActive] = useState<string | null>(null);
  const bodyRef = useRef<HTMLElement>(null);
  const goTo = useCallback((key: string, expand = true) => {
    setActive(key);
    if (expand) setOpenKeys((s) => (s.has(key) ? s : new Set(s).add(key)));
    requestAnimationFrame(() => {
      bodyRef.current?.querySelector(`[data-key="${CSS.escape(key)}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
  }, []);
  // 从轻提示 / 问题跳进来：定位到该对象对应的第一项
  const lastNonce = useRef(-1);
  useEffect(() => {
    if (!items.length || focusNonce === lastNonce.current) return;
    lastNonce.current = focusNonce;
    if (!focusTarget || promptSection(focusTarget) !== section) return;
    const hit = items.find((i) => i.target === focusTarget);
    if (hit) goTo(hit.key);
  }, [items, focusNonce, focusTarget, section, goTo]);

  const toggle = (key: string) => {
    setActive(key);
    setOpenKeys((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  };

  // 目录在窄宽度下变成横排（容器查询），液态胶囊随之换成横向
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

  const segItems = items.filter((i) => i.group === 'seg');
  const total = segItems.reduce((n, i, k) => n + (i.text?.length ?? 0) + (k > 0 ? 2 : 0), 0);
  const activeItem = items.find((i) => i.key === active) ?? null;
  const command = activeItem?.target && activeItem.editable === 'evolve' ? `${EVOLVE_COMMAND} ${activeItem.target}` : null;
  const activeN = activeItem?.target ? counts.get(activeItem.target)?.count ?? 0 : 0;

  let no = 0;
  const numbered = items.map((i) => ({ item: i, no: i.group === 'seg' ? ++no : null }));
  const groups = (['seg', 'tool', 'msg', 'extra'] as const).map((g) => ({ g, list: numbered.filter((x) => x.item.group === g) })).filter((x) => x.list.length);

  return (
    <>
      <div className="cz-evolve__body cz-evolve-prompt cz-pp">
        <nav className="cz-evolve__aside" aria-label="提示词目录">
          <div ref={listRef} className="cz-evolve__objs cz-pp-toc">
            <LiquidCapsule activeKey={`${section}:${active}`} selector=".cz-evolve-obj.is-active" axis={horizontal ? 'x' : 'y'} />
            {groups.map(({ g, list }) => (
              <div key={g} className="cz-pp-toc__group" role="group" aria-label={GROUP_LABEL[g]}>
                <div className="cz-pp-toc__label">{GROUP_LABEL[g]}</div>
                {list.map(({ item, no: n }) => {
                  const c = item.target ? counts.get(item.target) : undefined;
                  return (
                    <div className="cz-evolve-obj-wrap" key={item.key}>
                      <button
                        type="button"
                        className={`cz-evolve-obj cz-pp-toc__item${item.key === active ? ' is-active' : ''}`}
                        aria-current={item.key === active}
                        onClick={() => goTo(item.key)}
                        title={item.sourceRef ? `${item.title}（${item.sourceRef}）` : item.title}
                      >
                        <span className="cz-evolve-obj__top">
                          {n !== null && <span className="cz-pp-no">{n}</span>}
                          {item.sourceKind && <i className={`cz-pp-dot is-${item.sourceKind}`} aria-hidden />}
                          <span className="cz-evolve-obj__name">{item.title}</span>
                          {c?.severe && <span className="cz-evolve-dot is-severe" title="有严重问题" />}
                          {c && c.count > 0 && <Count value={c.count} className="cz-evolve-obj__count" />}
                          {item.text !== undefined && <span className="cz-pp-toc__n">{item.text.length}</span>}
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </nav>

        <section ref={bodyRef} className="cz-evolve__main cz-pp-main" aria-live="polite">
          {!isSub && <ExecutionMode sessionId={sessionId} onSaved={() => setModeRev((n) => n + 1)} />}
          {!isSub && <PromptCatalog key={kick} />}
          {!isSub && sessionId && <PromptReceipt key={`receipt:${sessionId}`} sessionId={sessionId} />}
          {isSub && (
            <div className="cz-pp-pick">
              <label className="cz-pp-pick__f">
                <span>后端</span>
                <Select
                  size="sm"
                  aria-label="委派后端"
                  value={backend}
                  onValueChange={setBackend}
                  options={((view as DelegatePromptPreview | null)?.backends ?? [backend]).map((b) => ({ value: b, label: b }))}
                />
              </label>
              <label className="cz-pp-pick__f">
                <span>代理</span>
                <Select
                  size="sm"
                  aria-label="子代理"
                  value={agent}
                  onValueChange={setAgent}
                  options={((view as DelegatePromptPreview | null)?.agents ?? [{ name: agent, description: '' }]).map((a) => ({ value: a.name, label: a.name }))}
                />
              </label>
            </div>
          )}
          {view && (
            <p className="cz-pp-lead">
              <Icon name="info" size={12} />
              {view.view === 'main'
                ? <span>{view.backendNote}。下面是本应用追加的部分，按注入顺序排列，共 <b>{segItems.length}</b> 段 <b>{total}</b> 字。</span>
                : <span>后端自带的系统提示不在其中。{view.channel.text}{view.channel.message ? '（拼在首条消息前）' : ''}；共 <b>{segItems.length}</b> 段 <b>{total}</b> 字。</span>}
            </p>
          )}
          {err && !view && (
            <div className="cz-evolve-state is-error" role="alert">
              <div className="cz-evolve-state__desc">暂时读不到提示词：{err}</div>
            </div>
          )}
          {!view && !err && <div className="cz-evolve-dim">读取中…</div>}

          {groups.map(({ g, list }) => (
            <div key={g} className="cz-pp-group">
              {g !== 'seg' && <h3 className="cz-evolve-sec__title">{GROUP_LABEL[g]}<em>{list.length}</em></h3>}
              {list.map(({ item, no: n }) => (
                <SegCard
                  key={item.key}
                  item={item}
                  no={n}
                  open={openKeys.has(item.key)}
                  active={item.key === active}
                  count={item.target ? counts.get(item.target)?.count ?? 0 : 0}
                  onToggle={() => toggle(item.key)}
                  data={data}
                  onNotice={onNotice}
                  onJump={onJump}
                  onPref={() => onSection('pref')}
                />
              ))}
            </div>
          ))}
        </section>
      </div>

      <footer className="cz-evolve__foot">
        <span className="cz-evolve__foot-hint">
          {command ? <>新建会话并发送 <code>{command}</code>，方案在对话里确认后执行</> : '选中「可优化」的段后可发起优化'}
        </span>
        <span className="cz-evolve__foot-acts">
          <button
            type="button"
            className="cz-evolve-btn is-primary"
            disabled={!command}
            title={command ? `新建会话并直接发送 ${command}` : '当前段不能通过自我优化修改'}
            onClick={() => command && onStart(command)}
          >
            <Icon name="wand" size={13} />
            优化{activeN > 0 && <span className="cz-evolve-btn__n">{activeN}</span>}
          </button>
        </span>
      </footer>
    </>
  );
}

function SegCard({ item, no, open, active, count, onToggle, data, onNotice, onJump, onPref }: {
  item: Item;
  no: number | null;
  open: boolean;
  active: boolean;
  count: number;
  onToggle: () => void;
  data: EvolveData;
  onNotice: (msg: string) => void;
  onJump: (sessionId: string) => void;
  onPref: () => void;
}) {
  const expandable = item.text !== undefined || !!item.target;
  return (
    <article className={`cz-pp-seg${open ? ' is-open' : ''}${active ? ' is-active' : ''}`} data-key={item.key}>
      <button type="button" className="cz-pp-seg__head" aria-expanded={expandable ? open : undefined} onClick={onToggle}>
        {no !== null && <span className="cz-pp-no">{no}</span>}
        {item.sourceKind && <i className={`cz-pp-dot is-${item.sourceKind}`} aria-hidden />}
        <span className="cz-pp-seg__title">{item.title}</span>
        {item.condition && <span className="cz-pp-cond">{item.condition}</span>}
        <span className="cz-pp-seg__meta">
          {count > 0 && <Count value={count} className="cz-evolve-obj__count" />}
          {item.editable && <Badge variant={item.editable === 'evolve' ? 'accent' : item.editable === 'direct' ? 'ok' : 'neutral'} className="cz-pp-seg__badge" title={EDIT_TITLE[item.editable]}>{EDIT_LABEL[item.editable]}</Badge>}
          {item.text !== undefined && <span className="cz-pp-seg__n">{item.text.length} 字</span>}
          {expandable && <Chevron open={open} size={11} />}
        </span>
      </button>
      {item.note && !open && <div className="cz-pp-seg__note">{item.note}</div>}
      {open && (
        <div className="cz-pp-seg__body">
          {item.note && <div className="cz-pp-seg__note is-in">{item.note}</div>}
          {item.text !== undefined && <pre className="cz-pp-seg__text">{item.text || '（空）'}</pre>}
          {!!item.parameters?.length && (
            <section aria-label="声明参数" className="cz-catalog-params">
              <b>声明参数 · 只读</b>
              <p className="cz-pp-lead">必填标记仅来自静态 Schema，未标记的参数仍可能在特定条件下必填。</p>
              <dl>
                {item.parameters.map((param) => (
                  <div key={param.name}>
                    <dt><code>{param.name}</code>{param.required && ' · 必填'}</dt>
                    <dd>{param.description || '暂无说明'}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
          {item.sourceKind && (
            <div className="cz-pp-seg__src">
              <span>{SOURCE_LABEL[item.sourceKind]}</span>
              <code title={item.sourceRef}>{item.sourceRef}</code>
              {item.editable === 'direct' && (
                <button type="button" className="cz-pp-link" onClick={onPref}>去「用户偏好」编辑</button>
              )}
            </div>
          )}
          {item.target && item.editable === 'evolve' && <TargetDetail target={item.target} data={data} onNotice={onNotice} onJump={onJump} />}
        </div>
      )}
    </article>
  );
}

/** 段所属对象的上报问题与优化记录 */
export function TargetDetail({ target, data, onNotice, onJump }: { target: string; data: EvolveData; onNotice: (msg: string) => void; onJump: (sessionId: string) => void }) {
  const { open, openErr, loadOpen, changes, loadChanges, alive } = data;
  const issues = useMemo(() => (open ? open.filter((i) => i.target === target) : null), [open, target]);
  const mine = useMemo(
    () => (changes ?? []).filter((c) => changeTargets(c, open ?? []).includes(target as never)).sort((a, b) => b.at - a.at),
    [changes, open, target],
  );
  const [histOpen, setHistOpen] = useState(false);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const revert = async (id: string) => {
    setBusy((s) => new Set(s).add(id));
    try {
      await api.evolveRevert(id);
      onNotice('已回退');
      loadChanges();
    } catch (e) {
      onNotice(`回退失败：${errText(e)}`);
    } finally {
      if (alive.current) setBusy((s) => { const n = new Set(s); n.delete(id); return n; });
    }
  };
  return (
    <div className="cz-pp-target">
      <div className="cz-pp-target__line">
        <span>所属对象</span>
        <code>{target}</code>
        <span className="cz-pp-target__issues">{issues === null ? (openErr ? `读不到问题：${openErr}` : '读取中…') : `上报 ${issues.length}`}</span>
      </div>
      {issues && issues.length > 0 && (
        <TargetIssues issues={issues} onChanged={loadOpen} onJump={onJump} onNotice={onNotice} emptyText="" />
      )}
      <section className={`cz-evolve-prompt__hist${histOpen ? ' is-open' : ''}`}>
        <button type="button" className="cz-evolve-pfile__head" aria-expanded={histOpen} onClick={() => setHistOpen((v) => !v)}>
          <span className="cz-evolve-pfile__name">优化记录</span>
          <span className="cz-evolve-pfile__n">{changes === null ? '读取中…' : `${mine.length} 次`}</span>
          <Chevron open={histOpen} size={11} />
        </button>
        {histOpen && (
          <div className="cz-evolve-changes">
            {mine.map((c) => <ChangeCard key={c.id} change={c} busy={busy.has(c.id)} onRevert={(id) => void revert(id)} />)}
            {changes !== null && mine.length === 0 && <div className="cz-evolve-dim">还没有改过这个对象。</div>}
          </div>
        )}
      </section>
    </div>
  );
}
