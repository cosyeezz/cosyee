import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CdpConn } from './cdpConn.js';
import { viewTabViaCdp, VIEW_MAX_CHARS } from './tabView.js';

describe('tabs view 的临时 CDP 附着', () => {
  it.each(['text', 'snapshot', 'screenshot', 'error'] as const)('%s 读取结束后立即分离', async (mode) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-view-test-'));
    const filename = path.join(dir, 'image.png');
    const send = vi.fn(async (method: string) => {
      switch (method) {
        case 'Target.attachToTarget': return { sessionId: 'read-only' };
        case 'Target.detachFromTarget': return {};
        case 'Runtime.evaluate':
          if (mode === 'error') throw new Error('页签已关闭');
          return { result: { value: { url: 'https://example.test', title: 'Test', text: 'x'.repeat(VIEW_MAX_CHARS + 100) } } };
        case 'Accessibility.getFullAXTree': return { nodes: [{ nodeId: '1', role: { value: 'button' }, name: { value: 'Click' } }] };
        case 'Page.captureScreenshot': return { data: Buffer.from('png').toString('base64') };
        default: throw new Error(method);
      }
    });
    try {
      const view = viewTabViaCdp({ send } as unknown as CdpConn, 'target', mode === 'error' ? 'text' : mode, filename);
      if (mode === 'error') await expect(view).rejects.toThrow('页签已关闭');
      else if (mode === 'text') {
        await expect(view).resolves.toMatchObject({ truncated: true, totalChars: VIEW_MAX_CHARS + 100 });
        const result = await view;
        expect(result.mode !== 'screenshot' && result.content).toContain('已截断');
      } else if (mode === 'snapshot') await expect(view).resolves.toMatchObject({ content: '- button "Click"' });
      else {
        await expect(view).resolves.toMatchObject({ path: filename, bytes: 3 });
        expect(fs.readFileSync(filename, 'utf8')).toBe('png');
      }
      expect(send).toHaveBeenNthCalledWith(1, 'Target.attachToTarget', { targetId: 'target', flatten: true });
      expect(send).toHaveBeenLastCalledWith('Target.detachFromTarget', { sessionId: 'read-only' });
    } finally {
      fs.rmSync(filename, { force: true });
      fs.rmdirSync(dir);
    }
  });
});
