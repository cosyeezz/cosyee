// 工具箱「设计系统」主入口：管理浮层（pop）与全屏编辑页（editor）视图切换、
// 真实 API 读写（overview/put/apply/check/init）、运行时试穿/撤回、以及新会话生成轮询。
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  DesignCheckResult,
  DesignData,
  DesignOverview,
  DesignValidationItem,
} from '@cosyee/shared';
import { api, type DesignInitPreset } from '../../core/api';
import { Button, StatusDot } from '../kit';
import { DesignEditor } from './DesignEditor';
import { DesignPopover } from './DesignPopover';
import {
  applyTryOn,
  clearTryOn,
  slugifyDesignId,
  type ThemeMode,
} from './tokens';
import './DesignSystemPanel.css';

export interface DesignSystemPanelProps {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  cwd?: string;
  /** 由 MainApp 注入 startInNewSession(text, dir)，组件本身不依赖 MainApp */
  onGenerate?: (prompt: string, dir?: string) => void;
  /** 以下为 dev 预览页与测试用的可选初始参数 */
  initialView?: 'pop' | 'editor';
  initialCmp?: boolean;
  initialTab?: 'gallery' | 'board';
  initialTryId?: string | null;
  disableOutsideClose?: boolean;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function currentAppTheme(): ThemeMode {
  if (typeof document === 'undefined') return 'dark';
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

export default function DesignSystemPanel({
  open,
  onClose,
  sessionId,
  cwd,
  onGenerate,
  initialView = 'pop',
  initialCmp = false,
  initialTab = 'gallery',
  initialTryId = null,
  disableOutsideClose = false,
}: DesignSystemPanelProps) {
  const [view, setView] = useState<'pop' | 'editor'>(initialView);
  const [editDesignId, setEditDesignId] = useState<string | undefined>(undefined);
  const [overview, setOverview] = useState<DesignOverview | null>(null);
  const [check, setCheck] = useState<DesignCheckResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [tryingId, setTryingId] = useState<string | null>(null);
  const [appliedBanner, setAppliedBanner] = useState<{
    id: string;
    name: string;
    prevId: string | null;
  } | null>(null);
  const [generating, setGenerating] = useState<{ id: string; name: string } | null>(null);
  const [generatedReady, setGeneratedReady] = useState<string | null>(null);
  const [appTheme, setAppTheme] = useState<ThemeMode>(currentAppTheme);

  const panelRef = useRef<HTMLDivElement>(null);
  const appliedInitialTryRef = useRef(false);

  // 跟随应用深浅主题变化（用于浮层缩略图配色）
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const obs = new MutationObserver(() => setAppTheme(currentAppTheme()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const ov = await api.designOverview(sessionId, cwd);
      setOverview(ov);
      if (ov.exists) {
        setChecking(true);
        api
          .designCheck(sessionId, cwd)
          .then((chk) => setCheck(chk))
          .catch(() => {})
          .finally(() => setChecking(false));
      } else {
        setCheck(null);
      }
      return ov;
    } catch (e) {
      setError(errText(e));
      return null;
    } finally {
      setLoading(false);
    }
  }, [sessionId, cwd]);

  // 打开时拉取总览与巡检
  useEffect(() => {
    if (!open) return;
    void loadAll();
  }, [open, loadAll]);

  // dev 页 ?try=<id> 初始自动试穿
  useEffect(() => {
    if (!open || !initialTryId || appliedInitialTryRef.current) return;
    if (!overview?.spec) return;
    const found = overview.designs.find((d) => d.id === initialTryId);
    if (found && applyTryOn(overview.spec, found)) {
      appliedInitialTryRef.current = true;
      setTryingId(found.id);
    }
  }, [open, initialTryId, overview]);

  // 生成新设计期间，浮层打开时每 5 秒刷新 overview，出现新设计即提示
  useEffect(() => {
    if (!open || !generating) return;
    let alive = true;
    const id = window.setInterval(async () => {
      try {
        const ov = await api.designOverview(sessionId, cwd);
        if (!alive) return;
        setOverview(ov);
        const found = ov.designs.find((d) => d.id === generating.id);
        if (found) {
          setGenerating(null);
          setGeneratedReady(found.name || found.id);
        }
      } catch {
        // 轮询失败静默等待下一次
      }
    }, 5000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [open, generating, sessionId, cwd]);

  // 浮层模式下：外部点击与 Escape 关闭
  useEffect(() => {
    if (!open || view !== 'pop') return;
    const onDown = (e: MouseEvent) => {
      if (disableOutsideClose) return;
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (panelRef.current?.contains(t)) return;
      if (
        t.closest('[data-radix-popper-content-wrapper]') ||
        t.closest('[role="menu"]') ||
        t.closest('[data-toolbox-trigger]') ||
        t.closest('[data-design-trigger]') ||
        t.closest('cosyee-titlebar') ||
        t.closest('.cz-shell__expand') ||
        t.closest('.cz-ds-trybar')
      ) {
        return;
      }
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, view, disableOutsideClose, onClose]);

  const handleInit = useCallback(async (preset: DesignInitPreset) => {
    setBusy('init');
    setError(null);
    try {
      const ov = await api.designInit(sessionId, cwd, preset);
      setOverview(ov);
      if (ov.exists) {
        setChecking(true);
        api
          .designCheck(sessionId, cwd)
          .then((chk) => setCheck(chk))
          .catch(() => {})
          .finally(() => setChecking(false));
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }, [sessionId, cwd]);

  const handleTryOn = useCallback(
    (design: DesignData) => {
      if (!overview?.spec) return;
      if (applyTryOn(overview.spec, design)) {
        setTryingId(design.id);
      }
    },
    [overview],
  );

  const handleStopTryOn = useCallback(() => {
    clearTryOn();
    setTryingId(null);
  }, []);

  const handleSaveDesign = useCallback(
    async (design: DesignData): Promise<DesignValidationItem | null> => {
      const res = await api.designPut(sessionId, design.id, design, cwd);
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              designs: prev.designs.map((d) => (d.id === res.design.id ? res.design : d)),
            }
          : prev,
      );
      if (tryingId === res.design.id && overview?.spec) {
        applyTryOn(overview.spec, res.design);
      }
      return res.validation;
    },
    [sessionId, cwd, tryingId, overview?.spec],
  );

  const handleApplyDesign = useCallback(
    async (design: DesignData): Promise<boolean> => {
      setBusy('apply');
      setApplyError(null);
      setError(null);
      try {
        const res = await api.designApply(sessionId, design.id, cwd);
        // 保留试穿样式，运行中的应用无需重建即可看到新设计
        if (overview?.spec) applyTryOn(overview.spec, design);
        setTryingId(null);
        setAppliedBanner({
          id: res.activeId,
          name: design.name || design.id,
          prevId: res.prevId,
        });
        setOverview((prev) => (prev ? { ...prev, activeId: res.activeId } : prev));
        return true;
      } catch (e) {
        const msg = errText(e);
        setApplyError(msg);
        setError(msg);
        return false;
      } finally {
        setBusy(null);
      }
    },
    [sessionId, cwd, overview?.spec],
  );

  const handleUndoApply = useCallback(async () => {
    if (!appliedBanner?.prevId) return;
    setBusy('apply');
    setError(null);
    setApplyError(null);
    try {
      const res = await api.designApply(sessionId, appliedBanner.prevId, cwd);
      clearTryOn();
      setTryingId(null);
      setAppliedBanner(null);
      setOverview((prev) => (prev ? { ...prev, activeId: res.activeId } : prev));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }, [appliedBanner, sessionId, cwd]);

  const handleRecheck = useCallback(async () => {
    setChecking(true);
    setError(null);
    try {
      const chk = await api.designCheck(sessionId, cwd);
      setCheck(chk);
    } catch (e) {
      setError(errText(e));
    } finally {
      setChecking(false);
    }
  }, [sessionId, cwd]);

  const handleCopyDesign = useCallback(
    async (name: string, sourceId?: string): Promise<DesignData | null> => {
      if (!overview) return null;
      setBusy('copy');
      setError(null);
      try {
        const src =
          overview.designs.find((d) => d.id === (sourceId ?? overview.activeId)) ??
          overview.designs[0];
        if (!src) throw new Error('没有可复制的基准设计');
        const id = slugifyDesignId(
          name,
          overview.designs.map((d) => d.id),
        );
        const copy: DesignData = {
          ...(structuredClone ? structuredClone(src) : JSON.parse(JSON.stringify(src))),
          id,
          name,
          desc: `基于「${src.name || src.id}」复制`,
        };
        const res = await api.designPut(sessionId, id, copy, cwd);
        setOverview((prev) =>
          prev
            ? {
                ...prev,
                designs: [...prev.designs.filter((d) => d.id !== res.design.id), res.design],
              }
            : prev,
        );
        return res.design;
      } finally {
        setBusy(null);
      }
    },
    [overview, sessionId, cwd],
  );

  const handleGenerateDesign = useCallback(
    ({ name, desc, imagePath }: { name: string; desc: string; imagePath?: string }) => {
      if (!overview) return;
      const id = slugifyDesignId(
        name,
        overview.designs.map((d) => d.id),
      );
      const root = overview.root;
      const targetPath = `${root.replace(/[\\/]+$/, '')}/design/designs/${id}.json`;
      const shotPart = imagePath ? `，参考截图 @"${imagePath}"` : '';
      const prompt = [
        `请使用 ui-design skill 的设计系统模式，在 ${targetPath} 新建一套设计：`,
        `- id：${id}`,
        `- 名称（name）：${name}`,
        `- 描述（desc）：${desc}${shotPart}`,
        `- 严格覆盖 design/ui-spec.json 的全部颜色角色（dark / light）、阶梯（scales）、组件 recipes 与 passthrough。`,
        `- 反复运行 spec validate 直到校验通过（含对比度检查）。`,
        `- 不要运行 spec gen，也不要修改 active.json。`,
      ].join('\n');

      setGenerating({ id, name });
      setGeneratedReady(null);
      onGenerate?.(prompt, root);
    },
    [overview, onGenerate],
  );

  if (!open) return null;

  const tryingDesign = tryingId ? overview?.designs.find((d) => d.id === tryingId) : null;

  const content = (
    <>
      {view === 'pop' && tryingDesign && (
        <div className="cz-ds-trybar" role="status">
          <StatusDot tone="ok" />
          <span>正在试穿「{tryingDesign.name || tryingDesign.id}」</span>
          <Button size="sm" variant="ghost" onClick={handleStopTryOn}>
            还原
          </Button>
        </div>
      )}

      {view === 'editor' && overview?.exists && overview.spec ? (
        <DesignEditor
          root={overview.root}
          sessionId={sessionId}
          cwd={cwd}
          spec={overview.spec}
          designs={overview.designs}
          activeId={overview.activeId}
          check={check}
          checking={checking}
          busy={busy}
          applyError={applyError}
          appliedBanner={appliedBanner}
          initialDesignId={editDesignId}
          initialCmp={initialCmp}
          initialTab={initialTab}
          onBack={() => setView('pop')}
          onSaveDesign={handleSaveDesign}
          onApplyDesign={handleApplyDesign}
          onUndoApply={handleUndoApply}
          onRecheck={handleRecheck}
          onCopyDesign={handleCopyDesign}
          onGenerate={onGenerate}
        />
      ) : (
        <DesignPopover
          panelRef={panelRef}
          overview={overview}
          check={check}
          loading={loading}
          busy={busy}
          error={error}
          mode={appTheme}
          tryingId={tryingId}
          appliedBanner={appliedBanner}
          generating={generating}
          generatedReady={generatedReady}
          onClose={onClose}
          onEdit={(id) => {
            setEditDesignId(id);
            setView('editor');
          }}
          onInit={handleInit}
          onTryOn={handleTryOn}
          onStopTryOn={handleStopTryOn}
          onUndoApply={handleUndoApply}
          onCopyDesign={async (name) => {
            await handleCopyDesign(name);
          }}
          onGenerateDesign={handleGenerateDesign}
          onDismissReady={() => setGeneratedReady(null)}
        />
      )}
    </>
  );

  return createPortal(content, document.body);
}
