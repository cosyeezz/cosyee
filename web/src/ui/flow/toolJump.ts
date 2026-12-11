// 工具行定位与高亮辅助（计划块互跳使用）。
import type { Turn } from '@cosyee/shared';

/** 判断已加载的轮次里是否包含指定 tool_use id 的工具步骤 */
export function hasToolStep(turns: readonly Turn[], toolUseId: string): boolean {
  return turns.some((t) => t.steps.some((s) => s.kind === 'tool' && s.id === toolUseId));
}

/** 在容器内定位 [data-tool-use-id] 工具行，滚动到视口并短暂高亮；找到返回 true */
export function flashToolElement(
  toolUseId: string,
  opts?: { root?: ParentNode | null; behavior?: ScrollBehavior; durationMs?: number },
): boolean {
  const root = opts?.root ?? document;
  const id = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(toolUseId) : toolUseId.replace(/["\\]/g, '\\$&');
  const el = root.querySelector<HTMLElement>(
    `.cz-flow__tool[data-tool-use-id="${id}"], .cz-prompt-block[data-tool-use-id="${id}"]`,
  );
  if (!el) return false;
  el.scrollIntoView?.({ block: 'center', behavior: opts?.behavior ?? 'smooth' });
  el.classList.remove('is-flash');
  void el.offsetWidth;
  el.classList.add('is-flash');
  window.setTimeout(() => el.classList.remove('is-flash'), opts?.durationMs ?? 1400);
  return true;
}
