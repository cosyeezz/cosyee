// Skill 页：全部内置 + 自装 skill。左列分组列表（沿用对象行样式与液态胶囊），右列该 skill 的结构体检
// （字数 / 各节 / references / 硬性规则 vs 上限）、纳入成长开关、上报点统计，底部「发起评估」。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EvolveGrowthOverview, EvolveMetric, EvolvePointStat, EvolveSkillRow } from '@cosyee/shared';
import { api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { LiquidCapsule } from '../motion/LiquidCapsule';
import { Badge, Button, Grid, Split, StatusDot, Switch } from '../kit';
import { Meter, PointStatRow, Kpi } from './PointStat';
import { EVOLVE_COMMAND } from './model';
import './EvolveTabs.css';

export interface SkillsTabProps {
  /** 头部刷新按钮的信号 */
  kick: number;
  /** 服务端推送计数：静默刷新 */
  rev: number;
  /** 初始选中的对象 */
  initialTarget?: string | null;
  onNotice: (msg: string) => void;
  /** 新开会话发送评估命令（面板随后关闭） */
  onEvaluate: (text: string) => void;
  /** 切到「问题 / 待处理」并选中该对象 */
  onViewIssues: (target: string) => void;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function typeBadge(row: EvolveSkillRow) {
  const s = row.structure;
  if (s?.hasSpec && s.specType === 'specialist') return <Badge variant="accent">专精</Badge>;
  if (s?.hasSpec && s.specType === 'catalog') return <Badge>目录</Badge>;
  return <Badge>默认</Badge>;
}

function MetricLine({ name, m, mono }: { name: string; m: EvolveMetric; mono?: boolean }) {
  return (
    <div className="cz-evolve-metric">
      <span className={`cz-evolve-metric__name${mono ? ' is-mono' : ''}`} title={name}>{name}</span>
      {m.limit !== undefined ? (
        <>
          <Meter ratio={m.actual / Math.max(1, m.limit)} tone={m.over ? 'danger' : 'accent'} label={`${name} ${m.actual} / ${m.limit}`} />
          <span className={`cz-evolve-metric__n${m.over ? ' is-over' : ''}`}>{m.actual} / {m.limit}</span>
        </>
      ) : (
        <>
          <span />
          <span className="cz-evolve-metric__n">{m.actual}</span>
        </>
      )}
    </div>
  );
}

export function SkillsTab({ kick, rev, initialTarget, onNotice, onEvaluate, onViewIssues }: SkillsTabProps) {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const [rows, setRows] = useState<EvolveSkillRow[] | null>(null);
  const [points, setPoints] = useState<EvolvePointStat[]>([]);
  const [overview, setOverview] = useState<EvolveGrowthOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(initialTarget ?? null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api.evolveSkills().then(
      (r) => {
        if (!alive.current) return;
        if (r && Array.isArray(r.skills)) {
          setRows(r.skills);
          setError(null);
        } else setError('返回的数据格式不对');
      },
      (e) => { if (alive.current) setError(errText(e)); },
    );
    api.evolveGrowthOverview().then(
      (r) => {
        if (!alive.current || !r) return;
        setOverview(r);
        setPoints(Array.isArray(r.points) ? r.points : []);
      },
      () => {},
    );
  }, []);
  useEffect(() => { load(); }, [load, kick, rev]);

  const builtin = useMemo(() => (rows ?? []).filter((r) => r.kind === 'builtin'), [rows]);
  const user = useMemo(() => (rows ?? []).filter((r) => r.kind === 'user'), [rows]);
  const effKey = (rows ?? []).some((r) => r.target === sel) ? sel : (rows ?? [])[0]?.target ?? null;
  const row = (rows ?? []).find((r) => r.target === effKey) ?? null;
  const myPoints = useMemo(() => points.filter((p) => p.target === effKey), [points, effKey]);

  const toggle = async (r: EvolveSkillRow, next: boolean) => {
    setBusy(true);
    setRows((l) => (l ?? []).map((x) => (x.target === r.target ? { ...x, included: next } : x)));
    try {
      await api.evolveSetGrowth(r.target, next);
      if (!alive.current) return;
      onNotice(next ? '已纳入成长' : '已移出成长');
      load();
    } catch (e) {
      if (!alive.current) return;
      setRows((l) => (l ?? []).map((x) => (x.target === r.target ? { ...x, included: !next } : x)));
      onNotice(`切换失败：${errText(e)}`);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const renderRow = (r: EvolveSkillRow) => {
    const over = r.structure?.overLimits.length ?? 0;
    return (
      <div className="cz-evolve-obj-wrap" key={r.target}>
        <button
          type="button"
          className={`cz-evolve-obj${r.target === effKey ? ' is-active' : ''}`}
          aria-current={r.target === effKey}
          onClick={() => setSel(r.target)}
          title={r.target}
        >
          <span className="cz-evolve-obj__top">
            <span className="cz-evolve-obj__name">{r.name}</span>
            <span className="cz-evolve-skill-row__meta">{typeBadge(r)}</span>
            {r.included && <StatusDot tone="ok" title="已纳入成长" />}
            {over > 0 && <Badge variant="danger" title={`超出上限 ${over} 项`}>超 {over}</Badge>}
            {r.openIssues > 0 && <span className="cz-evolve-obj__count" title={`未处理问题 ${r.openIssues}`}>{r.openIssues}</span>}
          </span>
        </button>
      </div>
    );
  };

  const aside = (
    <nav className="cz-evolve__aside cz-evolve-skills__aside" aria-label="全部 skill">
      <div className="cz-evolve__objs">
        <LiquidCapsule activeKey={effKey} selector=".cz-evolve-obj.is-active" axis="y" />
        {builtin.length > 0 && <h3 className="cz-evolve-sec__title cz-evolve-skills__group">内置<em>{builtin.length}</em></h3>}
        {builtin.map(renderRow)}
        {user.length > 0 && <h3 className="cz-evolve-sec__title cz-evolve-skills__group">自装<em>{user.length}</em></h3>}
        {user.map(renderRow)}
        {rows !== null && rows.length === 0 && <div className="cz-evolve__aside-empty">没有 skill</div>}
        {rows === null && !error && <div className="cz-evolve__aside-empty">读取中…</div>}
      </div>
    </nav>
  );

  const st = row?.structure ?? null;

  return (
    <>
      <div className="cz-evolve__body cz-evolve-skills-body">
        <Split className="cz-evolve-skills" sideWidth={244} aside={aside}>
          <section className="cz-evolve__main cz-evolve-skills__main" aria-live="polite">
            {error && rows === null && (
              <div className="cz-evolve-state is-error" role="alert">
                <Icon name="alert" size={18} />
                <div className="cz-evolve-state__title">暂时读不到 skill 列表</div>
                <div className="cz-evolve-state__desc">{error}</div>
                <Button variant="primary" onClick={load}>重试</Button>
              </div>
            )}
            {row && !st && (
              <div className="cz-evolve-state">
                <div className="cz-evolve-state__title">读不到这个 skill 的文件</div>
                <div className="cz-evolve-state__desc"><code>{row.target}</code> 的 SKILL.md 不存在或无法读取，可能已被删除。</div>
              </div>
            )}
            {row && st && (
              <>
                <div className="cz-evolve-skill__head">
                  <span className="cz-evolve-skill__name">{row.name}</span>
                  <code className="cz-evolve-skill__target" title={row.target}>{row.target}</code>
                  <Badge variant={row.kind === 'builtin' ? 'neutral' : 'accent'}>{row.kind === 'builtin' ? '内置' : '自装'}</Badge>
                  <label
                    className="cz-evolve-skill__switch"
                    title={row.candidate ? undefined : '这个对象不能纳入成长（没有可挂上报段的 SKILL.md）'}
                  >
                    <span>纳入成长</span>
                    <Switch
                      size="sm"
                      checked={row.included}
                      disabled={!row.candidate || busy}
                      aria-label="纳入成长"
                      onCheckedChange={(v) => void toggle(row, v)}
                    />
                  </label>
                </div>

                <Grid minItem={140} gap="2" className="cz-evolve-kpis cz-evolve-kpis--4">
                  <Kpi
                    label="SKILL.md 字数"
                    value={st.skillMd.actual}
                    sub={st.skillMd.limit !== undefined ? `/ ${st.skillMd.limit}` : undefined}
                    danger={st.skillMd.over}
                  />
                  <Kpi
                    label="description 字数"
                    value={st.description.actual}
                    sub={st.description.limit !== undefined ? `/ ${st.description.limit}` : undefined}
                    danger={st.description.over}
                  />
                  <Kpi
                    label="硬性规则"
                    value={st.hardRules.actual}
                    sub={st.hardRules.limit !== undefined ? `/ ${st.hardRules.limit}` : undefined}
                    danger={st.hardRules.over}
                  />
                  <Kpi label="超限项" value={st.overLimits.length} danger={st.overLimits.length > 0} />
                </Grid>

                <h3 className="cz-evolve-sec__title">各节<em>{st.sections.length}</em></h3>
                <div className="cz-evolve-metrics-list">
                  {st.sections.map((s) => <MetricLine key={s.name} name={s.name} m={s} />)}
                  {st.sections.length === 0 && <div className="cz-evolve-dim">没有按 ## 切分的节</div>}
                </div>

                <h3 className="cz-evolve-sec__title">references<em>{st.references.length}</em></h3>
                <div className="cz-evolve-metrics-list">
                  {st.references.map((r) => <MetricLine key={r.file} name={r.file} m={r} mono />)}
                  {st.references.length === 0 && <div className="cz-evolve-dim">没有 references 文件</div>}
                </div>

                <h3 className="cz-evolve-sec__title">上报点<em>{row.included ? myPoints.length : 0}</em></h3>
                {row.included ? (
                  <div className="cz-evolve-points">
                    {myPoints.map((p) => <PointStatRow key={p.point} stat={p} />)}
                    {myPoints.length === 0 && <div className="cz-evolve-dim">{overview ? '这个 skill 还没有声明上报点' : '读取中…'}</div>}
                  </div>
                ) : (
                  <div className="cz-evolve-dim">纳入成长后，skill 末尾会渲染上报段，并在这里统计命中与使用。</div>
                )}
              </>
            )}
          </section>
        </Split>
      </div>

      <footer className="cz-evolve__foot">
        <span className="cz-evolve__foot-hint">
          {row ? <>新建会话并直接发送 <code>{EVOLVE_COMMAND} structure:{row.target}</code></> : '选择一个 skill 发起评估'}
        </span>
        <span className="cz-evolve__foot-acts">
          {row && row.openIssues > 0 && (
            <Button variant="ghost" onClick={() => onViewIssues(row.target)}>查看问题 {row.openIssues}</Button>
          )}
          <Button
            variant="primary"
            disabled={!row || !st}
            onClick={() => row && onEvaluate(`${EVOLVE_COMMAND} structure:${row.target}`)}
          >
            <Icon name="wand" size={13} />
            发起评估
          </Button>
        </span>
      </footer>
    </>
  );
}
