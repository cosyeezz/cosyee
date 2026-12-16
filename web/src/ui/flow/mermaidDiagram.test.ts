// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { renderDiagram } from './mermaidDiagram';

describe('renderDiagram', () => {
  afterEach(() => {
    expect(document.body.innerHTML).toBe('');
  });

  it.each([
    '---\nconfig:\n  theme: dark\n---\nflowchart LR\nA',
    '%%{init: {"securityLevel":"loose"}}%%',
    'A["<script>alert(1)</script>"]',
    'A["<img src=/track>"]',
    'A@{ img: "/track" }',
    'A["![image](/track)"]',
    'click A callback',
    'style A fill:url(/track)',
  ])('拒绝配置、脚本和外部资源 %s', async input => {
    await expect(renderDiagram('flowchart LR\n' + input, false)).rejects.toThrow('不支持');
  });

  it('语法失败后仍能并发生成独立的明暗图片', async () => {
    // jsdom 没有 SVG 排版引擎，只替代尺寸测量。
    Object.defineProperty(SVGElement.prototype, 'getBBox', {
      configurable: true, value: () => new DOMRect(0, 0, 120, 60),
    });
    Object.defineProperty(SVGElement.prototype, 'getComputedTextLength', { configurable: true, value: () => 40 });
    try {
      await expect(renderDiagram('flowchart TD\nA[', true)).rejects.toThrow();
      expect(document.body.innerHTML).toBe('');
      const text = 'flowchart TD\nsubgraph 外层\nsubgraph 内层\nA["第一行<br/>第二行"] --> B[完成]\nend\nend';
      const urls = await Promise.all([false, true].map(dark => renderDiagram(text, dark)));
      const colors = urls.map(url => {
        expect(url).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
        const svg = new DOMParser().parseFromString(decodeURIComponent(url.split(',')[1]), 'image/svg+xml');
        const root = svg.documentElement;
        expect(root.localName).toBe('svg');
        const box = root.getAttribute('viewBox')!.split(' ');
        expect(root.getAttribute('width')).toBe(box[2]);
        expect(root.getAttribute('height')).toBe(box[3]);
        expect(root.hasAttribute('style')).toBe(false);
        expect(svg.querySelector('foreignObject, script, image')).toBeNull();
        for (const label of ['外层', '内层', '第一行', '第二行']) {
          expect([...svg.querySelectorAll('tspan')].some(t => t.textContent === label)).toBe(true);
        }
        return svg.querySelector('style')?.textContent?.replaceAll(root.id, '');
      });
      expect(colors[0]).not.toEqual(colors[1]);
    } finally {
      Reflect.deleteProperty(SVGElement.prototype, 'getComputedTextLength');
      Reflect.deleteProperty(SVGElement.prototype, 'getBBox');
    }
  }, 15000);
});
