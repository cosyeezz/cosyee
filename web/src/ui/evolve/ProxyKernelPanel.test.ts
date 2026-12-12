import { describe, expect, it } from 'vitest';
import { delayTone, isProxyKernelView, splitImportInput } from './ProxyKernelPanel';

describe('ProxyKernelPanel helpers', () => {
  it('treats a single http(s) line as subscription url, everything else as content', () => {
    expect(splitImportInput('  https://sub.example.com/a?token=1 ')).toEqual({ url: 'https://sub.example.com/a?token=1' });
    expect(splitImportInput('vless://x@h:443#a\nvmess://abc')).toEqual({ content: 'vless://x@h:443#a\nvmess://abc' });
    expect(splitImportInput('https://a.example.com\nhttps://b.example.com')).toMatchObject({ content: expect.any(String) });
    expect(splitImportInput('proxies:\n  - name: a')).toMatchObject({ content: expect.any(String) });
    expect(splitImportInput('   ')).toBeNull();
  });

  it('grades delay', () => {
    expect(delayTone(null)).toBeNull();
    expect(delayTone(120)).toBe('ok');
    expect(delayTone(500)).toBe('warn');
    expect(delayTone(1200)).toBe('danger');
  });

  it('guards the view shape', () => {
    expect(isProxyKernelView({ subscriptions: [], nodes: [], kernels: [] })).toBe(true);
    expect(isProxyKernelView({ subscriptions: [] })).toBe(false);
    expect(isProxyKernelView(null)).toBe(false);
  });
});
