import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseDouyinDetail, parseDouyinSsr } from './douyinParse.js';

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../shared/fixtures/video',
);

describe('parseDouyinDetail', () => {
  it('从 detail fixture 选出 <=720p 且优先 h264 的视频流', () => {
    const json = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'douyin-detail.json'), 'utf8'));
    const item = parseDouyinDetail(json);
    expect(item).not.toBeNull();
    expect(item!.id).toBe('7310000000000000001');
    expect(item!.title).toBe('周末徒步记录 #户外 #风景');
    expect(item!.author).toBe('示例创作者');
    expect(item!.durationMs).toBe(45200);
    expect(item!.isImages).toBe(false);
    expect(item!.videoUrl).toBe('https://example.invalid/dy/720_h264.mp4');
    expect(item!.videoUrls).toEqual([
      'https://example.invalid/dy/720_h264.mp4',
      'https://example.invalid/dy/720_h264_backup.mp4',
    ]);
    expect(item!.cover).toBe('https://example.invalid/dy/cover.jpg');
  });

  it('无 bit_rate 时回退到 play_addr.url_list', () => {
    const item = parseDouyinDetail({
      aweme_detail: {
        aweme_id: '100',
        desc: '回退测试',
        author: { nickname: '作者' },
        create_time: 1700000000,
        duration: 5000,
        video: {
          play_addr: { url_list: ['https://example.invalid/fallback.mp4'] },
        },
      },
    });
    expect(item?.videoUrl).toBe('https://example.invalid/fallback.mp4');
  });
});

describe('parseDouyinSsr', () => {
  it('解析 RENDER_DATA 中的图集笔记', () => {
    const html = fs.readFileSync(path.join(FIXTURES_DIR, 'douyin-render-data.html'), 'utf8');
    const item = parseDouyinSsr(html);
    expect(item).not.toBeNull();
    expect(item!.id).toBe('7310000000000000002');
    expect(item!.title).toBe('SSR 图集示例');
    expect(item!.author).toBe('图集作者');
    expect(item!.isImages).toBe(true);
    expect(item!.images).toEqual([
      'https://example.invalid/dy/img1.jpg',
      'https://example.invalid/dy/img2.jpg',
    ]);
  });

  it('解析 window._ROUTER_DATA 中的视频信息', () => {
    const html = `<html><body><script>window._ROUTER_DATA = {"loaderData":{"video_(id)/page":{"videoInfoRes":{"item_list":[{"aweme_id":"7310000000000000003","desc":"Router视频","create_time":1701000200,"duration":12000,"author":{"nickname":"路由作者"},"video":{"play_addr":{"url_list":["https://example.invalid/dy/router.mp4"]}}}]}}}};</script></body></html>`;
    const item = parseDouyinSsr(html);
    expect(item?.id).toBe('7310000000000000003');
    expect(item?.videoUrl).toBe('https://example.invalid/dy/router.mp4');
    expect(item?.author).toBe('路由作者');
  });
});
