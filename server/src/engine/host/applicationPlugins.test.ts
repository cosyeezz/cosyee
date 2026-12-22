import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ApplicationPlugins } from './applicationPlugins.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cosyee-plugins-'));
  const bin = vi.fn<() => string|null>(() => null);
  const render = vi.fn((_incomplete: () => void) => {
    mkdirSync(join(root, 'skills'), { recursive: true });
    return root;
  });
  return { root, render, bin, plugin: new ApplicationPlugins(bin, render) };
}

it('reuses one rendering per service, but refreshes after asset edits or a browser binary change', () => {
  const a = fixture(), b = fixture();
  for (let i=0; i<6; i++) expect(a.plugin.directory()).toBe(a.root);
  expect(a.render).toHaveBeenCalledTimes(1);
  expect(b.plugin.directory()).toBe(b.root);
  expect(b.root).not.toBe(a.root);
  a.plugin.directory(true);
  a.plugin.directory();
  expect(a.render).toHaveBeenCalledTimes(2);
  a.bin.mockReturnValue('installed');
  a.plugin.directory();
  a.plugin.directory();
  expect(a.render).toHaveBeenCalledTimes(3);
  a.plugin.invalidate();
  a.plugin.directory();
  expect(a.render).toHaveBeenCalledTimes(4);
  expect(b.render).toHaveBeenCalledTimes(1);
});

it('prepares files locally without a browser update check and refreshes on first use after a bin change', () => {
  const { root, render, bin } = fixture();
  const check = vi.fn();
  const plugin = new ApplicationPlugins(bin, render, check);
  plugin.prepare();
  plugin.prepare();
  expect(check).not.toHaveBeenCalled();
  expect(render).toHaveBeenCalledTimes(1);
  expect(plugin.directory()).toBe(root);
  expect(render).toHaveBeenCalledTimes(1);
  expect(check).toHaveBeenCalledTimes(1);
  bin.mockReturnValue('updated');
  expect(plugin.directory()).toBe(root);
  expect(render).toHaveBeenCalledTimes(2);
  expect(check).toHaveBeenCalledTimes(2);
});

it('retries incomplete startup preparation on first use', () => {
  const { root, render, bin } = fixture();
  const check = vi.fn();
  const plugin = new ApplicationPlugins(bin, render, check);
  render.mockImplementationOnce(incomplete => { incomplete(); return root; });
  plugin.prepare();
  expect(check).not.toHaveBeenCalled();
  expect(plugin.directory()).toBe(root);
  expect(render).toHaveBeenCalledTimes(2);
  expect(check).toHaveBeenCalledTimes(1);
});

it('keeps a partial result usable without marking the failed refresh as complete', () => {
  const { plugin, root, render } = fixture();
  plugin.directory();
  render.mockImplementationOnce(incomplete => { incomplete(); return root; });
  expect(plugin.directory(true)).toBe(root);
  expect(plugin.directory()).toBe(root);
  expect(render).toHaveBeenCalledTimes(3);
  render.mockImplementationOnce(() => { throw new Error('write failure'); });
  expect(() => plugin.directory(true)).toThrow('write failure');
  expect(plugin.directory()).toBe(root);
  expect(render).toHaveBeenCalledTimes(5);
});
