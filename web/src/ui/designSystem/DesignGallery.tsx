// 设计系统陈列页：完全由 spec 数据驱动，陈列区渲染真实 kit 组件，
// 外层容器注入 designVars(spec, design, mode)，与编辑器外壳隔离。
import { useState, type CSSProperties, type ReactNode } from 'react';
import type { DesignData, DesignSpec } from '@cosyee/shared';
import { Icon, type IconName } from '../icons/Icon';
import {
  Badge,
  Button,
  Card,
  Chip,
  CountBadge,
  IconButton,
  MeterBar,
  SegmentedControl,
  SettingRow,
  SortableList,
  StatusDot,
  Switch,
  TextField,
} from '../kit';
import {
  designVars,
  parseSpec,
  shortRoleLabel,
  type ParsedSpec,
  type ThemeMode,
} from './tokens';

export interface GallerySectionDef {
  id: string;
  group: '规范' | '组件';
  label: string;
  icon: IconName;
  meta: string;
}

export type CellPick = (target: string, el: HTMLElement) => void;

const SCALE_ICONS: Record<string, IconName> = {
  fs: 'pencil',
  radius: 'maximize',
  space: 'swap-h',
  ctl: 'chart',
};

const SCALE_LABELS: Record<string, string> = {
  fs: '字号',
  radius: '圆角',
  space: '间距',
  ctl: '控件高度',
};

export function buildGallerySections(spec: ParsedSpec): GallerySectionDef[] {
  const out: GallerySectionDef[] = [];
  const colorCount = Object.keys(spec.roles.color).length;
  if (colorCount > 0) {
    out.push({ id: 'color', group: '规范', label: '颜色', icon: 'image', meta: String(colorCount) });
  }
  for (const [k, s] of Object.entries(spec.scales)) {
    out.push({
      id: `scale-${k}`,
      group: '规范',
      label: SCALE_LABELS[k] ?? s.desc ?? k,
      icon: SCALE_ICONS[k] ?? 'maximize',
      meta: `${s.steps.length} 档`,
    });
  }
  const c = spec.components;
  if (c.button || c['icon-button']) {
    out.push({ id: 'comp-button', group: '组件', label: '按钮', icon: 'tag', meta: '4×5' });
  }
  if (c.chip || c.badge) {
    out.push({ id: 'comp-chip', group: '组件', label: '芯片与徽标', icon: 'bookmark', meta: '5 种' });
  }
  if (c['text-field'] || c.switch || c['segmented-control']) {
    out.push({ id: 'comp-input', group: '组件', label: '输入与开关', icon: 'key', meta: '5 种' });
  }
  if (c.card) {
    out.push({ id: 'comp-card', group: '组件', label: '卡片与设置行', icon: 'file', meta: '3 种' });
  }
  if (c['dropdown-menu'] || c.popover) {
    out.push({ id: 'comp-menu', group: '组件', label: '菜单与浮层', icon: 'more', meta: '2 种' });
  }
  return out;
}

function Cell({
  id,
  cap,
  pick,
  sel,
  children,
  wide,
}: {
  id: string;
  cap: string;
  pick: CellPick;
  sel: string | null;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <div
      className={`cz-ds-cell${sel === id ? ' is-sel' : ''}${wide ? ' is-wide' : ''}`}
      role="button"
      tabIndex={0}
      onClick={(e) => {
        e.stopPropagation();
        pick(id, e.currentTarget);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          pick(id, e.currentTarget);
        }
      }}
      onMouseMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        e.currentTarget.style.setProperty('--mx', `${e.clientX - r.left}px`);
        e.currentTarget.style.setProperty('--my', `${e.clientY - r.top}px`);
      }}
    >
      <div className="cz-ds-cell__stage">{children}</div>
      {cap ? <div className="cz-ds-cell__cap">{cap}</div> : null}
    </div>
  );
}

const BUTTON_STATES = [
  { key: 'default', label: '默认', cls: '', disabled: false, loading: false },
  { key: 'hover', label: '悬停', cls: 'is-hover', disabled: false, loading: false },
  { key: 'press', label: '按下', cls: 'is-press', disabled: false, loading: false },
  { key: 'disabled', label: '禁用', cls: 'is-disabled', disabled: true, loading: false },
  { key: 'loading', label: '加载', cls: '', disabled: false, loading: true },
] as const;

const BUTTON_VARIANTS = [
  { key: 'neutral' as const, label: '中性', text: '取消' },
  { key: 'ghost' as const, label: '幽灵', text: '取消' },
  { key: 'primary' as const, label: '主要', text: '应用' },
  { key: 'danger' as const, label: '危险', text: '删除' },
];

export interface DesignGalleryProps {
  spec: DesignSpec;
  design: DesignData;
  mode: ThemeMode;
  pick: CellPick;
  sel: string | null;
  scope: string;
}

export function DesignGallery({ spec: rawSpec, design, mode, pick, sel, scope }: DesignGalleryProps) {
  const spec = parseSpec(rawSpec);
  const pal = design.palette?.[mode] ?? {};
  const k = (s: string) => `${scope}:${s}`;
  const vars = designVars(rawSpec, design, mode) as CSSProperties;
  const themeCls = mode === 'light' ? 'g-theme-light' : 'g-theme-dark';
  const colorEntries = Object.entries(spec.roles.color);
  const c = spec.components;

  return (
    <div className={`cz-ds-gallery ${themeCls}`} style={vars}>
      {colorEntries.length > 0 && (
        <section className="cz-ds-sec" id={`${scope}-color`}>
          <header className="cz-ds-sec__hd">
            <h3>颜色</h3>
            <span>{colorEntries.length} 个角色 · 业务只能引用角色名</span>
          </header>
          <div className="cz-ds-swatches">
            {colorEntries.map(([role, desc]) => {
              const hex = pal[role] ?? '';
              return (
                <Cell key={role} id={k(`color.${role}`)} cap={shortRoleLabel(role, desc)} pick={pick} sel={sel}>
                  <span className="cz-ds-sw" style={{ '--ds-sw': `var(--${role})` } as CSSProperties} />
                  <span className="cz-ds-sw__hex">{hex || '—'}</span>
                </Cell>
              );
            })}
          </div>
        </section>
      )}

      {Object.entries(spec.scales).map(([scaleKey, scaleDef]) => {
        const label = SCALE_LABELS[scaleKey] ?? scaleDef.desc ?? scaleKey;
        if (scaleKey === 'fs') {
          return (
            <section key={scaleKey} className="cz-ds-sec" id={`${scope}-scale-${scaleKey}`}>
              <header className="cz-ds-sec__hd">
                <h3>{label}</h3>
                <span>{scaleDef.steps.length} 档 · 不在阶梯里的字号会被程序检查拦下</span>
              </header>
              <div className="cz-ds-grid cz-ds-grid--1">
                {scaleDef.steps.map((step) => {
                  const val = design.scales?.[scaleKey]?.[step] ?? '';
                  return (
                    <Cell
                      key={step}
                      id={k(`scale.${scaleKey}.${step}`)}
                      cap={`${scaleDef.var}-${step} · ${val || '—'}`}
                      pick={pick}
                      sel={sel}
                      wide
                    >
                      <span
                        className="cz-ds-type"
                        style={{ '--ds-fs': `var(--${scaleDef.var}-${step})` } as CSSProperties}
                      >
                        设计系统让每一处界面都说同一种语言
                      </span>
                    </Cell>
                  );
                })}
              </div>
            </section>
          );
        }

        return (
          <section key={scaleKey} className="cz-ds-sec" id={`${scope}-scale-${scaleKey}`}>
            <header className="cz-ds-sec__hd">
              <h3>{label}</h3>
              <span>{scaleDef.steps.length} 档 · 点击任一档位直接调整</span>
            </header>
            <div className="cz-ds-grid">
              {scaleDef.steps.map((step) => {
                const val = design.scales?.[scaleKey]?.[step] ?? '';
                return (
                  <Cell
                    key={step}
                    id={k(`scale.${scaleKey}.${step}`)}
                    cap={`${scaleDef.var}-${step} · ${val || '—'}`}
                    pick={pick}
                    sel={sel}
                  >
                    {scaleKey === 'radius' ? (
                      <span
                        className="cz-ds-shape"
                        style={{ '--ds-r': `var(--${scaleDef.var}-${step})` } as CSSProperties}
                      />
                    ) : scaleKey === 'ctl' ? (
                      <span
                        className="cz-ds-hbar"
                        style={{ '--ds-h': `var(--${scaleDef.var}-${step})` } as CSSProperties}
                      />
                    ) : (
                      <span
                        className="cz-ds-sbar"
                        style={{ '--ds-sp': `var(--${scaleDef.var}-${step})` } as CSSProperties}
                      />
                    )}
                  </Cell>
                );
              })}
            </div>
          </section>
        );
      })}

      {(c.button || c['icon-button']) && (
        <section className="cz-ds-sec" id={`${scope}-comp-button`}>
          <header className="cz-ds-sec__hd">
            <h3>按钮</h3>
            <span>4 变体 × 5 状态 · 点任一个改按钮槽位</span>
          </header>
          {c.button && (
            <div className="cz-ds-matrix">
              <span />
              {BUTTON_STATES.map((s) => (
                <span key={s.key} className="cz-ds-matrix__col">
                  {s.label}
                </span>
              ))}
              {BUTTON_VARIANTS.map((v) => (
                <div key={v.key} className="cz-ds-matrix__row">
                  <span className="cz-ds-matrix__lbl">{v.label}</span>
                  {BUTTON_STATES.map((s) => (
                    <Cell key={s.key} id={k('comp.button')} cap="" pick={pick} sel={sel}>
                      <Button
                        variant={v.key}
                        className={s.cls || undefined}
                        disabled={s.disabled}
                        loading={s.loading}
                        tabIndex={-1}
                      >
                        {v.text}
                      </Button>
                    </Cell>
                  ))}
                </div>
              ))}
            </div>
          )}
          {c['icon-button'] && (
            <div className="cz-ds-subrow">
              <Cell id={k('comp.icon-button')} cap="图标按钮 · ghost / neutral" pick={pick} sel={sel} wide>
                <IconButton aria-label="刷新示例" variant="ghost" tabIndex={-1}>
                  <Icon name="refresh" size={14} />
                </IconButton>
                <IconButton aria-label="设置示例" variant="neutral" tabIndex={-1}>
                  <Icon name="settings" size={14} />
                </IconButton>
                <IconButton aria-label="小号图标示例" variant="neutral" size="sm" tabIndex={-1}>
                  <Icon name="plus" size={13} />
                </IconButton>
              </Cell>
            </div>
          )}
        </section>
      )}

      {(c.chip || c.badge) && (
        <section className="cz-ds-sec" id={`${scope}-comp-chip`}>
          <header className="cz-ds-sec__hd">
            <h3>芯片与徽标</h3>
            <span>状态用语气表达，不新增颜色</span>
          </header>
          <div className="cz-ds-grid">
            {c.chip && (
              <>
                <Cell id={k('comp.chip')} cap="芯片 · 默认" pick={pick} sel={sel}>
                  <Chip size="sm" tabIndex={-1}>
                    <StatusDot tone="ok" />
                    9 开
                  </Chip>
                </Cell>
                <Cell id={k('comp.chip')} cap="芯片 · 选中" pick={pick} sel={sel}>
                  <Chip size="sm" selected tabIndex={-1}>
                    已启用
                  </Chip>
                </Cell>
                <Cell id={k('comp.chip')} cap="芯片 · 强调" pick={pick} sel={sel}>
                  <Chip size="sm" variant="accent" tabIndex={-1}>
                    小何 3.0
                  </Chip>
                </Cell>
              </>
            )}
            {c.badge && (
              <>
                <Cell id={k('comp.badge')} cap="徽标 · 成功 / 提醒" pick={pick} sel={sel}>
                  <Badge variant="ok">已连接</Badge>
                  <Badge variant="warn">3 项</Badge>
                </Cell>
                <Cell id={k('comp.badge')} cap="徽标 · 危险 / 计数" pick={pick} sel={sel}>
                  <Badge variant="danger">失败</Badge>
                  <CountBadge>12</CountBadge>
                </Cell>
              </>
            )}
          </div>
        </section>
      )}

      {(c['text-field'] || c.switch || c['segmented-control']) && (
        <section className="cz-ds-sec" id={`${scope}-comp-input`}>
          <header className="cz-ds-sec__hd">
            <h3>输入与开关</h3>
            <span>聚焦环与边框统一引用规范变量</span>
          </header>
          <div className="cz-ds-grid">
            {c['text-field'] && (
              <>
                <Cell id={k('comp.text-field')} cap="文本框" pick={pick} sel={sel} wide>
                  <TextField
                    prefix={<Icon name="search" size={13} />}
                    placeholder="搜索组件、变量…"
                    readOnly
                    tabIndex={-1}
                  />
                </Cell>
                <Cell id={k('comp.text-field')} cap="聚焦" pick={pick} sel={sel} wide>
                  <TextField className="is-focus" value="r-md" readOnly tabIndex={-1} />
                </Cell>
              </>
            )}
            {c.switch && (
              <Cell id={k('comp.switch')} cap="开关" pick={pick} sel={sel}>
                <Switch checked tabIndex={-1} aria-label="开启示例" />
                <Switch checked={false} tabIndex={-1} aria-label="关闭示例" />
              </Cell>
            )}
            {c['segmented-control'] && (
              <Cell id={k('comp.segmented-control')} cap="分段控件" pick={pick} sel={sel} wide>
                <SegmentedControl
                  size="sm"
                  value="dark"
                  onChange={() => {}}
                  items={[
                    { value: 'dark', label: '深色' },
                    { value: 'light', label: '浅色' },
                    { value: 'sys', label: '系统' },
                  ]}
                />
              </Cell>
            )}
          </div>
        </section>
      )}

      {c.card && (
        <section className="cz-ds-sec" id={`${scope}-comp-card`}>
          <header className="cz-ds-sec__hd">
            <h3>卡片与设置行</h3>
            <span>版式：标题 + 说明 + 右侧控件</span>
          </header>
          <div className="cz-ds-grid cz-ds-grid--1">
            <Cell id={k('comp.card')} cap="设置卡片" pick={pick} sel={sel} wide>
              <Card variant="raised" className="cz-ds-sample-rows">
                <SettingRow label="自动朗读回复">
                  <Switch checked size="sm" tabIndex={-1} aria-label="自动朗读示例" />
                </SettingRow>
                <SettingRow label="朗读音色">
                  <Chip size="sm" tabIndex={-1}>
                    小何 3.0
                  </Chip>
                </SettingRow>
                <SettingRow label="本月用量">
                  <div className="cz-ds-sample-meter">
                    <MeterBar
                      ariaLabel="用量示例"
                      segments={[{ key: 'used', pct: 38, color: 'var(--accent)' }]}
                    />
                  </div>
                </SettingRow>
              </Card>
            </Cell>
          </div>
        </section>
      )}

      {c['sortable-list'] && (
        <section className="cz-ds-sec" id={`${scope}-comp-sortable`}>
          <header className="cz-ds-sec__hd">
            <h3>可排序卡片</h3>
            <span>拖把手改顺序，点条目展开编辑</span>
          </header>
          <div className="cz-ds-grid cz-ds-grid--1">
            <Cell id={k('comp.sortable-list')} cap="优先级列表" pick={pick} sel={sel} wide>
              <SortableDemo />
            </Cell>
          </div>
        </section>
      )}

      {(c['dropdown-menu'] || c.popover) && (
        <section className="cz-ds-sec" id={`${scope}-comp-menu`}>
          <header className="cz-ds-sec__hd">
            <h3>菜单与浮层</h3>
            <span>浮层统一材质与阴影</span>
          </header>
          <div className="cz-ds-grid">
            {c['dropdown-menu'] && (
              <Cell id={k('comp.dropdown-menu')} cap="弹出菜单" pick={pick} sel={sel} wide>
                <div className="ui-menu cz-ds-static-overlay">
                  <div className="ui-menu__item">
                    <Icon name="copy" size={13} />
                    <span className="ui-menu__label">复制</span>
                  </div>
                  <div className="ui-menu__item is-hover">
                    <Icon name="pencil" size={13} />
                    <span className="ui-menu__label">重命名</span>
                  </div>
                  <div className="ui-menu__sep" />
                  <div className="ui-menu__item cz-ds-danger-text">
                    <Icon name="trash" size={13} />
                    <span className="ui-menu__label">删除</span>
                  </div>
                </div>
              </Cell>
            )}
            {c.popover && (
              <Cell id={k('comp.popover')} cap="锚定浮层" pick={pick} sel={sel} wide>
                <div className="ui-popover cz-ds-static-overlay">
                  <div className="ui-popover__title">浮层标题</div>
                  <div className="ui-popover__body">用于轻量确认、筛选与设置表单。</div>
                </div>
              </Cell>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

/** 可排序卡片的陈列示例：三项，第一项展开 */
function SortableDemo() {
  const [order, setOrder] = useState(['a', 'b', 'c']);
  const names: Record<string, string> = { a: 'CodeBuddy · deepseek-v4.1 · 高', b: 'Kiro · claude-sonnet-5-5', c: 'Codex · gpt-5.5 · 中' };
  return (
    <SortableList
      label="示例路线"
      items={order.map((id) => ({
        id,
        summary: <span>{names[id]}</span>,
        content: <span>展开后放编辑控件</span>,
        removable: order.length > 1,
      }))}
      defaultOpenIds={['a']}
      onReorder={setOrder}
      onRemove={(id) => setOrder((o) => o.filter((x) => x !== id))}
    />
  );
}
