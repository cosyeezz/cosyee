// 设计系统浮层总览：Cosyee 外观（白天 / 黑夜 / 跟随系统 + 主题包）+ 违规大数字 + 基线变化 + 模块分段条 + 设计列表（试穿/还原）+ 新建（复制/描述/截图）+ 编辑入口。
// 全部控件使用 web/src/ui/kit/，风格与定稿玻璃浮层一致。
import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type RefObject,
} from 'react';
import type { DesignCheckResult, DesignData, DesignOverview, DesignSpec } from '@cosyee/shared';
import { api } from '../../core/api';
import type { DesignInitPreset } from '../../core/api';
import { getThemePref, onThemePack, onThemePref, setThemePref, type ThemePref } from '../../core/theme';
import { Icon } from '../icons/Icon';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
  MeterBar,
  SegmentedControl,
  StatusDot,
  TextField,
} from '../kit';
import { currentThemePackId, selectThemePack, THEME_PACK_SPEC, THEME_PACKS } from './themePacks';
import {
  canTryOnDesign,
  designVars,
  groupLintByModule,
  type ThemeMode,
} from './tokens';

type CreateMode = null | 'copy' | 'desc' | 'shot';

function projectName(root: string | undefined): string {
  if (!root) return '当前项目';
  const parts = root.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || root;
}

function DesignThumb({ spec, design, mode }: { spec: DesignSpec; design: DesignData; mode: ThemeMode }) {
  const vars = designVars(spec, design, mode) as CSSProperties;
  return (
    <span className="cz-ds-thumb" style={vars} aria-hidden="true">
      <span className="cz-ds-thumb__inner">
        <span className="cz-ds-thumb__line" />
        <span className="cz-ds-thumb__row">
          <span className="cz-ds-thumb__dot" />
          <span className="cz-ds-thumb__act" />
        </span>
      </span>
    </span>
  );
}

const MODE_ITEMS: { value: ThemePref; label: string }[] = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '白天' },
  { value: 'dark', label: '黑夜' },
];

/** Cosyee 自身的外观：白天 / 黑夜 / 跟随系统，以及从设计系统主题包里选一套。只存在本机浏览器 */
function AppearanceSection({ mode }: { mode: ThemeMode }) {
  const [pref, setPref] = useState<ThemePref>(getThemePref);
  const [packId, setPackId] = useState<string>(currentThemePackId);
  useEffect(() => onThemePref(setPref), []);
  useEffect(() => onThemePack(() => setPackId(currentThemePackId())), []);
  return (
    <section className="cz-ds-look" aria-label="Cosyee 外观">
      <div className="cz-ds-look__hd">
        <span className="cz-ds-pop__lbl cz-ds-look__lbl">外观</span>
        <SegmentedControl
          size="sm"
          aria-label="白天或黑夜"
          items={MODE_ITEMS}
          value={pref}
          onChange={setThemePref}
        />
      </div>
      <div className="cz-ds-look__packs" role="radiogroup" aria-label="主题包">
        {THEME_PACKS.map((d) => {
          const cur = d.id === packId;
          return (
            <button
              key={d.id}
              type="button"
              role="radio"
              aria-checked={cur}
              className={`cz-ds-pack${cur ? ' is-cur' : ''}`}
              title={d.desc || d.name || d.id}
              onClick={() => selectThemePack(d.id)}
            >
              <DesignThumb spec={THEME_PACK_SPEC} design={d} mode={mode} />
              <span className="cz-ds-pack__name">{d.name || d.id}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

export interface DesignPopoverProps {
  panelRef: RefObject<HTMLDivElement>;
  overview: DesignOverview | null;
  check: DesignCheckResult | null;
  loading: boolean;
  busy: string | null;
  error: string | null;
  mode: ThemeMode;
  tryingId: string | null;
  appliedBanner: { id: string; name: string; prevId: string | null } | null;
  generating: { id: string; name: string } | null;
  generatedReady: string | null;
  onClose: () => void;
  onEdit: (designId?: string) => void;
  onInit: (preset: DesignInitPreset) => void;
  onTryOn: (design: DesignData) => void;
  onStopTryOn: () => void;
  onUndoApply: () => void;
  onCopyDesign: (name: string) => Promise<void>;
  onGenerateDesign: (input: { name: string; desc: string; imagePath?: string }) => void;
  onDismissReady: () => void;
}

export function DesignPopover({
  panelRef,
  overview,
  check,
  loading,
  busy,
  error,
  mode,
  tryingId,
  appliedBanner,
  generating,
  generatedReady,
  onClose,
  onEdit,
  onInit,
  onTryOn,
  onStopTryOn,
  onUndoApply,
  onCopyDesign,
  onGenerateDesign,
  onDismissReady,
}: DesignPopoverProps) {
  const [createMode, setCreateMode] = useState<CreateMode>(null);
  const [nameDraft, setNameDraft] = useState('');
  const [descDraft, setDescDraft] = useState('');
  const [shotPath, setShotPath] = useState<string | null>(null);
  const [shotLabel, setShotLabel] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [formErr, setFormErr] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const resetForm = () => {
    setCreateMode(null);
    setNameDraft('');
    setDescDraft('');
    setShotPath(null);
    setShotLabel(null);
    setFormErr(null);
  };

  const handleUploadFile = async (file: File) => {
    setUploading(true);
    setFormErr(null);
    try {
      const item = await api.upload(file, file.name);
      setShotPath(item.path);
      setShotLabel(file.name);
    } catch (e) {
      setFormErr(e instanceof Error ? e.message : '上传截图失败');
    } finally {
      setUploading(false);
    }
  };

  const handlePaste = async (e: ClipboardEvent) => {
    if (createMode !== 'shot') return;
    const imgItem = Array.from(e.clipboardData.items).find((it) => it.type.startsWith('image/'));
    if (!imgItem) return;
    const blob = imgItem.getAsFile();
    if (!blob) return;
    e.preventDefault();
    setUploading(true);
    setFormErr(null);
    try {
      const item = await api.paste(blob);
      setShotPath(item.path);
      setShotLabel('已粘贴截图');
    } catch (err) {
      setFormErr(err instanceof Error ? err.message : '粘贴截图失败');
    } finally {
      setUploading(false);
    }
  };

  const handleSubmitForm = async () => {
    const trimmedName = nameDraft.trim();
    if (!trimmedName) {
      setFormErr('请填写设计名称');
      return;
    }
    setFormErr(null);
    if (createMode === 'copy') {
      try {
        await onCopyDesign(trimmedName);
        resetForm();
      } catch (e) {
        setFormErr(e instanceof Error ? e.message : '复制失败');
      }
      return;
    }
    const trimmedDesc = descDraft.trim();
    if (createMode === 'desc' && !trimmedDesc) {
      setFormErr('请填写一句风格描述');
      return;
    }
    if (createMode === 'shot' && !shotPath) {
      setFormErr('请先上传或粘贴参考截图');
      return;
    }
    onGenerateDesign({
      name: trimmedName,
      desc: trimmedDesc || '参考截图风格',
      imagePath: createMode === 'shot' ? (shotPath ?? undefined) : undefined,
    });
    resetForm();
  };

  const spec = overview?.spec ?? null;
  const designs = overview?.designs ?? [];
  const activeId = overview?.activeId ?? null;
  const tryingDesign = tryingId ? designs.find((d) => d.id === tryingId) : null;

  const lint = check?.lint;
  const total = lint?.total ?? 0;
  const baselineTotal = lint?.baselineTotal ?? 0;
  const diff = baselineTotal - total;
  const buckets = groupLintByModule(lint?.byFile);
  const bucketSum = buckets.reduce((a, b) => a + b.count, 0);
  const meterSegments = buckets.map((b) => ({
    key: b.key,
    pct: bucketSum > 0 ? Math.max(4, (b.count / bucketSum) * 100) : 0,
    color: b.color,
    title: `${b.label} ${b.count}`,
  }));

  return (
    <div
      ref={panelRef}
      className="cz-ds-pop"
      role="dialog"
      aria-label="设计系统"
      onPaste={handlePaste}
    >
      <div className="cz-ds-pop__hd">
        <span className="cz-ds-pop__t">设计系统</span>
        <Badge>{projectName(overview?.root)}</Badge>
        <span className="cz-ds-grow" />
        <IconButton size="sm" aria-label="关闭" onClick={onClose}>
          <Icon name="close" size={13} />
        </IconButton>
      </div>

      <AppearanceSection mode={mode} />

      {error && <div className="cz-ds-banner cz-ds-banner--err">{error}</div>}

      {tryingDesign && (
        <div className="cz-ds-banner">
          <StatusDot tone="ok" />
          <span className="cz-ds-banner__txt">正在试穿「{tryingDesign.name || tryingDesign.id}」</span>
          <Button size="sm" variant="ghost" onClick={onStopTryOn}>
            还原
          </Button>
        </div>
      )}

      {appliedBanner && (
        <div className="cz-ds-banner cz-ds-banner--ok">
          <StatusDot tone="ok" />
          <span className="cz-ds-banner__txt">已应用「{appliedBanner.name}」</span>
          {appliedBanner.prevId && (
            <Button size="sm" variant="ghost" disabled={busy === 'apply'} onClick={onUndoApply}>
              撤回
            </Button>
          )}
        </div>
      )}

      {generating && (
        <div className="cz-ds-banner">
          <StatusDot tone="warn" />
          <span className="cz-ds-banner__txt">正在生成「{generating.name}」…</span>
        </div>
      )}

      {generatedReady && (
        <div className="cz-ds-banner cz-ds-banner--ok">
          <StatusDot tone="ok" />
          <span className="cz-ds-banner__txt">新设计「{generatedReady}」已就绪</span>
          <IconButton size="sm" aria-label="忽略提示" onClick={onDismissReady}>
            <Icon name="close" size={12} />
          </IconButton>
        </div>
      )}

      {loading && !overview ? (
        <div className="cz-ds-empty">正在读取项目设计规范…</div>
      ) : overview && !overview.exists ? (
        <div className="cz-ds-empty">
          <div className="cz-ds-empty__t">尚未接入设计规范</div>
          <div className="cz-ds-empty__d">在项目根目录生成 design/ 规范与设计方案，支持试穿、编辑与巡检。默认用 Cosyee 主题包（含白天与黑夜配色）。</div>
          <div className="cz-ds-empty__acts">
            <Button variant="primary" loading={busy === 'init'} onClick={() => onInit('cosyee')}>
              用 Cosyee 主题包初始化
            </Button>
            <Button variant="ghost" disabled={busy === 'init'} onClick={() => onInit('starter')}>
              通用起步模板
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="cz-ds-pop__hero">
            <div className="cz-ds-pop__num">
              {lint ? total : '—'}
              <span>处违规</span>
            </div>
            <div className="cz-ds-pop__base">
              {lint ? (
                <>
                  {diff > 0 ? (
                    <span className="cz-ds-pop__trend cz-ds-pop__trend--down">↓{diff}</span>
                  ) : diff < 0 ? (
                    <span className="cz-ds-pop__trend cz-ds-pop__trend--up">↑{-diff}</span>
                  ) : null}
                  <span>
                    基线 {baselineTotal}
                    {lint.baseline?.ok ? ' · 无新增' : lint.baseline ? ` · 新增 ${lint.baseline.increased.length} 处` : ''}
                  </span>
                </>
              ) : (
                <span>巡检中…</span>
              )}
            </div>
            {meterSegments.length > 0 && (
              <>
                <MeterBar
                  className="cz-ds-pop__bar"
                  ariaLabel="违规模块分布"
                  segments={meterSegments}
                />
                <div className="cz-ds-pop__legend">
                  {buckets.map((b) => (
                    <span key={b.key} className="cz-ds-pop__legit">
                      <StatusDot color={b.color} />
                      {b.label} {b.count}
                    </span>
                  ))}
                </div>
              </>
            )}
          </div>

          <div className="cz-ds-pop__lbl">项目设计</div>
          <div className="cz-ds-pop__list">
            {designs.map((d) => {
              const isCur = d.id === activeId;
              const isTry = tryingId === d.id;
              const tryable = canTryOnDesign(d);
              return (
                <div
                  key={d.id}
                  className={`cz-ds-drow${isCur ? ' is-cur' : ''}${isTry ? ' is-try' : ''}`}
                  onDoubleClick={() => onEdit(d.id)}
                >
                  {spec && <DesignThumb spec={spec} design={d} mode={mode} />}
                  <div className="cz-ds-drow__txt">
                    <div className="cz-ds-drow__name">
                      <span className="cz-ds-drow__title">{d.name || d.id}</span>
                      {isCur && <Badge>当前</Badge>}
                    </div>
                    <div className="cz-ds-drow__note">{d.desc || d.id}</div>
                  </div>
                  {isCur ? null : isTry ? (
                    <Button size="sm" variant="neutral" onClick={onStopTryOn}>
                      还原
                    </Button>
                  ) : tryable ? (
                    <Button size="sm" variant="ghost" onClick={() => onTryOn(d)}>
                      试穿
                    </Button>
                  ) : (
                    <Badge>仅预览</Badge>
                  )}
                </div>
              );
            })}
          </div>

          {createMode && (
            <div className="cz-ds-create">
              <div className="cz-ds-create__hd">
                <span>
                  {createMode === 'copy'
                    ? '从当前复制新设计'
                    : createMode === 'desc'
                      ? '按描述生成设计'
                      : '参考截图生成设计'}
                </span>
                <IconButton size="sm" aria-label="取消新建" onClick={resetForm}>
                  <Icon name="close" size={12} />
                </IconButton>
              </div>
              <TextField
                size="sm"
                placeholder="设计名称（例如：海盐蓝）"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && createMode === 'copy') void handleSubmitForm();
                }}
                autoFocus
              />
              {createMode !== 'copy' && (
                <TextField
                  size="sm"
                  placeholder={createMode === 'desc' ? '用一句话描述色彩、圆角与氛围…' : '补充说明（可选）'}
                  value={descDraft}
                  onChange={(e) => setDescDraft(e.target.value)}
                />
              )}
              {createMode === 'shot' && (
                <div className="cz-ds-shot-row">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    className="cz-ds-sr-only"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleUploadFile(f);
                      e.target.value = '';
                    }}
                  />
                  <Button
                    size="sm"
                    variant="neutral"
                    loading={uploading}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Icon name="upload" size={12} />
                    {shotLabel ? '更换截图' : '选择截图 / Ctrl+V 粘贴'}
                  </Button>
                  {shotLabel && <span className="cz-ds-muted cz-ds-shot-name">{shotLabel}</span>}
                </div>
              )}
              {formErr && <div className="cz-ds-msg cz-ds-msg--err">{formErr}</div>}
              <div className="cz-ds-create__ft">
                <Button size="sm" variant="ghost" onClick={resetForm}>
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={busy === 'copy'}
                  disabled={uploading}
                  onClick={() => void handleSubmitForm()}
                >
                  {createMode === 'copy' ? '创建副本' : '新会话生成'}
                </Button>
              </div>
            </div>
          )}

          <div className="cz-ds-pop__ft">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="sm">
                  <Icon name="plus" size={13} />
                  新建
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="start">
                <DropdownMenuItem onSelect={() => { resetForm(); setCreateMode('copy'); }}>
                  <Icon name="pencil" size={13} />
                  <span className="ui-menu__label">从当前复制后手动调整</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => { resetForm(); setCreateMode('desc'); }}>
                  <Icon name="wand" size={13} />
                  <span className="ui-menu__label">用一句话描述生成</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => { resetForm(); setCreateMode('shot'); }}>
                  <Icon name="image" size={13} />
                  <span className="ui-menu__label">参考截图生成</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <span className="cz-ds-grow" />
            <Button variant="primary" size="sm" onClick={() => onEdit()}>
              编辑
              <Icon name="open-external" size={12} />
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
