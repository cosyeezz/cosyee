import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type IndexDoc, mergeShortSegments, renderIndex, TRANSCRIPT_MAX_CHARS, writeIndex } from './indexDoc.js';

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

describe('indexDoc', () => {
  it('生成完整 index.md 且不含品牌名（仅保留 cosyee-video 命令）', () => {
    const doc: IndexDoc = {
      source: 'https://example.com/watch?v=abc',
      platform: 'youtube',
      key: 'youtube:abc',
      title: '演示视频',
      author: '测试作者',
      publishedAt: '2026-11-01',
      duration: 125,
      width: 1920,
      height: 1080,
      description: '这是一个示例简介。',
      aiSummary: '全片介绍了基础流程。',
      outline: [
        { time: 0, title: '开场', summary: '背景说明' },
        { time: 65, title: '实操演示' },
      ],
      transcriptSource: 'platform_sub',
      segments: [
        { start: 0, end: 1.5, text: '大家好' },
        { start: 2, end: 3.5, text: '欢迎来到演示' },
        { start: 83, end: 88, text: '这里是重点内容' },
      ],
      sheets: [
        {
          path: '/cache/sheets/sheet-01.jpg',
          frames: [
            { time: 0, cell: 1 },
            { time: 12, cell: 2 },
          ],
        },
      ],
      images: ['/cache/images/01.jpg'],
      videoPath: '/cache/video.mp4',
      note: '仅处理前 30 分钟',
    };

    const md = renderIndex(doc);
    expect(md).toContain('# 演示视频');
    expect(md).toContain('来源：https://example.com/watch?v=abc');
    expect(md).toContain('缓存键：`youtube:abc`');
    expect(md).toContain('时长：00:02:05');
    expect(md).toContain('分辨率：1920x1080');
    expect(md).toContain('仅处理前 30 分钟');
    expect(md).toContain('全片介绍了基础流程。');
    expect(md).toContain('[00:01:05] 实操演示');
    expect(md).toContain('sheet-01.jpg：1=00:00:00 2=00:00:12');
    expect(md).toContain('来源：平台字幕');
    // 相邻短段合并
    expect(md).toContain('[00:00:00] 大家好欢迎来到演示');
    expect(md).toContain('[00:01:23] 这里是重点内容');
    expect(md).toContain('cosyee-video frames youtube:abc --from HH:MM:SS --to HH:MM:SS');

    // 品牌词断言：去掉命令名 cosyee-video 后不得出现任何品牌名
    const withoutCmd = md.replace(/cosyee-video/g, '');
    expect(withoutCmd).not.toMatch(/cosyee|claude|gemini|antigravity/i);
  });

  it('超过 60k 字符时截断字幕并注明', () => {
    const segments = Array.from({ length: 1200 }, (_, i) => ({
      start: i * 10,
      end: i * 10 + 9,
      text: '甲'.repeat(80),
    }));
    const md = renderIndex({
      source: '/tmp/long.mp4',
      key: 'local:long',
      transcriptSource: 'local_stt',
      segments,
    });
    expect(md).toContain('来源：本地转写');
    expect(md).toContain('已截断');
    expect(md.length).toBeLessThan(TRANSCRIPT_MAX_CHARS + 5_000);
  });

  it('mergeShortSegments 英文相邻短段补空格', () => {
    const merged = mergeShortSegments([
      { start: 0, end: 1, text: 'hello' },
      { start: 1.5, end: 2.5, text: 'world' },
    ]);
    expect(merged).toEqual([{ start: 0, end: 2.5, text: 'hello world' }]);
  });

  it('writeIndex 原子写入文件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid-idx-'));
    tmpDirs.push(dir);
    const out = path.join(dir, 'nested', 'index.md');
    writeIndex(out, { source: '/a.mp4', key: 'local:a' });
    const content = fs.readFileSync(out, 'utf8');
    expect(content).toContain('local:a');
    expect(fs.readdirSync(path.dirname(out))).toEqual(['index.md']);
  });
});
