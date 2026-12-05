// 自成长页：上报点声明与命中统计、经验库、知识库（growth 层，源码模式可写入出厂）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EvolveGrowthOverview } from '@cosyee/shared';
import { api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { ConfirmActionButton } from '../sidebar/ActionButtons';
import { Badge, Button, Card, Grid } from '../kit';
import { Kpi, PointStatRow, pctText } from './PointStat';
import { displayTarget } from './model';
import './EvolveTabs.css';

export interface GrowthTabProps {
  kick: number;
  rev: number;
  onNotice: (msg: string) => void;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function GrowthTab({ kick, rev, onNotice }: GrowthTabProps) {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const [data, setData] = useState<EvolveGrowthOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());

  const load = useCallback(() => {
    api.evolveGrowthOverview().then(
      (r) => {
        if (!alive.current) return;
        if (r && Array.isArray(r.points) && Array.isArray(r.notes) && Array.isArray(r.knowledge)) {
          setData(r);
          setError(null);
        } else setError('返回的数据格式不对');
      },
      (e) => { if (alive.current) setError(errText(e)); },
    );
  }, []);
  useEffect(() => { load(); }, [load, kick, rev]);

  const byTarget = useMemo(() => {
    const m = new Map<string, EvolveGrowthOverview['points']>();
    for (const p of data?.points ?? []) m.set(p.target, [...(m.get(p.target) ?? []), p]);
    return [...m.entries()];
  }, [data]);

  const kpi = useMemo(() => {
    const pts = data?.points ?? [];
    const hits = pts.reduce((s, p) => s + p.hits30, 0);
    // 平均命中率按使用次数加权：只算有使用来源的点
    const withUse = pts.filter((p) => p.usesFrom !== 'none');
    const uses = withUse.reduce((s, p) => s + p.uses30, 0);
    const wHits = withUse.reduce((s, p) => s + p.hits30, 0);
    return { count: pts.length, hits, rate: uses > 0 ? wHits / uses : null };
  }, [data]);

  const promote = async (dir: string, name: string) => {
    const key = `${dir}/${name}`;
    setBusy((s) => new Set(s).add(key));
    try {
      await api.evolvePromoteGrowth(key);
      if (!alive.current) return;
      onNotice('已写入出厂');
      load();
    } catch (e) {
      if (alive.current) onNotice(`写入出厂失败：${errText(e)}`);
    } finally {
      if (alive.current) setBusy((s) => { const n = new Set(s); n.delete(key); return n; });
    }
  };

  if (!data) {
    return (
      <div className="cz-evolve__scroll">
        {error ? (
          <div className="cz-evolve-state is-error" role="alert">
            <Icon name="alert" size={18} />
            <div className="cz-evolve-state__title">暂时读不到自成长数据</div>
            <div className="cz-evolve-state__desc">{error}</div>
            <Button variant="primary" onClick={load}>重试</Button>
          </div>
        ) : (
          <div className="cz-evolve-state" aria-busy="true"><div className="cz-evolve-state__desc">读取中…</div></div>
        )}
      </div>
    );
  }

  return (
    <div className="cz-evolve__scroll cz-evolve-growth">
      <h3 className="cz-evolve-sec__title">上报点<em>{data.points.length}</em></h3>
      <Grid minItem={140} gap="2" className="cz-evolve-kpis">
        <Kpi label="声明点位" value={kpi.count} />
        <Kpi label="30 天命中" value={kpi.hits} />
        <Kpi label="平均命中率" value={pctText(kpi.rate)} />
      </Grid>
      {byTarget.map(([target, pts]) => (
        <Card key={target} variant="plain" className="cz-evolve-growth__card">
          <div className="cz-evolve-growth__title">
            <strong>{displayTarget(target)}</strong>
            <code title={target}>{target}</code>
          </div>
          <div className="cz-evolve-points">
            {pts.map((p) => <PointStatRow key={p.point} stat={p} week />)}
          </div>
        </Card>
      ))}
      {data.points.length === 0 && (
        <div className="cz-evolve-dim">还没有声明上报点：纳入成长的 skill 会在这里列出它们的上报点。</div>
      )}

      <h3 className="cz-evolve-sec__title">经验库<em>{data.notes.length}</em></h3>
      {data.notes.length === 0 ? (
        <div className="cz-evolve-state">
          <div className="cz-evolve-state__desc">经验库还是空的：CLI 执行 note add 记下的经验会出现在这里。</div>
        </div>
      ) : (
        <Grid minItem={240} gap="3">
          {data.notes.map((n) => (
            <Card key={`${n.skill}/${n.object}`} variant="plain" className="cz-evolve-note">
              <div className="cz-evolve-note__title" title={`${n.skill} / ${n.object}`}>{n.skill} / {n.object}</div>
              <div className="cz-evolve-note__big">
                <span className="cz-evolve-kpi__n">{n.valid}</span>
                <span className="cz-evolve-kpi__sub">条有效</span>
                {n.expired > 0 && <span className="cz-evolve-dim">{n.expired} 条过期</span>}
              </div>
              <ul className="cz-evolve-note__top">
                {n.top.map((t, i) => (
                  <li key={i}>
                    <span title={t.text}>{t.text}</span>
                    <Badge className="cz-evolve-note__score" title="经验分数：成功加分、失败减分">{t.score}</Badge>
                  </li>
                ))}
              </ul>
            </Card>
          ))}
        </Grid>
      )}

      <h3 className="cz-evolve-sec__title">知识库<em>{data.knowledge.length}</em></h3>
      {data.knowledge.length === 0 ? (
        <div className="cz-evolve-state">
          <div className="cz-evolve-state__desc">还没有成长知识：纳入成长的对象，其上报点与规范配置会列在这里。</div>
        </div>
      ) : (
        <div className="cz-evolve-knowledge">
          {data.knowledge.map((k) => (
            <div className="cz-evolve-knowledge__row" key={k.dir}>
              <div className="cz-evolve-growth__title">
                <strong>{displayTarget(k.target)}</strong>
                <code title={k.target}>{k.target}</code>
              </div>
              <div className="cz-evolve-knowledge__files">
                {k.files.map((f) => (
                  <span className="cz-evolve-knowledge__file" key={f.name}>
                    <Badge variant={f.user ? 'accent' : 'neutral'} className="cz-evolve-knowledge__name" title={f.user ? '用户层有覆盖' : '使用出厂版本'}>{f.name}</Badge>
                    {f.differs && <Badge variant="warn">与出厂不同</Badge>}
                    {data.sourceMode && f.differs && (
                      <ConfirmActionButton
                        icon="undo"
                        text="写入出厂"
                        className="cz-evolve-btn is-small"
                        safe
                        label={`把 ${k.dir}/${f.name} 写入出厂版本`}
                        confirmText="把你本地的改动写入出厂版本？"
                        note="会改写仓库里的出厂文件。"
                        confirmLabel="写入"
                        requireConfirm
                        disabled={busy.has(`${k.dir}/${f.name}`)}
                        onConfirm={() => void promote(k.dir, f.name)}
                      />
                    )}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
