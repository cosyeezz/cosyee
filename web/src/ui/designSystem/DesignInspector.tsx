// 编辑页悬浮检查器：点颜色改 hex、点阶梯改值、点组件改 recipes 槽位档位。
// 全部交互控件使用 web/src/ui/kit/，改动实时回调并显示防抖保存/校验状态。
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { DesignData, DesignSpec, DesignValidationItem } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
  SegmentedControl,
  TextField,
} from '../kit';
import {
  checkDesignContrast,
  isHex,
  parseSpec,
  shortRoleLabel,
  type ThemeMode,
} from './tokens';

const SLOT_LABELS: Record<string, string> = {
  height: '高度',
  size: '尺寸',
  radius: '圆角',
  fs: '字号',
  padx: '水平边距',
  pad: '内边距',
  gap: '间距',
  rowHeight: '行高',
  itemHeight: '项高度',
  headerHeight: '标题高度',
};

const COMP_LABELS: Record<string, string> = {
  button: '按钮',
  'icon-button': '图标按钮',
  chip: '芯片',
  badge: '徽标',
  'text-field': '文本框',
  switch: '开关',
  'segmented-control': '分段控件',
  card: '卡片',
  'dropdown-menu': '下拉菜单',
  popover: '浮层',
};

function parsePx(val: string | undefined): number | null {
  if (!val) return null;
  const m = val.trim().match(/^(-?\d*\.?\d+)px$/i);
  return m ? Number(m[1]) : null;
}

export interface DesignInspectorProps {
  target: string;
  spec: DesignSpec;
  design: DesignData;
  mode: ThemeMode;
  anchor: DOMRect;
  saveState: 'idle' | 'saving' | 'saved' | 'error';
  saveError: string | null;
  validation: DesignValidationItem | null;
  onUpdate: (updater: (d: DesignData) => DesignData) => void;
  onClose: () => void;
}

export function DesignInspector({
  target,
  spec: rawSpec,
  design,
  mode,
  anchor,
  saveState,
  saveError,
  validation,
  onUpdate,
  onClose,
}: DesignInspectorProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; origin: string }>({
    left: anchor.right + 10,
    top: anchor.top,
    origin: 'left top',
  });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = anchor.right + 10;
    let origin = 'left';
    if (left + w > vw - 12) {
      left = anchor.left - w - 10;
      origin = 'right';
    }
    if (left < 12) {
      left = Math.min(vw - w - 12, Math.max(12, anchor.left));
      origin = 'center';
    }
    let top = anchor.top;
    if (top + h > vh - 56) top = Math.max(12, vh - 56 - h);
    setPos({ left, top, origin: `${origin} top` });
  }, [anchor, target]);

  const spec = parseSpec(rawSpec);
  const raw = target.includes(':') ? target.slice(target.indexOf(':') + 1) : target;
  const parts = raw.split('.');
  const kind = parts[0];

  const [hexDraft, setHexDraft] = useState<string | null>(null);
  const [scaleDraft, setScaleDraft] = useState<string | null>(null);

  let title = '';
  let sub = '';
  let body: ReactNode = null;

  if (kind === 'color') {
    const role = parts.slice(1).join('.');
    const desc = spec.roles.color[role];
    const currentVal = design.palette?.[mode]?.[role] ?? '';
    const displayVal = hexDraft ?? currentVal;
    const invalid = displayVal.trim().length > 0 && !isHex(displayVal);
    title = shortRoleLabel(role, desc);
    sub = `--${role} · ${mode === 'dark' ? '深色' : '浅色'}`;

    const related = checkDesignContrast(rawSpec, design, mode).filter(
      (r) => r.fg === role || r.bg === role,
    );

    body = (
      <>
        <div className="cz-ds-insp__row">
          <span
            className="cz-ds-insp__sw"
            style={{ '--ds-sw': isHex(displayVal) ? displayVal : currentVal } as CSSProperties}
          />
          <TextField
            size="sm"
            value={displayVal}
            invalid={invalid}
            spellCheck={false}
            aria-label={`${role} 颜色值`}
            className="cz-ds-mono"
            onChange={(e) => {
              const v = e.target.value;
              setHexDraft(v);
              const trimmed = v.trim();
              if (isHex(trimmed)) {
                onUpdate((d) => ({
                  ...d,
                  palette: {
                    ...d.palette,
                    [mode]: {
                      ...(d.palette?.[mode] ?? {}),
                      [role]: trimmed.toLowerCase(),
                    },
                  },
                }));
              }
            }}
            onBlur={() => setHexDraft(null)}
          />
        </div>
        {desc && <div className="cz-ds-insp__hint">{desc}</div>}
        {related.map((r) => {
          const badgeVariant = r.ok ? 'ok' : r.level === 'warn' ? 'neutral' : 'danger';
          return (
            <div key={`${r.fg}-${r.bg}`} className="cz-ds-insp__row cz-ds-insp__chk">
              <span className="cz-ds-insp__pair">
                {shortRoleLabel(r.fg, spec.roles.color[r.fg])} / {shortRoleLabel(r.bg, spec.roles.color[r.bg])}
              </span>
              <span className="cz-ds-grow" />
              <strong className="cz-ds-num">{r.ratio.toFixed(1)}</strong>
              <Badge variant={badgeVariant}>
                {r.ok ? '通过' : r.level === 'warn' ? `建议 ≥ ${r.min}` : `需 ≥ ${r.min}`}
              </Badge>
            </div>
          );
        })}
      </>
    );
  } else if (kind === 'scale') {
    const scaleKey = parts[1];
    const step = parts.slice(2).join('.');
    const scaleDef = spec.scales[scaleKey];
    const currentVal = design.scales?.[scaleKey]?.[step] ?? '';
    const displayVal = scaleDraft ?? currentVal;
    const px = parsePx(currentVal);
    const delta = scaleKey === 'fs' ? 0.5 : 1;

    title = `${scaleDef?.var ?? scaleKey}-${step}`;
    sub = `${scaleDef?.desc ?? scaleKey} 阶梯`;

    const commitScale = (nextVal: string) => {
      onUpdate((d) => ({
        ...d,
        scales: {
          ...d.scales,
          [scaleKey]: {
            ...(d.scales?.[scaleKey] ?? {}),
            [step]: nextVal,
          },
        },
      }));
    };

    body = (
      <div className="cz-ds-insp__row">
        <span className="cz-ds-insp__lbl">数值</span>
        <span className="cz-ds-grow" />
        {px !== null && (
          <IconButton
            size="sm"
            variant="neutral"
            aria-label="减小"
            onClick={() => {
              const next = `${Math.max(0, Number((px - delta).toFixed(1)))}px`;
              setScaleDraft(null);
              commitScale(next);
            }}
          >
            <Icon name="minus" size={12} />
          </IconButton>
        )}
        <TextField
          size="sm"
          value={displayVal}
          aria-label={`${title} 数值`}
          className="cz-ds-mono cz-ds-insp__val"
          onChange={(e) => {
            const v = e.target.value;
            setScaleDraft(v);
            const trimmed = v.trim();
            if (trimmed) commitScale(trimmed);
          }}
          onBlur={() => setScaleDraft(null)}
        />
        {px !== null && (
          <IconButton
            size="sm"
            variant="neutral"
            aria-label="增大"
            onClick={() => {
              const next = `${Number((px + delta).toFixed(1))}px`;
              setScaleDraft(null);
              commitScale(next);
            }}
          >
            <Icon name="plus" size={12} />
          </IconButton>
        )}
      </div>
    );
  } else if (kind === 'comp') {
    const compId = parts.slice(1).join('.');
    const compDef = spec.components[compId];
    title = COMP_LABELS[compId] ?? compId;
    sub = compDef?.class ? `.${compDef.class}` : '组件配方';

    if (!compDef?.slots || Object.keys(compDef.slots).length === 0) {
      body = <div className="cz-ds-insp__hint">{compDef?.desc ?? '该组件没有可配置槽位，颜色随全局角色联动。'}</div>;
    } else {
      const sizes: (string | null)[] = compDef.sizes?.length ? compDef.sizes : [null];
      const setSlot = (size: string | null, slot: string, step: string) => {
        onUpdate((d) => {
          const prevRecipes = d.recipes ?? {};
          const prevComp = (prevRecipes[compId] ?? {}) as Record<string, unknown>;
          const nextComp = size
            ? {
                ...prevComp,
                [size]: {
                  ...((prevComp[size] as Record<string, string> | undefined) ?? {}),
                  [slot]: step,
                },
              }
            : { ...prevComp, [slot]: step };
          return {
            ...d,
            recipes: { ...prevRecipes, [compId]: nextComp },
          };
        });
      };

      body = (
        <div className="cz-ds-insp__slots">
          {sizes.map((size) => {
            const compRec = design.recipes?.[compId] as Record<string, unknown> | undefined;
            const slotMap = (size ? compRec?.[size] : compRec) as Record<string, string> | undefined;
            return (
              <div key={size ?? 'default'} className="cz-ds-insp__grp">
                {size && <div className="cz-ds-insp__grplbl">尺寸 {size}</div>}
                {Object.entries(compDef.slots!).map(([slot, scaleKey]) => {
                  const scaleDef = spec.scales[scaleKey];
                  if (!scaleDef) return null;
                  const curStep = slotMap?.[slot] ?? scaleDef.steps[0] ?? '';
                  const steps = scaleDef.steps;
                  const useSeg = steps.length <= 5;
                  return (
                    <div key={slot} className="cz-ds-insp__row">
                      <span className="cz-ds-insp__lbl">{SLOT_LABELS[slot] ?? slot}</span>
                      <span className="cz-ds-grow" />
                      {useSeg ? (
                        <SegmentedControl
                          size="sm"
                          value={curStep}
                          onChange={(v) => setSlot(size, slot, v)}
                          items={steps.map((st) => ({ value: st, label: st }))}
                        />
                      ) : (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button size="sm" variant="neutral">
                              <span>{curStep}</span>
                              <Icon name="chevron-down" size={11} />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            {steps.map((st) => (
                              <DropdownMenuItem key={st} onSelect={() => setSlot(size, slot, st)}>
                                <span className="ui-menu__label">{st}</span>
                                <span className="cz-ds-muted cz-ds-mono">
                                  {design.scales?.[scaleKey]?.[st] ?? ''}
                                </span>
                              </DropdownMenuItem>
                            ))}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      );
    }
  }

  const posStyle = {
    '--ds-insp-left': `${pos.left}px`,
    '--ds-insp-top': `${pos.top}px`,
    '--ds-insp-origin': pos.origin,
  } as CSSProperties;

  const hasValErrors = (validation?.errors?.length ?? 0) > 0;
  const hasValWarnings = (validation?.warnings?.length ?? 0) > 0;

  return (
    <div
      ref={ref}
      className="cz-ds-insp"
      style={posStyle}
      onClick={(e) => e.stopPropagation()}
      role="dialog"
      aria-label={`检查器：${title}`}
    >
      <div className="cz-ds-insp__hd">
        <div className="cz-ds-insp__titles">
          <div className="cz-ds-insp__t">{title}</div>
          <div className="cz-ds-insp__s">{sub}</div>
        </div>
        <IconButton size="sm" aria-label="关闭检查器" onClick={onClose}>
          <Icon name="close" size={13} />
        </IconButton>
      </div>
      <div className="cz-ds-insp__bd">{body}</div>
      {(hasValErrors || hasValWarnings || saveError) && (
        <div className="cz-ds-insp__msgs">
          {saveError && <div className="cz-ds-msg cz-ds-msg--err">{saveError}</div>}
          {validation?.errors?.slice(0, 2).map((e) => (
            <div key={e} className="cz-ds-msg cz-ds-msg--err">
              {e}
            </div>
          ))}
          {validation?.warnings?.slice(0, 2).map((w) => (
            <div key={w} className="cz-ds-msg cz-ds-msg--warn">
              {w}
            </div>
          ))}
        </div>
      )}
      <div className="cz-ds-insp__ft">
        <span>改动只作用于「{design.name || design.id}」</span>
        <span className="cz-ds-grow" />
        <span className="cz-ds-muted">
          {saveState === 'saving'
            ? '保存中…'
            : saveState === 'saved'
              ? '已保存'
              : saveState === 'error'
                ? '保存失败'
                : ''}
        </span>
      </div>
    </div>
  );
}
