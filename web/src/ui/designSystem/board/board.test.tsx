// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { DesignBoardData, DesignBoardItem, DesignSpec } from '@cosyee/shared';
import specJson from '../../../../../design/ui-spec.json';
import { buildBoardConfig, toPascalCase } from './boardConfig';
import {
  classifyOverflow,
  getBoardViewports,
  getCandidateFixes,
  type BoardIssue,
} from './boardCheck';
import { normalizeRootLayout } from './boardTree';

const spec = specJson as unknown as DesignSpec;

describe('boardConfig', () => {
  it('按规范契约注册 kit 组件并生成对应 Puck 字段与元数据', () => {
    const built = buildBoardConfig(spec);
    expect(toPascalCase('text-field')).toBe('TextField');
    expect(toPascalCase('scroll-area')).toBe('ScrollArea');

    // 布局组件与核心组件都已注册
    expect(built.layoutTypes.has('Stack')).toBe(true);
    expect(built.layoutTypes.has('Row')).toBe(true);
    expect(built.layoutTypes.has('Grid')).toBe(true);
    expect(built.layoutTypes.has('Split')).toBe(true);
    expect(built.layoutTypes.has('Surface')).toBe(true);
    expect(built.registeredTypes).toContain('Button');
    expect(built.registeredTypes).toContain('TextField');
    expect(built.registeredTypes).toContain('Text');

    // 未在 kit 实现的组件不注册
    expect(built.registeredTypes).not.toContain('DatePicker');
    expect(built.registeredTypes).not.toContain('Combobox');

    // Row 字段类型检查
    const rowComp = built.config.components.Row;
    expect(rowComp.fields?.wrap?.type).toBe('radio');
    expect(rowComp.fields?.gap?.type).toBe('select');
    expect(rowComp.fields?.items?.type).toBe('slot');
    const collapseField = built.meta.Row.fields.find((f) => f.key === 'collapse');
    expect(collapseField?.scope).toBe('compact');

    // Grid number 字段
    const gridComp = built.config.components.Grid;
    expect(gridComp.fields?.minItem?.type).toBe('number');
    expect(gridComp.fields?.cols?.type).toBe('number');

    // Button text / variant 字段
    const btnComp = built.config.components.Button;
    expect(btnComp.fields?.label?.type).toBe('text');
    expect(btnComp.fields?.variant?.type).toBe('radio');
  });

  it('根层出现非布局组件时自动用 Stack 包裹', () => {
    const built = buildBoardConfig(spec);
    const data: DesignBoardData = {
      root: { props: {} },
      content: [
        { type: 'Button', props: { id: 'btn-1', label: '提交' } },
        { type: 'Text', props: { id: 'txt-1', label: '说明' } },
        { type: 'Row', props: { id: 'row-1', items: [] } },
      ],
    };
    const { data: norm, changed } = normalizeRootLayout(data, built.layoutTypes);
    expect(changed).toBe(true);
    expect(norm.content).toHaveLength(2);
    expect(norm.content[0].type).toBe('Stack');
    expect((norm.content[0].props.items as DesignBoardItem[]).map((i) => i.type)).toEqual([
      'Button',
      'Text',
    ]);
    expect(norm.content[1].type).toBe('Row');

    // 已经是纯布局时不改动
    const second = normalizeRootLayout(norm, built.layoutTypes);
    expect(second.changed).toBe(false);
  });
});

describe('boardCheck', () => {
  it('从规范读取视口尺寸并划分紧凑/中等/宽档位', () => {
    const vps = getBoardViewports(spec);
    expect(vps.map((v) => v.width)).toEqual([390, 340, 768, 1280]);
    expect(vps.map((v) => v.tier)).toEqual(['compact', 'compact', 'medium', 'expanded']);
    expect(vps.map((v) => v.name)).toEqual(['手机', '窄抽屉', '平板', '桌面']);
  });

  it('溢出原因准确分为四类并给出人话说明', () => {
    const rowItem: DesignBoardItem = { type: 'Row', props: { id: 'r1', wrap: false } };
    const rMany = classifyOverflow(rowItem, 'Row', 5, 460, 358);
    expect(rMany.cause).toBe('row-too-many');
    expect(rMany.msg).toContain('5 项');
    expect(rMany.msg).toContain('460px');

    const rSingle = classifyOverflow(rowItem, 'Row', 1, 420, 340);
    expect(rSingle.cause).toBe('text-no-wrap');

    const gridFixed: DesignBoardItem = { type: 'Grid', props: { id: 'g1', cols: 3, minItem: 160 } };
    const gCols = classifyOverflow(gridFixed, 'Grid', 3, 504, 358);
    expect(gCols.cause).toBe('grid-fixed-cols');
    expect(gCols.msg).toContain('3 列');

    const gridAuto: DesignBoardItem = { type: 'Grid', props: { id: 'g2', cols: 0, minItem: 400 } };
    const gMin = classifyOverflow(gridAuto, 'Grid', 2, 400, 340);
    expect(gMin.cause).toBe('min-width-exceeded');
  });

  it('候选修法先列所有尺寸通用修法，最后列仅紧凑档修法', () => {
    const rowIssue: BoardIssue = {
      vp: 390,
      id: 'row-1',
      type: 'Row',
      cause: 'row-too-many',
      badge: '溢出',
      msg: '横排里 5 项总宽 460px，这里只有 358px',
      need: 460,
      have: 358,
    };
    const rowItem: DesignBoardItem = {
      type: 'Row',
      props: { id: 'row-1', wrap: false, overflow: 'none', collapse: 'never' },
    };
    const fixes = getCandidateFixes(rowIssue, rowItem);
    expect(fixes.map((f) => f.key)).toEqual(['row-wrap', 'row-more', 'row-collapse']);
    expect(fixes[0].scope).toBe('all');
    expect(fixes[1].scope).toBe('all');
    expect(fixes[2].scope).toBe('compact');

    const gridIssue: BoardIssue = {
      vp: 340,
      id: 'grid-1',
      type: 'Grid',
      cause: 'grid-fixed-cols',
      badge: '溢出',
      msg: '网格列数固定为 3 列',
      need: 500,
      have: 308,
    };
    const gridItem: DesignBoardItem = {
      type: 'Grid',
      props: { id: 'grid-1', cols: 3, minItem: 200 },
    };
    const gFixes = getCandidateFixes(gridIssue, gridItem);
    expect(gFixes.map((f) => f.key)).toEqual(['grid-auto', 'grid-min']);
    expect(gFixes[0].patch).toEqual({ cols: 0 });
    expect(Number(gFixes[1].patch.minItem)).toBeLessThan(200);
  });
});
