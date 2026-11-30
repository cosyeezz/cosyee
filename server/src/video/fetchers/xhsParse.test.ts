import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseInitialState, parseXhsState } from './xhsParse.js';

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../shared/fixtures/video',
);

describe('小红书 __INITIAL_STATE__ 解析', () => {
  it('解析视频笔记 fixture，替换 undefined 字面量且不破坏字符串里的 undefined', () => {
    const html = fs.readFileSync(path.join(FIXTURES_DIR, 'xhs-video-state.html'), 'utf8');
    const state = parseInitialState(html);
    const note = parseXhsState(state, '65f000000000000000000001');
    expect(note).not.toBeNull();
    expect(note!.id).toBe('65f000000000000000000001');
    expect(note!.type).toBe('video');
    expect(note!.title).toBe('手冲咖啡入门演示');
    expect(note!.desc).toBe('包含水温与注水节奏，字符串里的 undefined 不应被替换');
    expect(note!.author).toBe('示例咖啡师');
    expect(note!.durationSec).toBe(68);
    expect(note!.videoUrl).toBe('https://example.invalid/xhs/video_h264.mp4');
    expect(note!.videoUrls).toEqual([
      'https://example.invalid/xhs/video_h264.mp4',
      'https://example.invalid/xhs/video_h264_bak.mp4',
      'https://example.invalid/xhs/video_h265.mp4',
    ]);
    expect(note!.cover).toBe('https://example.invalid/xhs/video_cover.jpg');
  });

  it('解析图文笔记 fixture（包含 urlDefault 与 infoList 回退）', () => {
    const html = fs.readFileSync(path.join(FIXTURES_DIR, 'xhs-normal-state.html'), 'utf8');
    const state = parseInitialState(html);
    const note = parseXhsState(state);
    expect(note).not.toBeNull();
    expect(note!.id).toBe('65f000000000000000000002');
    expect(note!.type).toBe('normal');
    expect(note!.title).toBe('书桌整理清单');
    expect(note!.author).toBe('示例收纳师');
    expect(note!.videoUrl).toBeUndefined();
    expect(note!.images).toEqual([
      'https://example.invalid/xhs/p1.jpg',
      'https://example.invalid/xhs/p2_dft.jpg',
      'https://example.invalid/xhs/p3.jpg',
    ]);
  });
});
