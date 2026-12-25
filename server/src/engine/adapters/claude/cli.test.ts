import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { resolveCli } from './cli.js';

it('桌面打包版 execPath 为 Cosyee.exe 时，Windows npm 入口使用 PATH 中的 node.exe', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cosyee-claude-cli-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const binDir = path.join(root, 'bin');
  const pkgDir = path.join(binDir, 'node_modules', '@anthropic-ai', 'claude-code');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(path.join(binDir, 'claude.cmd'), '@echo off\n');
  const cliJs = path.join(pkgDir, 'cli.js');
  writeFileSync(cliJs, '// entry\n');
  const fakeNode = path.join(binDir, 'node.exe');
  writeFileSync(fakeNode, '');

  const origExecPath = process.execPath;
  const origPath = process.env.PATH;
  const origPathWin = process.env.Path;
  const origOverride = process.env.COSYEE_CLAUDE;
  Object.defineProperty(process, 'execPath', { value: 'C:\\Program Files\\Cosyee\\Cosyee.exe', configurable: true });
  delete process.env.COSYEE_CLAUDE;
  process.env.PATH = binDir;
  if ('Path' in process.env) process.env.Path = binDir;
  try {
    const resolved = await resolveCli('win32');
    expect(resolved).toEqual({ command: fakeNode, args: [cliJs] });
  } finally {
    Object.defineProperty(process, 'execPath', { value: origExecPath, configurable: true });
    if (origPath === undefined) delete process.env.PATH; else process.env.PATH = origPath;
    if (origPathWin === undefined) delete process.env.Path; else process.env.Path = origPathWin;
    if (origOverride === undefined) delete process.env.COSYEE_CLAUDE; else process.env.COSYEE_CLAUDE = origOverride;
  }
});
