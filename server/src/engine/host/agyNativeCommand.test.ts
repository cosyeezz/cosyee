import { win32 as path } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { agyNativeCommand } from './windowsCli.js';

interface FakeEntry {
  text?: string;
  real?: string;
  directory?: boolean;
  denied?: boolean;
  size?: number;
}

const entries = new Map<string, FakeEntry>();
const accessed: string[] = [];

function getEntry(file: string): FakeEntry {
  const item = entries.get(file);
  if (!item) throw Object.assign(new Error('ENOENT: ' + file), { code: 'ENOENT' });
  return item;
}

vi.mock('node:fs', () => ({
  lstatSync(file: string) {
    accessed.push(file);
    const item = getEntry(file);
    if (item.denied) throw Object.assign(new Error('EACCES: ' + file), { code: 'EACCES' });
    return {
      isFile: () => !item.directory,
      size: item.size ?? Buffer.byteLength(item.text ?? ''),
    };
  },
  realpathSync(file: string) {
    const item = getEntry(file);
    return item.real ?? file;
  },
  readFileSync(file: string) {
    const item = getEntry(file);
    if (item.denied) throw Object.assign(new Error('EACCES: ' + file), { code: 'EACCES' });
    return item.text ?? '';
  },
}));

const dir = 'X:\\Agy 工具';
const nativeExe = path.join(dir, 'agy.exe');
const unsupported = { code: 'UNSUPPORTED' };
const unavailable = { code: 'ENGINE_UNAVAILABLE' };
const invalidArg = { code: 'INVALID_ARGUMENT' };

beforeEach(() => {
  entries.clear();
  accessed.length = 0;
});

describe('agyNativeCommand 同步入口解析', () => {
  it('非脚本后缀原样返回且不访问文件系统', () => {
    for (const input of [nativeExe, 'agy', '/usr/local/bin/agy', 'C:\\bin\\agy.com']) {
      expect(agyNativeCommand(input)).toBe(input);
    }
    expect(accessed).toEqual([]);
  });

  it('合法 agy.cmd / agy.bat 样板解析为同目录 agy.exe，并归一化盘符与斜杠', () => {
    entries.set(nativeExe, {});
    const templates = [
      '@echo off\r\n"%~dp0agy.exe" %*',
      '@echo off\n@"%~dp0agy.exe" %*',
      '"%~dp0agy.exe" %*',
      '  @ECHO OFF\r\n@"%~dp0AGY.EXE" %*  ',
    ];
    for (const ext of ['cmd', 'bat', 'CMD', 'BAT']) {
      const shim = path.join(dir, 'agy.' + ext);
      for (const text of templates) {
        entries.set(shim, { text });
        expect(agyNativeCommand(shim.replace(/^X:/, 'x:').replace(/\\/g, '/'))).toBe(nativeExe);
      }
    }
  });

  it('拒绝相对路径、UNC 路径和非法文件名', () => {
    for (const bad of ['agy.cmd', '.\\agy.cmd', '\\\\server\\share\\agy.cmd', 'X:\\dir\\con\\agy.cmd']) {
      expect(() => agyNativeCommand(bad)).toThrowError(expect.objectContaining(invalidArg));
    }
    expect(accessed).toEqual([]);
  });

  it('拒绝 .ps1 和非 agy 命名的批处理文件', () => {
    for (const name of ['agy.ps1', 'other.cmd', 'agy2.bat', 'agy-cli.cmd']) {
      const file = path.join(dir, name);
      entries.set(file, { text: '"%~dp0agy.exe" %*' });
      expect(() => agyNativeCommand(file)).toThrowError(expect.objectContaining(unsupported));
    }
    expect(accessed).toEqual([]);
  });

  it('拒绝非固定转发样板的垫片内容', () => {
    entries.set(nativeExe, {});
    const shim = path.join(dir, 'agy.cmd');
    for (const bad of [
      '',
      'echo bad',
      '@echo off\r\n"%~dp0agy.exe" %* & calc',
      '@echo off\r\n"%~dp0..\\agy.exe" %*',
      '@echo off\r\n"C:\\elsewhere\\agy.exe" %*',
    ]) {
      entries.set(shim, { text: bad });
      expect(() => agyNativeCommand(shim)).toThrowError(expect.objectContaining(unsupported));
    }
  });

  it('拒绝目录、超长垫片（>1024B）或经过符号链接重定向的垫片/目标程序', () => {
    const shim = path.join(dir, 'agy.cmd');
    const validText = '@echo off\r\n"%~dp0agy.exe" %*';

    entries.set(nativeExe, {});
    entries.set(shim, { directory: true, text: validText });
    expect(() => agyNativeCommand(shim)).toThrowError(expect.objectContaining(unsupported));

    entries.set(shim, { text: validText, size: 1025 });
    expect(() => agyNativeCommand(shim)).toThrowError(expect.objectContaining(unsupported));

    entries.set(shim, { text: validText, real: path.join(dir, 'real.cmd') });
    expect(() => agyNativeCommand(shim)).toThrowError(expect.objectContaining(unsupported));

    entries.set(shim, { text: validText });
    entries.set(nativeExe, { directory: true });
    expect(() => agyNativeCommand(shim)).toThrowError(expect.objectContaining(unsupported));

    entries.set(nativeExe, { real: path.join(dir, 'other.exe') });
    expect(() => agyNativeCommand(shim)).toThrowError(expect.objectContaining(unsupported));
  });

  it('垫片缺失、权限拒绝或同目录缺少 agy.exe 时报 ENGINE_UNAVAILABLE', () => {
    const shim = path.join(dir, 'agy.cmd');
    expect(() => agyNativeCommand(shim)).toThrowError(expect.objectContaining(unavailable));

    entries.set(shim, { text: '"%~dp0agy.exe" %*', denied: true });
    expect(() => agyNativeCommand(shim)).toThrowError(expect.objectContaining(unavailable));

    entries.set(shim, { text: '"%~dp0agy.exe" %*' });
    expect(() => agyNativeCommand(shim)).toThrowError(expect.objectContaining(unavailable));
  });
});
