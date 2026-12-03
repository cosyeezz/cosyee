import type { ReactElement, ReactNode } from 'react';
import type { Config, Field, ComponentConfig } from '@puckeditor/core';
import type { DesignBoardItem, DesignSpec } from '@cosyee/shared';
import { Icon, type IconName } from '../../icons/Icon';
import {
  Badge,
  Button,
  Card,
  Chip,
  Grid,
  IconButton,
  Row,
  ScrollArea,
  SegmentedControl,
  Spacer,
  Split,
  Stack,
  Surface,
  Switch,
  Text,
  TextField,
  type SpaceStep,
} from '../../kit';
import { genBoardId } from './boardTree';

export type BoardFieldKind = 'enum' | 'bool' | 'number' | 'text';

export interface BoardFieldDef {
  key: string;
  label: string;
  kind: BoardFieldKind;
  options?: { value: string; label: string }[];
  scope?: 'compact';
}

export interface BoardComponentMeta {
  type: string;
  specKey: string;
  label: string;
  icon: IconName;
  tier: 'layout' | 'core';
  isContainer: boolean;
  slotKeys: string[];
  fields: BoardFieldDef[];
  defaultProps: Record<string, unknown>;
}

export interface BuiltBoardConfig {
  config: Config;
  meta: Record<string, BoardComponentMeta>;
  layoutTypes: Set<string>;
  registeredTypes: string[];
  paletteGroups: { group: string; items: BoardComponentMeta[] }[];
}

export function toPascalCase(key: string): string {
  return key
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('');
}

const COMPONENT_DISPLAY: Record<string, { label: string; icon: IconName }> = {
  Stack: { label: '纵向堆叠', icon: 'arrow-down' },
  Row: { label: '横排', icon: 'swap-h' },
  Grid: { label: '网格', icon: 'md-split' },
  Split: { label: '两栏', icon: 'panel-expand' },
  Surface: { label: '面板', icon: 'compact' },
  ScrollArea: { label: '滚动区', icon: 'arrow-up' },
  Spacer: { label: '占位弹力', icon: 'minus' },
  Text: { label: '文字', icon: 'note' },
  Button: { label: '按钮', icon: 'plus' },
  IconButton: { label: '图标按钮', icon: 'star' },
  Chip: { label: '芯片', icon: 'tag' },
  TextField: { label: '输入框', icon: 'pencil' },
  Switch: { label: '开关', icon: 'check' },
  SegmentedControl: { label: '分段切换', icon: 'md-split' },
  Badge: { label: '徽标', icon: 'info' },
  Card: { label: '卡片', icon: 'file' },
};

const PROP_LABELS: Record<string, string> = {
  gap: '间距',
  align: '对齐',
  justify: '分布',
  wrap: '允许换行',
  collapse: '紧凑档',
  overflow: '放不下',
  minItem: '最小列宽',
  cols: '列数',
  side: '侧栏位置',
  sideWidth: '侧栏宽度',
  variant: '变体',
  pad: '内边距',
  axis: '滚动方向',
  tone: '语气',
  truncate: '超出省略',
  label: '文字',
  text: '文字',
  size: '尺寸',
  disabled: '禁用',
  loading: '加载中',
  icon: '图标',
  placeholder: '占位文字',
  value: '值',
  invalid: '校验错误',
  checked: '开启',
  selected: '选中',
  removable: '可移除',
  interactive: '可交互',
};

const ENUM_VALUE_LABELS: Record<string, string> = {
  start: '起',
  center: '中',
  end: '末',
  stretch: '拉伸',
  baseline: '基线',
  between: '两端',
  compact: '紧凑改纵',
  never: '保持横排',
  medium: '中等以下',
  none: '不处理',
  more: '收进更多',
  plain: '常规',
  raised: '浮起',
  glass: '磨砂',
  neutral: '常规',
  ghost: '幽灵',
  primary: '主要',
  danger: '危险',
  accent: '强调',
  ok: '成功',
  warn: '警告',
  body: '正文',
  title: '标题',
  heading: '大标题',
  caption: '说明',
  default: '默认',
  muted: '次要',
  sm: '小',
  md: '中',
  lg: '大',
  y: '纵向',
  x: '横向',
  both: '双向',
};

const SUPPORTED_KIT_TYPES = new Set<string>(Object.keys(COMPONENT_DISPLAY));

const DEFAULTS_BY_TYPE: Record<string, Record<string, unknown>> = {
  Stack: { gap: '3', align: 'stretch', items: [] },
  Row: { gap: '2', align: 'center', justify: 'start', wrap: true, collapse: 'never', overflow: 'none', items: [] },
  Grid: { gap: '3', minItem: 180, cols: 0, items: [] },
  Split: { side: 'start', sideWidth: 220, collapse: 'compact', aside: [], items: [] },
  Surface: { variant: 'plain', pad: '4', items: [] },
  ScrollArea: { axis: 'y', items: [] },
  Spacer: {},
  Text: { label: '文字内容', variant: 'body', tone: 'default', truncate: false },
  Button: { label: '按钮', variant: 'neutral', size: 'md', disabled: false, loading: false },
  IconButton: { icon: 'star', label: '操作', variant: 'ghost', size: 'md' },
  Chip: { label: '芯片', selected: false, removable: false, size: 'md' },
  TextField: { placeholder: '请输入', value: '', size: 'md', invalid: false, disabled: false },
  Switch: { checked: true, size: 'md', disabled: false },
  SegmentedControl: { value: 'a', size: 'sm' },
  Badge: { label: '状态', variant: 'neutral' },
  Card: { variant: 'raised', interactive: false, items: [] },
};

interface SpecCompRaw {
  tier?: string;
  desc?: string;
  class?: string;
  container?: boolean;
  variants?: string[];
  sizes?: string[];
  props?: Record<string, unknown>;
}

const FALLBACK_TEXT_SPEC: SpecCompRaw = {
  tier: 'core',
  desc: '文本展示',
  class: 'ui-text',
  variants: ['body', 'title', 'heading', 'caption'],
  props: {
    label: 'text',
    variant: 'variant',
    tone: ['default', 'muted'],
    truncate: 'bool',
  },
};

type SlotComp = (props?: { className?: string }) => ReactNode;

function renderKitComponent(
  type: string,
  props: Record<string, unknown> & { id: string },
): ReactElement {
  const id = props.id;
  const common = {
    'data-puck-id': id,
    'data-board-type': type,
  };
  const Items = props.items as SlotComp | undefined;
  const Aside = props.aside as SlotComp | undefined;

  switch (type) {
    case 'Stack':
      return (
        <Stack
          {...common}
          data-board-container="1"
          gap={(props.gap as SpaceStep) || '3'}
          align={(props.align as 'start' | 'center' | 'end' | 'stretch') || 'stretch'}
        >
          {typeof Items === 'function' ? <Items className="cz-board-slot" /> : null}
        </Stack>
      );
    case 'Row': {
      const isMore = props.overflow === 'more';
      return (
        <Row
          {...common}
          data-board-container="1"
          data-board-overflow={isMore ? 'more' : undefined}
          gap={(props.gap as SpaceStep) || '2'}
          align={(props.align as 'start' | 'center' | 'end' | 'baseline') || 'center'}
          justify={(props.justify as 'start' | 'center' | 'end' | 'between') || 'start'}
          wrap={!isMore && props.wrap !== false}
          collapse={(props.collapse as 'compact' | 'never') || 'never'}
          overflow="none"
        >
          {typeof Items === 'function' ? <Items className="cz-board-slot" /> : null}
          {isMore && (
            <IconButton size="md" variant="neutral" aria-label="更多" tabIndex={-1}>
              <Icon name="more" size={14} />
            </IconButton>
          )}
        </Row>
      );
    }
    case 'Grid':
      return (
        <Grid
          {...common}
          data-board-container="1"
          gap={(props.gap as SpaceStep) || '3'}
          minItem={Number(props.minItem) || 180}
          cols={Number(props.cols) || 0}
        >
          {typeof Items === 'function' ? <Items className="cz-board-slot" /> : null}
        </Grid>
      );
    case 'Split':
      return (
        <Split
          {...common}
          data-board-container="1"
          side={(props.side as 'start' | 'end') || 'start'}
          sideWidth={Number(props.sideWidth) || 220}
          collapse={(props.collapse as 'compact' | 'medium') || 'compact'}
          aside={typeof Aside === 'function' ? <Aside className="cz-board-slot" /> : null}
        >
          {typeof Items === 'function' ? <Items className="cz-board-slot" /> : null}
        </Split>
      );
    case 'Surface':
      return (
        <Surface
          {...common}
          data-board-container="1"
          variant={(props.variant as 'plain' | 'raised' | 'glass') || 'plain'}
          pad={(props.pad as SpaceStep) || '4'}
        >
          {typeof Items === 'function' ? <Items className="cz-board-slot" /> : null}
        </Surface>
      );
    case 'ScrollArea':
      return (
        <ScrollArea
          {...common}
          data-board-container="1"
          axis={(props.axis as 'y' | 'x' | 'both') || 'y'}
        >
          {typeof Items === 'function' ? <Items className="cz-board-slot" /> : null}
        </ScrollArea>
      );
    case 'Spacer':
      return <Spacer {...common} />;
    case 'Text':
      return (
        <Text
          {...common}
          variant={(props.variant as 'body' | 'title' | 'heading' | 'caption') || 'body'}
          tone={(props.tone as 'default' | 'muted') || 'default'}
          truncate={Boolean(props.truncate)}
        >
          {String(props.label ?? props.text ?? '文字内容')}
        </Text>
      );
    case 'Button':
      return (
        <span {...common} className="cz-board-leaf">
          <Button
            variant={(props.variant as 'neutral' | 'ghost' | 'primary' | 'danger') || 'neutral'}
            size={(props.size as 'sm' | 'md') || 'md'}
            disabled={Boolean(props.disabled)}
            loading={Boolean(props.loading)}
            tabIndex={-1}
          >
            {String(props.label ?? '按钮')}
          </Button>
        </span>
      );
    case 'IconButton':
      return (
        <span {...common} className="cz-board-leaf">
          <IconButton
            variant={(props.variant as 'ghost' | 'neutral') || 'ghost'}
            size={(props.size as 'sm' | 'md') || 'md'}
            aria-label={String(props.label ?? '操作')}
            tabIndex={-1}
          >
            <Icon name={((props.icon as IconName) || 'star') as IconName} size={14} />
          </IconButton>
        </span>
      );
    case 'Chip':
      return (
        <span {...common} className="cz-board-leaf">
          <Chip
            size={(props.size as 'sm' | 'md') || 'md'}
            selected={Boolean(props.selected)}
            onRemove={props.removable ? () => {} : undefined}
            tabIndex={-1}
          >
            {String(props.label ?? '芯片')}
          </Chip>
        </span>
      );
    case 'TextField':
      return (
        <span {...common} className="cz-board-leaf cz-board-leaf--field">
          <TextField
            size={(props.size as 'sm' | 'md') || 'md'}
            placeholder={String(props.placeholder ?? '请输入')}
            defaultValue={props.value ? String(props.value) : undefined}
            invalid={Boolean(props.invalid)}
            disabled={Boolean(props.disabled)}
            tabIndex={-1}
          />
        </span>
      );
    case 'Switch':
      return (
        <span {...common} className="cz-board-leaf">
          <Switch
            size={(props.size as 'sm' | 'md') || 'md'}
            checked={Boolean(props.checked)}
            disabled={Boolean(props.disabled)}
            aria-label="开关"
            tabIndex={-1}
          />
        </span>
      );
    case 'SegmentedControl':
      return (
        <span {...common} className="cz-board-leaf">
          <SegmentedControl
            size={(props.size as 'sm' | 'md') || 'sm'}
            value={String(props.value || 'a')}
            onChange={() => {}}
            items={[
              { value: 'a', label: '选项一' },
              { value: 'b', label: '选项二' },
            ]}
          />
        </span>
      );
    case 'Badge':
      return (
        <span {...common} className="cz-board-leaf">
          <Badge variant={(props.variant as 'neutral' | 'accent' | 'ok' | 'warn' | 'danger') || 'neutral'}>
            {String(props.label ?? '状态')}
          </Badge>
        </span>
      );
    case 'Card':
      return (
        <Card
          {...common}
          data-board-container="1"
          variant={(props.variant as 'plain' | 'raised' | 'glass') || 'raised'}
        >
          {typeof Items === 'function' ? <Items className="cz-board-slot" /> : null}
        </Card>
      );
    default:
      return <div {...common}>{type}</div>;
  }
}

export function buildBoardConfig(rawSpec: DesignSpec): BuiltBoardConfig {
  const spec = rawSpec as {
    scales?: Record<string, { var?: string; steps?: string[] }>;
    components?: Record<string, SpecCompRaw>;
  };
  const spaceSteps = spec.scales?.space?.steps ?? ['1', '2', '3', '4', '5', '6'];
  const rawComps: Record<string, SpecCompRaw> = { ...(spec.components ?? {}) };
  if (!rawComps.text) {
    rawComps.text = FALLBACK_TEXT_SPEC;
  }

  // First pass: collect registered types
  const entries: { specKey: string; type: string; comp: SpecCompRaw }[] = [];
  for (const [specKey, comp] of Object.entries(rawComps)) {
    const type = toPascalCase(specKey);
    if (!SUPPORTED_KIT_TYPES.has(type)) continue;
    entries.push({ specKey, type, comp });
  }

  const registeredTypes = entries.map((e) => e.type);
  const layoutTypes = new Set<string>();
  const meta: Record<string, BoardComponentMeta> = {};
  const puckComponents: Config['components'] = {};
  const layoutList: string[] = [];
  const coreList: string[] = [];

  for (const { specKey, type, comp } of entries) {
    const tier: 'layout' | 'core' = comp.tier === 'layout' ? 'layout' : 'core';
    if (tier === 'layout') {
      layoutTypes.add(type);
      layoutList.push(type);
    } else {
      coreList.push(type);
    }

    const display = COMPONENT_DISPLAY[type] ?? { label: type, icon: 'compact' as IconName };
    const puckFields: Record<string, Field> = {};
    const boardFields: BoardFieldDef[] = [];
    const slotKeys: string[] = [];

    const propDefs: Record<string, unknown> = { ...(comp.props ?? {}) };
    // Ensure Row always exposes overflow prop so "收进更多" fix & inspector work seamlessly
    if (type === 'Row' && propDefs.overflow === undefined) {
      propDefs.overflow = ['none', 'more'];
    }

    for (const [propKey, def] of Object.entries(propDefs)) {
      const label = PROP_LABELS[propKey] ?? propKey;
      const scope =
        (type === 'Row' && propKey === 'collapse') ||
        (type === 'Split' && propKey === 'collapse')
          ? 'compact'
          : undefined;

      if (def === 'slot') {
        puckFields[propKey] = { type: 'slot', allow: registeredTypes };
        slotKeys.push(propKey);
      } else if (Array.isArray(def)) {
        const opts = def.map((v) => ({
          value: String(v),
          label: ENUM_VALUE_LABELS[String(v)] ?? String(v),
        }));
        puckFields[propKey] =
          opts.length <= 4
            ? { type: 'radio', label, options: opts }
            : { type: 'select', label, options: opts };
        boardFields.push({ key: propKey, label, kind: 'enum', options: opts, scope });
      } else if (def === 'variant' && comp.variants?.length) {
        const opts = comp.variants.map((v) => ({
          value: v,
          label: ENUM_VALUE_LABELS[v] ?? v,
        }));
        puckFields[propKey] =
          opts.length <= 4
            ? { type: 'radio', label, options: opts }
            : { type: 'select', label, options: opts };
        boardFields.push({ key: propKey, label, kind: 'enum', options: opts });
      } else if (def === 'size' && comp.sizes?.length) {
        const opts = comp.sizes.map((v) => ({
          value: v,
          label: ENUM_VALUE_LABELS[v] ?? v,
        }));
        puckFields[propKey] = { type: 'radio', label, options: opts };
        boardFields.push({ key: propKey, label, kind: 'enum', options: opts });
      } else if (def === 'space') {
        const opts = spaceSteps.map((s) => ({ value: s, label: s }));
        puckFields[propKey] = { type: 'select', label, options: opts };
        boardFields.push({ key: propKey, label, kind: 'enum', options: opts });
      } else if (def === 'bool') {
        puckFields[propKey] = {
          type: 'radio',
          label,
          options: [
            { label: '是', value: true },
            { label: '否', value: false },
          ],
        };
        boardFields.push({ key: propKey, label, kind: 'bool' });
      } else if (def === 'number') {
        puckFields[propKey] = { type: 'number', label };
        boardFields.push({ key: propKey, label, kind: 'number' });
      } else if (def === 'text' || def === 'icon') {
        puckFields[propKey] = { type: 'text', label };
        boardFields.push({ key: propKey, label, kind: 'text' });
      }
    }

    // Add default slots for container components (and Card) if not declared via 'slot' in spec
    const isContainer = Boolean(comp.container) || type === 'Card' || slotKeys.length > 0;
    if (isContainer && slotKeys.length === 0) {
      if (type === 'Split') {
        puckFields.aside = { type: 'slot', allow: registeredTypes };
        slotKeys.push('aside');
      }
      puckFields.items = { type: 'slot', allow: registeredTypes };
      slotKeys.push('items');
    }

    const defaultProps = { ...(DEFAULTS_BY_TYPE[type] ?? {}) };
    for (const sk of slotKeys) {
      if (!Array.isArray(defaultProps[sk])) defaultProps[sk] = [];
    }

    meta[type] = {
      type,
      specKey,
      label: display.label,
      icon: display.icon,
      tier,
      isContainer,
      slotKeys,
      fields: boardFields,
      defaultProps,
    };

    const compConfig: ComponentConfig = {
      label: display.label,
      fields: puckFields,
      defaultProps,
      render: (renderProps) =>
        renderKitComponent(type, renderProps as Record<string, unknown> & { id: string }),
    };
    puckComponents[type] = compConfig;
  }

  const config: Config = {
    components: puckComponents,
    categories: {
      layout: { title: '布局', components: layoutList },
      core: { title: '组件', components: coreList },
    },
    root: {
      render: ({ children }: { children?: ReactNode }) => (
        <div className="cz-board-root">{children}</div>
      ),
    },
  };

  const paletteGroups = [
    { group: '布局', items: layoutList.map((t) => meta[t]) },
    { group: '组件', items: coreList.map((t) => meta[t]) },
  ].filter((g) => g.items.length > 0);

  return {
    config,
    meta,
    layoutTypes,
    registeredTypes,
    paletteGroups,
  };
}

export function createDefaultBoardItem(
  type: string,
  meta: Record<string, BoardComponentMeta>,
): DesignBoardItem {
  const m = meta[type];
  const props: Record<string, unknown> = {
    ...(m?.defaultProps ?? {}),
    id: genBoardId(type),
  };
  for (const sk of m?.slotKeys ?? []) {
    props[sk] = [];
  }
  return {
    type,
    props: props as DesignBoardItem['props'],
  };
}
