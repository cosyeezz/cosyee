import type { DesignBoardData, DesignBoardItem, DesignSpec } from '@cosyee/shared';
import type { BoardComponentMeta } from './boardConfig';
import { findItemById } from './boardTree';

export type ViewportTier = 'compact' | 'medium' | 'expanded';

export interface BoardViewport {
  width: number;
  name: string;
  tier: ViewportTier;
  tierLabel: string;
}

export type BoardIssueCause =
  | 'row-too-many'
  | 'text-no-wrap'
  | 'min-width-exceeded'
  | 'grid-fixed-cols'
  | 'text-truncated'
  | 'touch-target';

export interface BoardIssue {
  vp: number;
  id: string;
  type: string;
  cause: BoardIssueCause;
  badge: string;
  msg: string;
  need: number;
  have: number;
}

export interface BoardFix {
  key: string;
  title: string;
  desc: string;
  patch: Record<string, unknown>;
  scope: 'all' | 'compact';
}

const DEFAULT_VIEWPORT_NAMES: Record<number, string> = {
  390: '手机',
  340: '窄抽屉',
  768: '平板',
  1280: '桌面',
};

export function getBoardViewports(rawSpec: DesignSpec): BoardViewport[] {
  const spec = rawSpec as {
    viewports?: number[];
    breakpoints?: { compact?: number; medium?: number; expanded?: number };
  };
  const widths = Array.isArray(spec.viewports) && spec.viewports.length > 0
    ? spec.viewports
    : [390, 340, 768, 1280];
  const medium = spec.breakpoints?.medium ?? 600;
  const expanded = spec.breakpoints?.expanded ?? 1024;

  return widths.map((w) => {
    const tier: ViewportTier = w < medium ? 'compact' : w < expanded ? 'medium' : 'expanded';
    const tierLabel = tier === 'compact' ? '紧凑' : tier === 'medium' ? '中等' : '宽';
    return {
      width: w,
      name: DEFAULT_VIEWPORT_NAMES[w] ?? `${w}px`,
      tier,
      tierLabel,
    };
  });
}

const CONTAINER_CHECK_TYPES = new Set(['Row', 'Grid', 'Split']);
const INTERACTIVE_LEAF_TYPES = new Set([
  'Button',
  'IconButton',
  'Chip',
  'TextField',
  'SegmentedControl',
]);
const TEXT_LEAF_TYPES = new Set(['Text', 'Button', 'Chip', 'Badge']);

/** 分类溢出原因并生成自然中文说明 */
export function classifyOverflow(
  item: DesignBoardItem | null,
  type: string,
  childCount: number,
  need: number,
  have: number,
): { cause: BoardIssueCause; msg: string } {
  const n = Math.round(need);
  const h = Math.round(have);
  if (type === 'Grid') {
    const cols = Number(item?.props?.cols ?? 0);
    if (cols > 0) {
      return {
        cause: 'grid-fixed-cols',
        msg: `网格列数固定为 ${cols} 列，需要 ${n}px，这里只有 ${h}px`,
      };
    }
    return {
      cause: 'min-width-exceeded',
      msg: `最小列宽之和超出，需要 ${n}px，这里只有 ${h}px`,
    };
  }
  if (type === 'Split') {
    return {
      cause: 'min-width-exceeded',
      msg: `两栏最小宽度之和超出，需要 ${n}px，这里只有 ${h}px`,
    };
  }
  // Row
  if (childCount <= 1) {
    return {
      cause: 'text-no-wrap',
      msg: `内容过长且未换行，需要 ${n}px，这里只有 ${h}px`,
    };
  }
  return {
    cause: 'row-too-many',
    msg: `横排里 ${childCount} 项总宽 ${n}px，这里只有 ${h}px`,
  };
}

/** 对单个视口 document 测量溢出、截断与紧凑档触控目标 */
export function measureDocument(
  doc: Document,
  vp: BoardViewport,
  data: DesignBoardData,
  meta: Record<string, BoardComponentMeta>,
): BoardIssue[] {
  const issues: BoardIssue[] = [];
  const slotKeysOf = (t: string) => meta[t]?.slotKeys ?? [];
  const nodes = doc.querySelectorAll<HTMLElement>('[data-puck-id]');

  nodes.forEach((el) => {
    const id = el.dataset.puckId;
    const type = el.dataset.boardType ?? '';
    if (!id || !type) return;

    const item = findItemById(data, id, slotKeysOf);

    // 1. 容器溢出（Row / Grid / Split）
    if (CONTAINER_CHECK_TYPES.has(type)) {
      const slotEl = el.querySelector(':scope > .cz-board-slot') as HTMLElement | null;
      const clientW = el.clientWidth;
      const scrollW = Math.max(el.scrollWidth, slotEl?.scrollWidth ?? 0);
      if (clientW > 0 && scrollW > clientW + 1) {
        const directItems = Array.isArray(item?.props?.items)
          ? (item.props.items as unknown[]).length
          : el.querySelectorAll(':scope [data-puck-id]').length;
        const { cause, msg } = classifyOverflow(item, type, directItems, scrollW, clientW);
        issues.push({
          vp: vp.width,
          id,
          type,
          cause,
          badge: '溢出',
          msg,
          need: Math.round(scrollW),
          have: Math.round(clientW),
        });
      }
      return;
    }

    // 2. 叶子文字截断 / 不换行溢出
    if (TEXT_LEAF_TYPES.has(type)) {
      if (type === 'Text' && item?.props?.truncate === true) {
        // 已主动开启省略，不再报错
      } else {
        const target =
          (el.querySelector('.ui-btn, .ui-chip__label, .ui-badge') as HTMLElement | null) ?? el;
        const cw = target.clientWidth;
        const sw = target.scrollWidth;
        if (cw > 0 && sw > cw + 1) {
          issues.push({
            vp: vp.width,
            id,
            type,
            cause: type === 'Text' ? 'text-no-wrap' : 'text-truncated',
            badge: '截断',
            msg: `文字需要 ${Math.round(sw)}px，这里只有 ${Math.round(cw)}px`,
            need: Math.round(sw),
            have: Math.round(cw),
          });
        }
      }
    }

    // 3. 紧凑档触控目标 < 24px
    if (vp.tier === 'compact' && INTERACTIVE_LEAF_TYPES.has(type)) {
      const interactive =
        (el.querySelector('button, input, [role="switch"]') as HTMLElement | null) ?? el;
      const rect = interactive.getBoundingClientRect();
      if (rect.height > 0 && rect.height < 24) {
        issues.push({
          vp: vp.width,
          id,
          type,
          cause: 'touch-target',
          badge: '触控偏小',
          msg: `紧凑档触控高度仅 ${Math.round(rect.height)}px，小于 24px`,
          need: 24,
          have: Math.round(rect.height),
        });
      }
    }
  });

  return issues;
}

/** 按问题原因给出候选修法：先列对所有尺寸成立的，最后列仅紧凑档 */
export function getCandidateFixes(issue: BoardIssue, item: DesignBoardItem): BoardFix[] {
  const props = item.props ?? {};
  const allFixes: BoardFix[] = [];
  const compactFixes: BoardFix[] = [];

  if (issue.type === 'Row') {
    if (props.wrap !== true) {
      allFixes.push({
        key: 'row-wrap',
        title: '允许换行',
        desc: '放不下的项自动折到下一行',
        patch: { wrap: true, overflow: 'none' },
        scope: 'all',
      });
    }
    if (props.overflow !== 'more') {
      allFixes.push({
        key: 'row-more',
        title: '收进「更多」',
        desc: '放不下的尾部子项自动收进更多菜单',
        patch: { overflow: 'more', wrap: false },
        scope: 'all',
      });
    }
    if (props.collapse !== 'compact') {
      compactFixes.push({
        key: 'row-collapse',
        title: '紧凑档改纵向',
        desc: '仅 < 600px 宽度时纵向排列',
        patch: { collapse: 'compact' },
        scope: 'compact',
      });
    }
  } else if (issue.type === 'Grid') {
    const cols = Number(props.cols ?? 0);
    if (cols > 0) {
      allFixes.push({
        key: 'grid-auto',
        title: '改为自动列数',
        desc: '列数随容器宽度自动排列',
        patch: { cols: 0 },
        scope: 'all',
      });
    }
    const curMin = Number(props.minItem ?? 180);
    const nextMin = Math.max(120, Math.round(curMin * 0.7));
    if (nextMin < curMin) {
      allFixes.push({
        key: 'grid-min',
        title: `最小列宽改 ${nextMin}`,
        desc: '调小最小列宽，更多尺寸能放下',
        patch: { minItem: nextMin },
        scope: 'all',
      });
    }
  } else if (issue.type === 'Split') {
    if (props.collapse !== 'medium') {
      allFixes.push({
        key: 'split-collapse-medium',
        title: '中等档以下收起侧栏',
        desc: '宽度 < 1024px 时自动收起侧栏',
        patch: { collapse: 'medium' },
        scope: 'all',
      });
    }
    const curSide = Number(props.sideWidth ?? 220);
    if (curSide > 160) {
      allFixes.push({
        key: 'split-side-width',
        title: '缩小侧栏宽度',
        desc: '侧栏宽度调小到 160',
        patch: { sideWidth: 160 },
        scope: 'all',
      });
    }
  } else if (issue.type === 'Text') {
    if (props.truncate !== true) {
      allFixes.push({
        key: 'text-truncate',
        title: '超出省略',
        desc: '单行超出时显示省略号',
        patch: { truncate: true },
        scope: 'all',
      });
    }
  } else if (issue.cause === 'touch-target') {
    if (props.size === 'sm') {
      allFixes.push({
        key: 'size-md',
        title: '改为常规尺寸',
        desc: '控件高度达到 28px 触控标准',
        patch: { size: 'md' },
        scope: 'all',
      });
    }
  }

  return [...allFixes, ...compactFixes];
}
