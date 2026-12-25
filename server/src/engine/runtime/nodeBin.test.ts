import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveNodeBin } from './nodeBin.js';

describe('resolveNodeBin', () => {
  it('当前进程就是 node 时直接返回 execPath', () => {
    expect(resolveNodeBin({
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      platform: 'win32',
      env: {},
      isFile: () => false,
    })).toBe('C:\\Program Files\\nodejs\\node.exe');

    expect(resolveNodeBin({
      execPath: 'C:\\tools\\NODE.EXE',
      platform: 'win32',
      env: {},
      isFile: () => false,
    })).toBe('C:\\tools\\NODE.EXE');

    expect(resolveNodeBin({
      execPath: '/usr/local/bin/node',
      platform: 'linux',
      env: {},
      isFile: () => false,
    })).toBe('/usr/local/bin/node');
  });

  it('当前进程不是 node（如桌面打包版 Cosyee.exe）时从 PATH 找绝对路径下的 node', () => {
    const winNode = path.win32.join('C:\\Program Files\\nodejs', 'node.exe');
    expect(resolveNodeBin({
      execPath: 'C:\\Program Files\\Cosyee\\Cosyee.exe',
      platform: 'win32',
      env: { Path: `relative\\bin;"C:\\Program Files\\nodejs";C:\\other` },
      isFile: p => p === winNode,
    })).toBe(winNode);

    const posixNode = path.posix.join('/opt/node/bin', 'node');
    expect(resolveNodeBin({
      execPath: '/Applications/Cosyee.app/Contents/MacOS/Cosyee',
      platform: 'darwin',
      env: { PATH: './local/bin:/usr/bin:/opt/node/bin' },
      isFile: p => p === posixNode,
    })).toBe(posixNode);
  });

  it('PATH 中找不到或只有相对路径目录时回退为 node', () => {
    expect(resolveNodeBin({
      execPath: 'C:\\Program Files\\Cosyee\\Cosyee.exe',
      platform: 'win32',
      env: { PATH: 'relative\\dir;C:\\empty' },
      isFile: p => p.startsWith('relative'),
    })).toBe('node');

    expect(resolveNodeBin({
      execPath: '/opt/cosyee/cosyee',
      platform: 'linux',
      env: {},
      isFile: () => true,
    })).toBe('node');
  });
});
