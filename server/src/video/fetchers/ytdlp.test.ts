import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildYtdlpArgs, parseFilteredTitle, parseYtdlpProgress, pickSubtitle } from './ytdlp.js';

const base = { url: 'https://www.youtube.com/watch?v=abc', outDir: '/tmp/x', ua: 'UA', maxSeconds: 3600, wantSubs: false };

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

describe('buildYtdlpArgs', () => {
  it('慢速、串行、不重试风控、限时长', () => {
    const a = buildYtdlpArgs({ ...base, proxy: null });
    expect(a).toContain('--no-playlist');
    expect(a).toContain('--ignore-config');
    expect(flag(a, '--extractor-retries')).toBe('0');
    expect(flag(a, '--concurrent-fragments')).toBe('1');
    expect(flag(a, '--sleep-requests')).toBe('2');
    expect(flag(a, '--match-filter')).toBe('!is_live & duration <= 3600');
    expect(flag(a, '--user-agent')).toBe('UA');
    expect(flag(a, '-o')).toBe(path.join('/tmp/x', 'video.%(ext)s'));
    expect(a).not.toContain('--write-comments');
    expect(a.at(-1)).toBe(base.url);
  });

  it('代理：null 跟随系统不传，空串直连，自定义原样传', () => {
    expect(buildYtdlpArgs({ ...base, proxy: null })).not.toContain('--proxy');
    expect(flag(buildYtdlpArgs({ ...base, proxy: '' }), '--proxy')).toBe('');
    expect(flag(buildYtdlpArgs({ ...base, proxy: 'socks5://127.0.0.1:1080' }), '--proxy')).toBe('socks5://127.0.0.1:1080');
  });

  it('cookies / ffmpeg / 字幕按需追加', () => {
    const a = buildYtdlpArgs({ ...base, proxy: null, cookieFile: '/tmp/c.txt', ffmpegDir: '/opt/ff', wantSubs: true });
    expect(flag(a, '--cookies')).toBe('/tmp/c.txt');
    expect(flag(a, '--ffmpeg-location')).toBe('/opt/ff');
    expect(a).toContain('--write-subs');
    expect(flag(a, '--sub-langs')).toMatch(/^zh-Hans/);
    expect(buildYtdlpArgs({ ...base, proxy: null })).not.toContain('--write-subs');
  });
});

describe('parseYtdlpProgress', () => {
  it('解析进度模板行', () => {
    expect(parseYtdlpProgress('@@50/200')).toBe(25);
    expect(parseYtdlpProgress('@@10/NA')).toBeNull();
    expect(parseYtdlpProgress('[download] Destination: x')).toBeUndefined();
  });
});

describe('parseFilteredTitle', () => {
  it('识别超时长被过滤', () => {
    expect(parseFilteredTitle('[youtube] abc: Downloading\n[download] 很长的视频 does not pass filter (duration <= 60), skipping ..')).toBe('很长的视频');
    expect(parseFilteredTitle('[download] 100%')).toBeNull();
  });
});

describe('pickSubtitle', () => {
  it('优先简体中文，其次中文、英文', () => {
    expect(pickSubtitle(['video.mp4', 'video.en.vtt', 'video.zh-Hant.vtt', 'video.zh-Hans.json3'])).toBe('video.zh-Hans.json3');
    expect(pickSubtitle(['video.en.vtt', 'video.zh-TW.srt'])).toBe('video.zh-TW.srt');
    expect(pickSubtitle(['video.ja.vtt', 'video.en-US.vtt'])).toBe('video.en-US.vtt');
    expect(pickSubtitle(['video.mp4', 'video.info.json'])).toBeNull();
  });
});
