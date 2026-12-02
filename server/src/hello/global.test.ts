import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setUserAssetsRoot } from '../evolve/userAssets.js';
import { globalInjectionFile, parseGlobalInjection, readGlobalInjection } from './global.js';

describe('hello/global', () => {
  const tmpDirs: string[] = [];

  const mkAssets = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'global-inj-'));
    tmpDirs.push(dir);
    setUserAssetsRoot(dir);
    return dir;
  };

  afterEach(() => {
    setUserAssetsRoot(null);
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('未设置 userAssetsRoot 或文件不存在时返回空串与 null 路径', () => {
    setUserAssetsRoot(null);
    expect(globalInjectionFile()).toBeNull();
    expect(readGlobalInjection('main')).toBe('');
    expect(readGlobalInjection('sub')).toBe('');

    const root = mkAssets();
    expect(globalInjectionFile()).toBe(path.join(root, 'hello', 'global.md'));
    expect(readGlobalInjection('main')).toBe('');
    expect(readGlobalInjection('sub')).toBe('');
  });

  it('按 [主] / [子] / [主子] 过滤并去掉标题与标签，支持 CRLF', () => {
    const root = mkAssets();
    fs.mkdirSync(path.join(root, 'hello'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'hello', 'global.md'),
      [
        '## 偏好',
        '- [主子] 中文回复，简洁',
        '- [主] 只给主会话看',
        '## 经验',
        '- [子] 只给子代理看',
        '- 没有标签的普通行会被忽略',
        '## 环境',
        '- [主] Windows PowerShell 环境',
        '- [子主] 顺序颠倒也识别',
        '- [主]   ',
      ].join('\r\n'),
      'utf8',
    );

    expect(readGlobalInjection('main')).toBe(
      '用户全局偏好：\n- 中文回复，简洁\n- 只给主会话看\n- Windows PowerShell 环境\n- 顺序颠倒也识别',
    );
    expect(readGlobalInjection('sub')).toBe(
      '用户全局偏好：\n- 中文回复，简洁\n- 只给子代理看\n- 顺序颠倒也识别',
    );
  });

  it('只有空标题或无对应标签条目时返回空串', () => {
    expect(parseGlobalInjection('## 偏好\n## 经验\n## 环境\n', 'main')).toBe('');
    expect(parseGlobalInjection('## 偏好\n- [主] 仅主\n', 'sub')).toBe('');
    expect(parseGlobalInjection('## 偏好\n- [子] 仅子\n', 'main')).toBe('');
  });
});
