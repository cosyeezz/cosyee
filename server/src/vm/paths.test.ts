import { describe, expect, it } from 'vitest';
import { drvfs } from './paths.ts';

describe('drvfs 路径映射', () => {
  it('把本地盘的绝对路径映射到 /mnt/<drive> 并往返一致', () => {
    expect(drvfs.toGuest('F:\\Cosyee-engine\\docs')).toBe('/mnt/f/Cosyee-engine/docs');
    expect(drvfs.toGuest('c:/Users/example/file.txt')).toBe('/mnt/c/Users/example/file.txt');
    expect(drvfs.toGuest('D:/a/b/')).toBe('/mnt/d/a/b');
    expect(drvfs.toHost('/mnt/f/Cosyee-engine/docs')).toBe('F:\\Cosyee-engine\\docs');
    expect(drvfs.toHost('/mnt/c/a/b c/文件.txt')).toBe('C:\\a\\b c\\文件.txt');
    expect(drvfs.toHost(drvfs.toGuest('F:\\Cosyee-engine\\a b'))).toBe('F:\\Cosyee-engine\\a b');
  });

  it('拒绝相对路径、UNC、非本地盘和非法片段', () => {
    for (const bad of ['', 'foo\\bar', '/foo/bar', '\\\\server\\share\\x', 'C:', 'C:relative',
      'C:\\a\\..\\b', 'C:\\a\\\\b', 'C:\\a\\.', 'C:\\a\\b.', 'C:\\a\\b ', 'C:\\a\\<x>', 'C:\\a\\b|c',
      'C:\\a\\b?c', 'C:\\a\\b*c', 'C:\\a\\"b', 'C:\\a\\b\x01c', 'C:\\CON', 'C:\\a\\con.txt',
      'C:\\a\\NUL', 'C:\\a\\com1', 'C:\\a\\lpt9.log']) {
      expect(() => drvfs.toGuest(bad), bad).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
  });

  it('toHost 对非盘符路径返回 null', () => {
    for (const bad of ['/mnt/', '/mnt/f', '/mnt/ff/a', '/mnt/f/a/../b', '/mnt/f/a\\\\b', '/home/self/a',
      '/mnt/f/a/con', '/mnt/f/a/b.', '/mnt/f/a\\b', '/mnt/f/\\x', '/mnt/f/a//b']) {
      expect(drvfs.toHost(bad), bad).toBeNull();
    }
  });
});
