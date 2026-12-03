// 设计系统真实组件调试页：http://127.0.0.1:5273/?dev=design-system&view=pop|editor&theme=dark|light&cmp=1&try=<id>
// 直接加载 F:/Cosyee/design/ui-spec.json 与 design/designs/*.json，mock api.design* 接口。
import { useEffect, useLayoutEffect, useState } from 'react';
import type {
  DesignApplyResult,
  DesignBoardData,
  DesignBoardFile,
  DesignBoardItem,
  DesignBoardList,
  DesignBoardPutResult,
  DesignCheckResult,
  DesignCodegenResult,
  DesignData,
  DesignOverview,
  DesignPutResult,
  DesignSpec,
} from '@cosyee/shared';
import specJson from '../../../design/ui-spec.json';
import { api } from '../core/api';
import DesignSystemPanel from '../ui/designSystem/DesignSystemPanel';
import { checkDesignContrast } from '../ui/designSystem/tokens';
import { Button, Card, Chip, StatusDot } from '../ui/kit';

const designModules = import.meta.glob<{ default: DesignData }>('../../../design/designs/*.json', {
  eager: true,
});

function loadInitialDesigns(): DesignData[] {
  const list = Object.values(designModules).map((m) =>
    JSON.parse(JSON.stringify(m.default)) as DesignData,
  );
  list.sort((a, b) => (a.id === 'stone' ? -1 : b.id === 'stone' ? 1 : a.id.localeCompare(b.id)));
  return list;
}

const MOCK_LINT_BY_FILE: Record<string, number> = {
  'web/src/ui/sidebar/Sidebar.css': 142,
  'web/src/ui/context/ContextPanel.css': 98,
  'web/src/ui/tailnet/TailnetPanel.css': 76,
  'web/src/ui/flow/MessageRow.css': 64,
  'web/src/ui/composer/Composer.css': 48,
};

function makeDemoBoardData(): DesignBoardData {
  return {
    root: { props: {} },
    content: [
      {
        type: 'Surface',
        props: {
          id: 'surface-1',
          variant: 'plain',
          pad: '4',
          items: [
            {
              type: 'Stack',
              props: {
                id: 'stack-1',
                gap: '4',
                align: 'stretch',
                items: [
                  {
                    type: 'Text',
                    props: {
                      id: 'text-1',
                      label: '发布设置',
                      variant: 'title',
                      tone: 'default',
                      truncate: false,
                    },
                  },
                  {
                    type: 'Row',
                    props: {
                      id: 'row-1',
                      gap: '2',
                      align: 'center',
                      justify: 'start',
                      wrap: false,
                      collapse: 'never',
                      overflow: 'none',
                      items: [
                        { type: 'Button', props: { id: 'button-1', label: '保存草稿', variant: 'primary', size: 'md' } },
                        { type: 'Button', props: { id: 'button-2', label: '预览效果', variant: 'neutral', size: 'md' } },
                        { type: 'Button', props: { id: 'button-3', label: '分享链接', variant: 'neutral', size: 'md' } },
                        { type: 'Button', props: { id: 'button-4', label: '导出 PDF', variant: 'neutral', size: 'md' } },
                        { type: 'Button', props: { id: 'button-5', label: '发布到团队', variant: 'ghost', size: 'md' } },
                      ],
                    },
                  },
                  {
                    type: 'Row',
                    props: {
                      id: 'row-2',
                      gap: '2',
                      align: 'center',
                      justify: 'start',
                      wrap: true,
                      collapse: 'compact',
                      overflow: 'none',
                      items: [
                        { type: 'TextField', props: { id: 'textfield-1', placeholder: '搜索模板', size: 'md' } },
                        { type: 'Switch', props: { id: 'switch-1', checked: true, size: 'md' } },
                      ],
                    },
                  },
                  {
                    type: 'Grid',
                    props: {
                      id: 'grid-1',
                      gap: '3',
                      minItem: 160,
                      cols: 0,
                      items: [
                        {
                          type: 'Card',
                          props: {
                            id: 'card-1',
                            variant: 'raised',
                            items: [
                              { type: 'Text', props: { id: 'text-2', label: '访问', variant: 'caption', tone: 'muted' } },
                              { type: 'Text', props: { id: 'text-3', label: '1,204 次本周', variant: 'title', tone: 'default' } },
                            ],
                          },
                        },
                        {
                          type: 'Card',
                          props: {
                            id: 'card-2',
                            variant: 'raised',
                            items: [
                              { type: 'Text', props: { id: 'text-4', label: '收藏', variant: 'caption', tone: 'muted' } },
                              { type: 'Text', props: { id: 'text-5', label: '86 人', variant: 'title', tone: 'default' } },
                            ],
                          },
                        },
                        {
                          type: 'Card',
                          props: {
                            id: 'card-3',
                            variant: 'raised',
                            items: [
                              { type: 'Text', props: { id: 'text-6', label: '评论', variant: 'caption', tone: 'muted' } },
                              { type: 'Text', props: { id: 'text-7', label: '12 条待回复', variant: 'title', tone: 'default' } },
                            ],
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    ],
  };
}

function mockRenderJsx(items: DesignBoardItem[], depth = 2): string {
  const pad = '  '.repeat(depth);
  return items
    .map((item) => {
      const children = Array.isArray(item.props.items)
        ? (item.props.items as DesignBoardItem[])
        : [];
      const attrs = Object.entries(item.props)
        .filter(([k]) => !['id', 'items', 'aside', 'label', 'text'].includes(k))
        .map(([k, v]) =>
          typeof v === 'boolean'
            ? v
              ? ` ${k}`
              : ` ${k}={false}`
            : typeof v === 'number'
              ? ` ${k}={${v}}`
              : ` ${k}="${String(v)}"`,
        )
        .join('');
      const label = item.props.label ?? item.props.text;
      if (children.length > 0) {
        return `${pad}<${item.type}${attrs}>\n${mockRenderJsx(children, depth + 1)}\n${pad}</${item.type}>`;
      }
      if (label !== undefined) {
        return `${pad}<${item.type}${attrs}>${String(label)}</${item.type}>`;
      }
      return `${pad}<${item.type}${attrs} />`;
    })
    .join('\n');
}

function makeCheckResult(spec: DesignSpec, designs: DesignData[], activeId: string): DesignCheckResult {
  const designVals = designs.map((d) => {
    const fails = checkDesignContrast(spec, d).filter((c) => !c.ok);
    const hardFails = fails.filter((c) => c.level !== 'warn');
    const warnings = fails
      .filter((c) => c.level === 'warn')
      .map((c) => `[${c.mode}] ${c.fg}/${c.bg} 对比度 ${c.ratio.toFixed(1)} < ${c.min}`);
    return {
      id: d.id,
      file: `design/designs/${d.id}.json`,
      ok: hardFails.length === 0,
      errors: [],
      warnings,
      contrastFails: hardFails.map((f) => ({
        fg: f.fg,
        bg: f.bg,
        mode: f.mode,
        ratio: f.ratio,
        min: f.min,
      })),
    };
  });
  const total = Object.values(MOCK_LINT_BY_FILE).reduce((a, b) => a + b, 0);
  return {
    validate: {
      ok: designVals.every((v) => v.ok),
      spec: 'design/ui-spec.json',
      active: activeId,
      errors: [],
      designs: designVals,
    },
    lint: {
      total,
      files: Object.keys(MOCK_LINT_BY_FILE).length,
      byRule: { 'no-raw-color': 180, 'fs-on-scale': 124, 'radius-on-scale': 124 },
      byFile: { ...MOCK_LINT_BY_FILE },
      issues: [
        { file: 'web/src/ui/sidebar/Sidebar.css', line: 132, rule: 'no-raw-color', msg: 'color: 写死颜色 #ff8c42', fix: '改用 var(--new-chat)' },
        { file: 'web/src/ui/context/ContextPanel.css', line: 88, rule: 'fs-on-scale', msg: '字号 11.5px 不在阶梯内', fix: '改用 var(--fs-2xs)' },
        { file: 'web/src/ui/tailnet/TailnetPanel.css', line: 24, rule: 'radius-on-scale', msg: '圆角 16px 不在阶梯内', fix: '改用 var(--r-lg)' },
      ],
      baseline: { file: 'design/baseline.json', ok: true, increased: [], decreased: 120 },
      baselineTotal: 548,
    },
  };
}

export default function DesignSystemDevPage() {
  const q = new URLSearchParams(location.search);
  const view = q.get('view') === 'editor' ? 'editor' : 'pop';
  const tab = q.get('tab') === 'board' ? 'board' : 'gallery';
  const theme = q.get('theme') === 'light' ? 'light' : 'dark';
  const cmp = q.get('cmp') === '1';
  const tryId = q.get('try');

  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const spec = specJson as unknown as DesignSpec;
    let designs = loadInitialDesigns();
    let activeId = designs.some((d) => d.id === 'stone') ? 'stone' : (designs[0]?.id ?? 'stone');

    const orig = {
      designOverview: api.designOverview,
      designPut: api.designPut,
      designDelete: api.designDelete,
      designApply: api.designApply,
      designCheck: api.designCheck,
      designInit: api.designInit,
      designBoards: api.designBoards,
      designBoardGet: api.designBoardGet,
      designBoardPut: api.designBoardPut,
      designBoardDelete: api.designBoardDelete,
      designCodegen: api.designCodegen,
    };

    const boardStore = new Map<string, DesignBoardFile>([
      [
        'publish-settings',
        {
          id: 'publish-settings',
          name: '发布设置页',
          data: makeDemoBoardData(),
          updatedAt: new Date().toISOString(),
        },
      ],
    ]);

    api.designOverview = async (): Promise<DesignOverview> => ({
      root: 'F:/Cosyee',
      exists: true,
      activeId,
      spec,
      designs: designs.map((d) => JSON.parse(JSON.stringify(d)) as DesignData),
      tokensOut: 'web/src/styles/tokens.css',
    });

    api.designPut = async (_session, id, design): Promise<DesignPutResult> => {
      const copy = JSON.parse(JSON.stringify({ ...design, id })) as DesignData;
      const idx = designs.findIndex((d) => d.id === id);
      if (idx >= 0) designs[idx] = copy;
      else designs = [...designs, copy];
      const fails = checkDesignContrast(spec, copy).filter((c) => !c.ok);
      const hard = fails.filter((c) => c.level !== 'warn');
      return {
        design: copy,
        validation: {
          id,
          file: `design/designs/${id}.json`,
          ok: hard.length === 0,
          errors: [],
          warnings: fails
            .filter((c) => c.level === 'warn')
            .map((c) => `[${c.mode}] ${c.fg}/${c.bg} 对比度 ${c.ratio.toFixed(1)} < ${c.min}`),
          contrastFails: hard.map((f) => ({
            fg: f.fg,
            bg: f.bg,
            mode: f.mode,
            ratio: f.ratio,
            min: f.min,
          })),
        },
      };
    };

    api.designDelete = async (_session, id) => {
      designs = designs.filter((d) => d.id !== id);
      return { ok: true };
    };

    api.designApply = async (_session, id): Promise<DesignApplyResult> => {
      const prevId = activeId;
      activeId = id;
      return {
        activeId,
        prevId,
        files: [{ path: 'web/src/styles/tokens.css', changed: true }],
      };
    };

    api.designCheck = async () => makeCheckResult(spec, designs, activeId);
    api.designInit = async () => api.designOverview('');

    api.designBoards = async (): Promise<DesignBoardList> => ({
      boards: Array.from(boardStore.values()).map((b) => ({
        id: b.id,
        name: b.name,
        updatedAt: b.updatedAt,
        nodes: b.data.content.length,
      })),
    });

    api.designBoardGet = async (_session, id): Promise<DesignBoardFile> => {
      const found = boardStore.get(id);
      if (!found) throw new Error(`画板不存在：${id}`);
      return JSON.parse(JSON.stringify(found)) as DesignBoardFile;
    };

    api.designBoardPut = async (_session, id, body): Promise<DesignBoardPutResult> => {
      const prev = boardStore.get(id);
      const next: DesignBoardFile = {
        id,
        name: body.name ?? prev?.name ?? id,
        data: JSON.parse(JSON.stringify(body.data)) as DesignBoardData,
        updatedAt: new Date().toISOString(),
      };
      boardStore.set(id, next);
      return { ok: true, file: `design/boards/${id}.json`, errors: [] };
    };

    api.designBoardDelete = async (_session, id) => {
      boardStore.delete(id);
      return { ok: true as const };
    };

    api.designCodegen = async (_session, body): Promise<DesignCodegenResult> => {
      const targetData =
        body.data ?? (body.id ? boardStore.get(body.id)?.data : undefined) ?? makeDemoBoardData();
      const bodyJsx = mockRenderJsx(targetData.content ?? []);
      const code = [
        `import { Surface, Stack, Row, Grid, Card, Text, Button, TextField, Switch } from '@/ui/kit';`,
        '',
        `export default function BoardPage() {`,
        `  return (`,
        bodyJsx,
        `  );`,
        `}`,
      ].join('\n');
      return {
        code,
        components: ['Surface', 'Stack', 'Row', 'Grid', 'Card', 'Text', 'Button', 'TextField', 'Switch'],
        errors: [],
        lint: { total: 0, issues: [] },
      };
    };

    setReady(true);
    return () => {
      api.designOverview = orig.designOverview;
      api.designPut = orig.designPut;
      api.designDelete = orig.designDelete;
      api.designApply = orig.designApply;
      api.designCheck = orig.designCheck;
      api.designInit = orig.designInit;
      api.designBoards = orig.designBoards;
      api.designBoardGet = orig.designBoardGet;
      api.designBoardPut = orig.designBoardPut;
      api.designBoardDelete = orig.designBoardDelete;
      api.designCodegen = orig.designCodegen;
    };
  }, []);

  return (
    <div className="ui-split" data-dev-design-canvas="">
      <aside className="ui-split__side ui-surface">
        <div className="ui-stack">
          <Chip size="sm" selected>
            <StatusDot tone="ok" />
            Cosyee 设计系统
          </Chip>
          <Chip size="sm">会话列表项 A</Chip>
          <Chip size="sm">会话列表项 B</Chip>
        </div>
      </aside>
      <main className="ui-split__main ui-surface">
        <div className="ui-stack">
          <Card variant="raised">
            <div className="ui-row">
              <Chip size="sm">
                <StatusDot tone="ok" />
                运行中
              </Chip>
              <span className="ui-spacer" />
              <Button size="sm" variant="neutral">
                停止
              </Button>
              <Button size="sm" variant="primary">
                发送
              </Button>
            </div>
          </Card>
        </div>
      </main>
      {ready && (
        <DesignSystemPanel
          open
          onClose={() => {}}
          sessionId="dev-session"
          cwd="F:/Cosyee"
          initialView={view}
          initialCmp={cmp}
          initialTab={tab}
          initialTryId={tryId}
          disableOutsideClose
        />
      )}
    </div>
  );
}
