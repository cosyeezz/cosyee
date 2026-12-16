import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DesignData, DesignSpec } from '@cosyee/shared';
import specJson from '../../../../design/ui-spec.json';
import stoneJson from '../../../../design/designs/stone.json';
import {
  canTryOnDesign,
  checkDesignContrast,
  designCss,
  designVars,
  groupLintByModule,
  slugifyDesignId,
} from './tokens';

describe('designSystem/tokens', () => {
  it('designCss(spec, stone) 与 tokens.css 的 @spec-gen 生成段逐字一致', () => {
    const tokensPath = path.resolve(__dirname, '../../styles/tokens.css');
    const raw = fs.readFileSync(tokensPath, 'utf8').replace(/\r\n/g, '\n');
    const startMark = '/* @spec-gen:start */';
    const endMark = '/* @spec-gen:end */';
    const startIdx = raw.indexOf(startMark);
    const endIdx = raw.indexOf(endMark);
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(endIdx).toBeGreaterThan(startIdx);

    const inner = raw.slice(startIdx + startMark.length, endIdx).trim();
    // 去掉首行由 spec gen 写入的中文注释
    const firstNewline = inner.indexOf('\n');
    const expected = inner.slice(firstNewline + 1);

    const actual = designCss(
      specJson as unknown as DesignSpec,
      stoneJson as unknown as DesignData,
    );
    expect(actual).toBe(expected);
  });

  it('designVars 合并 root 块与指定深浅模式块', () => {
    const darkVars = designVars(
      specJson as unknown as DesignSpec,
      stoneJson as unknown as DesignData,
      'dark',
    );
    expect(darkVars['--bg']).toBe('#1b1916');
    expect(darkVars['--fs-md']).toBe('14px');
    expect(darkVars['--ui-btn-md-radius']).toBe('var(--r-pill)');
    expect(darkVars.colorScheme).toBe('dark');

    const lightVars = designVars(
      specJson as unknown as DesignSpec,
      stoneJson as unknown as DesignData,
      'light',
    );
    expect(lightVars['--bg']).toBe('#fcfcfb');
    expect(lightVars.colorScheme).toBe('light');
  });

  it('canTryOnDesign 仅在覆盖全部核心角色时返回 true', () => {
    expect(canTryOnDesign(stoneJson as unknown as DesignData)).toBe(true);
    expect(
      canTryOnDesign({
        id: 'partial',
        palette: { dark: { bg: '#000' }, light: { bg: '#fff' } },
      }),
    ).toBe(false);
  });

  it('checkDesignContrast 按规范规则计算深浅对比度', () => {
    const checks = checkDesignContrast(
      specJson as unknown as DesignSpec,
      stoneJson as unknown as DesignData,
    );
    expect(checks.length).toBeGreaterThan(0);
    const hardFails = checks.filter((c) => !c.ok && c.level !== 'warn');
    expect(hardFails).toHaveLength(0);
  });

  it('groupLintByModule 按 web/src/ui/<模块>/ 归组并取前 3 + 其他', () => {
    const buckets = groupLintByModule({
      'web/src/ui/sidebar/Sidebar.css': 10,
      'web/src/ui/context/ContextPanel.css': 8,
      'web/src/ui/tailnet/TailnetPanel.css': 6,
      'web/src/ui/flow/MessageRow.css': 4,
      'web/src/ui/composer/Composer.css': 2,
    });
    expect(buckets.map((b) => [b.key, b.count])).toEqual([
      ['sidebar', 10],
      ['context', 8],
      ['tailnet', 6],
      ['other', 6],
    ]);
  });

  it('slugifyDesignId 生成安全且不冲突的 id', () => {
    expect(slugifyDesignId('Ocean Mist', ['stone'])).toBe('ocean-mist');
    expect(slugifyDesignId('stone', ['stone', 'stone-2'])).toBe('stone-3');
  });
});
