import { describe, expect, it } from 'vitest';
import { fmtTime, parseJson3, parseSrt, parseTime, parseVtt } from './subtitles.js';

describe('parseTime & fmtTime', () => {
  it('解析多种合法时间格式', () => {
    expect(parseTime('00:01:20')).toBe(80);
    expect(parseTime('80')).toBe(80);
    expect(parseTime('1:20')).toBe(80);
    expect(parseTime('80.5')).toBe(80.5);
    expect(parseTime('01:02:03.500')).toBe(3723.5);
    expect(parseTime('00:01:20,250')).toBe(80.25);
    expect(parseTime(42)).toBe(42);
    expect(parseTime('0')).toBe(0);
  });

  it('非法时间输入抛错', () => {
    expect(() => parseTime('')).toThrow();
    expect(() => parseTime('-5')).toThrow();
    expect(() => parseTime(-1)).toThrow();
    expect(() => parseTime(Number.NaN)).toThrow();
    expect(() => parseTime('1:2:3:4')).toThrow();
    expect(() => parseTime('abc')).toThrow();
  });

  it('格式化秒数为 HH:MM:SS', () => {
    expect(fmtTime(0)).toBe('00:00:00');
    expect(fmtTime(80)).toBe('00:01:20');
    expect(fmtTime(80.9)).toBe('00:01:20');
    expect(fmtTime(3661)).toBe('01:01:01');
    expect(fmtTime(-10)).toBe('00:00:00');
    expect(fmtTime(Number.NaN)).toBe('00:00:00');
  });
});

describe('parseVtt', () => {
  it('解析标准 VTT 并去掉 HTML/VTT 标签与滚动重复行', () => {
    const vtt = [
      'WEBVTT',
      'Kind: captions',
      'Language: en',
      '',
      'NOTE 这是注释',
      '应该被跳过',
      '',
      '00:00:01.000 --> 00:00:03.000 align:start position:0%',
      'Hello <00:00:01.500><c>world</c> &amp; friends',
      '',
      '00:00:03.000 --> 00:00:03.010',
      'Hello world &amp; friends',
      '',
      '00:00:03.010 --> 00:00:05.500',
      'Hello world &amp; friends',
      '<i>Second line</i> here',
      '',
      '00:00:05.500 --> 00:00:08.000',
      'Second line here',
      'Third line',
    ].join('\n');

    const segs = parseVtt(vtt);
    expect(segs).toEqual([
      { start: 1, end: 3.01, text: 'Hello world & friends' },
      { start: 3.01, end: 5.5, text: 'Second line here' },
      { start: 5.5, end: 8, text: 'Third line' },
    ]);
  });

  it('合并渐进式打字字幕', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:00:00.000 --> 00:00:01.000',
      '你好',
      '',
      '00:00:01.000 --> 00:00:02.000',
      '你好世界',
    ].join('\n');

    expect(parseVtt(vtt)).toEqual([{ start: 0, end: 2, text: '你好世界' }]);
  });
});

describe('parseJson3', () => {
  it('解析 YouTube json3 事件并去重和去标签', () => {
    const payload = {
      events: [
        { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: '<b>第一句</b>' }] },
        { tStartMs: 2000, dDurationMs: 2500, segs: [{ utf8: '第一句\n' }, { utf8: '第二句' }] },
        { tStartMs: 4500, dDurationMs: 1000, segs: [{ utf8: '\n' }] },
        { tStartMs: 5000, dDurationMs: 2000, segs: [{ utf8: '第三句 &lt;ok&gt;' }] },
      ],
    };

    const segs = parseJson3(JSON.stringify(payload));
    expect(segs).toEqual([
      { start: 0, end: 2, text: '第一句' },
      { start: 2, end: 4.5, text: '第二句' },
      { start: 5, end: 7, text: '第三句 <ok>' },
    ]);
  });
});

describe('parseSrt', () => {
  it('解析 SRT 并去除 HTML 与 ASS 标签', () => {
    const srt = [
      '1',
      '00:00:00,500 --> 00:00:02,000',
      '{\\an8}<font color="#fff">开场白</font>',
      '',
      '2',
      '00:00:02,000 --> 00:00:04,500',
      '开场白',
      '进入正题',
    ].join('\r\n');

    expect(parseSrt(srt)).toEqual([
      { start: 0.5, end: 2, text: '开场白' },
      { start: 2, end: 4.5, text: '进入正题' },
    ]);
  });
});
