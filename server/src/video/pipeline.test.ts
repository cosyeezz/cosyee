import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VideoFailure } from './api.js';
import { FfmpegEngine } from './ffmpegEngine.js';
import {
  buildExtractArgs,
  buildSheets,
  escapeDrawtextFontPath,
  extractFrames,
  groupFramesForSheets,
  parseProbeJson,
  parseShowinfoLine,
  probe,
  selectEvenly,
  type SpeechLike,
  transcribeFile,
  zoomFrames,
} from './pipeline.js';
import { runProcess } from './proc.js';

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

describe('parseProbeJson', () => {
  it('解析视频与音频流信息，忽略封面图流', () => {
    const json = JSON.stringify({
      streams: [
        { codec_type: 'video', width: 500, height: 500, disposition: { attached_pic: 1 } },
        {
          codec_type: 'video',
          width: 1920,
          height: 1080,
          avg_frame_rate: '30000/1001',
          disposition: { attached_pic: 0 },
        },
        { codec_type: 'audio', sample_rate: '48000' },
      ],
      format: { duration: '123.45' },
    });
    const res = parseProbeJson(json);
    expect(res.duration).toBeCloseTo(123.45, 2);
    expect(res.width).toBe(1920);
    expect(res.height).toBe(1080);
    expect(res.fps).toBeCloseTo(29.97, 2);
    expect(res.hasVideo).toBe(true);
    expect(res.hasAudio).toBe(true);
  });

  it('无音轨视频 hasAudio 为 false', () => {
    const json = JSON.stringify({
      streams: [{ codec_type: 'video', width: 640, height: 360, r_frame_rate: '24/1' }],
      format: { duration: '10' },
    });
    const res = parseProbeJson(json);
    expect(res.hasVideo).toBe(true);
    expect(res.hasAudio).toBe(false);
    expect(res.fps).toBe(24);
  });
});

describe('extractFrames 参数与 showinfo 解析', () => {
  it('screen 与 general 模式构造不同阈值和间隔，并支持 maxSeconds', () => {
    const screenArgs = buildExtractArgs('/in/v.mp4', '/out', {
      mode: 'screen',
      duration: 120,
      maxSeconds: 60,
    });
    const generalArgs = buildExtractArgs('/in/v.mp4', '/out', {
      mode: 'general',
      duration: 120,
    });

    const screenVf = screenArgs[screenArgs.indexOf('-vf') + 1]!;
    const generalVf = generalArgs[generalArgs.indexOf('-vf') + 1]!;

    expect(screenVf).toContain('gt(scene,0.03)');
    expect(screenVf).toContain('gte(t-prev_selected_t,8)');
    expect(screenVf).toContain('min(768,iw)');
    expect(screenVf).toContain('showinfo');
    expect(screenArgs).toContain('-t');
    expect(screenArgs[screenArgs.indexOf('-t') + 1]).toBe('60');
    expect(screenArgs[screenArgs.indexOf('-q:v') + 1]).toBe('3');

    expect(generalVf).toContain('gt(scene,0.3)');
    expect(generalVf).toContain('gte(t-prev_selected_t,15)');
    expect(generalArgs).not.toContain('-t');
  });

  it('解析 showinfo 日志里的 pts_time', () => {
    expect(
      parseShowinfoLine(
        '[Parsed_showinfo_2 @ 000001] n:   0 pts:      0 pts_time:0       duration:512',
      ),
    ).toBe(0);
    expect(
      parseShowinfoLine(
        '[Parsed_showinfo_2 @ 0x7f] n:  12 pts: 153600 pts_time:12.345  pos:1234',
      ),
    ).toBeCloseTo(12.345, 3);
    expect(parseShowinfoLine('[Parsed_showinfo_2 @ 0x7f] n: 1 pts_time:N/A')).toBeNull();
    expect(parseShowinfoLine('frame=  10 fps=0.0 q=3.0 size=N/A')).toBeNull();
  });
});

describe('selectEvenly & sheet 分组', () => {
  it('超出上限时按时间均匀挑选，首帧必留且单调递增', () => {
    const items = Array.from({ length: 120 }, (_, i) => ({ path: `f-${i}.jpg`, time: i * 1.5 }));
    const kept = selectEvenly(items, 60);
    expect(kept).toHaveLength(60);
    expect(kept[0]).toEqual(items[0]);
    expect(kept[kept.length - 1]).toEqual(items[items.length - 1]);
    for (let i = 1; i < kept.length; i++) {
      expect(kept[i]!.time).toBeGreaterThan(kept[i - 1]!.time);
    }
  });

  it('未超出上限时全部保留', () => {
    const items = [
      { path: 'a.jpg', time: 0 },
      { path: 'b.jpg', time: 5 },
    ];
    expect(selectEvenly(items, 60)).toEqual(items);
  });

  it('每 9 帧分一组，不足 9 帧按实际数量排', () => {
    expect(groupFramesForSheets([])).toEqual([]);
    expect(groupFramesForSheets([1, 2, 3, 4, 5])).toEqual([[1, 2, 3, 4, 5]]);
    const groups = groupFramesForSheets(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(groups.map((g) => g.length)).toEqual([9, 9, 2]);
  });

  it('Windows drawtext 字体路径冒号转义', () => {
    expect(escapeDrawtextFontPath('C:\\Windows\\Fonts\\msyh.ttc')).toBe('C\\:/Windows/Fonts/msyh.ttc');
    expect(escapeDrawtextFontPath('/usr/share/fonts/sans.ttf')).toBe('/usr/share/fonts/sans.ttf');
  });
});

describe('transcribeFile（mock speech 与 5 分钟分块偏移）', () => {
  it('按 300 秒分块调用 ffmpeg 并把块偏移加到转写时间戳上', async () => {
    const calls: string[][] = [];
    const fakePcm = Buffer.alloc(16000 * 2); // 1 秒 s16le

    const runProc = vi.fn(async (_cmd: string, args: string[], opts?: { onStdoutData?: (b: Buffer) => void }) => {
      calls.push(args);
      opts?.onStdoutData?.(fakePcm);
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    });

    let chunkNo = 0;
    const speech: SpeechLike = {
      transcribeSamples: vi.fn(async (_samples, _rate, onProgress) => {
        chunkNo++;
        onProgress?.(100);
        return [{ start: 1.5, end: 4.0, text: `第${chunkNo}块` }];
      }),
    };

    const pcts: number[] = [];
    const segs = await transcribeFile(
      { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
      '/tmp/long.mp4',
      speech,
      { duration: 650, onProgress: (p) => pcts.push(p), runProc },
    );

    // 650 秒 → 3 块：0..300, 300..600, 600..650
    expect(calls).toHaveLength(3);
    expect(calls[0]![calls[0]!.indexOf('-ss') + 1]).toBe('0');
    expect(calls[0]![calls[0]!.indexOf('-t') + 1]).toBe('300');
    expect(calls[1]![calls[1]!.indexOf('-ss') + 1]).toBe('300');
    expect(calls[1]![calls[1]!.indexOf('-t') + 1]).toBe('300');
    expect(calls[2]![calls[2]!.indexOf('-ss') + 1]).toBe('600');
    expect(calls[2]![calls[2]!.indexOf('-t') + 1]).toBe('50');

    expect(segs).toEqual([
      { start: 1.5, end: 4.0, text: '第1块' },
      { start: 301.5, end: 304.0, text: '第2块' },
      { start: 601.5, end: 604.0, text: '第3块' },
    ]);
    expect(pcts[pcts.length - 1]).toBe(100);
  });

  it('无音轨时直接返回空数组', async () => {
    const runProc = vi.fn(async () => ({
      code: 1,
      stdout: '',
      stderr: "Stream map '0:a:0' matches no streams.",
      timedOut: false,
    }));
    const speech: SpeechLike = { transcribeSamples: vi.fn() };

    const segs = await transcribeFile(
      { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
      '/tmp/silent.mp4',
      speech,
      { duration: 120, runProc },
    );

    expect(segs).toEqual([]);
    expect(speech.transcribeSamples).not.toHaveBeenCalled();
  });
});

describe('zoomFrames 校验与缓存复用', () => {
  it('非法时间范围抛 VideoFailure(EMPTY_RESULT)', async () => {
    const outDir = makeTmpDir('vid-zoom-');
    const tools = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };

    await expect(
      zoomFrames(tools, '/v.mp4', { key: 'k', from: 50, to: 40 }, 100, outDir),
    ).rejects.toMatchObject({ code: 'EMPTY_RESULT' });

    await expect(
      zoomFrames(tools, '/v.mp4', { key: 'k', from: 120, to: 150 }, 100, outDir),
    ).rejects.toBeInstanceOf(VideoFailure);
  });

  it('同参数缓存已存在时直接复用而不调用 ffmpeg', async () => {
    const outDir = makeTmpDir('vid-zoom-cache-');
    const subDir = path.join(outDir, '1000-5000-n4-e1280');
    fs.mkdirSync(subDir, { recursive: true });
    const fakeFrame = path.join(subDir, 'frame-001.jpg');
    fs.writeFileSync(fakeFrame, 'jpg');
    fs.writeFileSync(
      path.join(subDir, 'meta.json'),
      JSON.stringify({ frames: [{ path: fakeFrame, time: 1 }] }),
    );

    const res = await zoomFrames(
      { ffmpeg: '/nonexistent-ffmpeg', ffprobe: '/nonexistent-ffprobe' },
      '/v.mp4',
      { key: 'k', from: 1, to: 5, count: 4 },
      60,
      outDir,
    );
    expect(res.dir).toBe(subDir);
    expect(res.frames).toEqual([{ path: fakeFrame, time: 1 }]);
  });
});

// 仅当本机找得到 ffmpeg 时运行真实集成测试
const locatedTools = await new FfmpegEngine().locate();

describe.skipIf(!locatedTools)('ffmpeg 真实流水线集成测试', () => {
  it('lavfi 生成 10 秒带场景切换视频 + 正弦音，验证 probe / extractFrames / buildSheets / zoomFrames', async () => {
    const tools = locatedTools!;
    const dir = makeTmpDir('vid-int-');
    const video = path.join(dir, 'sample.mp4');

    // 生成 10 秒带 3 次明显画面切换的视频 + 440Hz 正弦音频
    const gen = await runProcess(tools.ffmpeg, [
      '-y',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=4:size=640x360:rate=15',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:size=640x360:duration=3:rate=15',
      '-f',
      'lavfi',
      '-i',
      'smptebars=duration=3:size=640x360:rate=15',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=44100:duration=10',
      '-filter_complex',
      '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
      '-map',
      '[v]',
      '-map',
      '3:a',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      video,
    ]);
    expect(gen.code).toBe(0);

    const info = await probe(tools, video);
    expect(info.hasVideo).toBe(true);
    expect(info.hasAudio).toBe(true);
    expect(info.width).toBe(640);
    expect(info.height).toBe(360);
    expect(info.duration).toBeGreaterThan(9);
    expect(info.fps).toBeGreaterThan(10);

    const framesDir = path.join(dir, 'frames');
    const frames = await extractFrames(tools, video, {
      mode: 'screen',
      outDir: framesDir,
      duration: info.duration,
    });
    expect(frames.length).toBeGreaterThanOrEqual(2);
    for (const f of frames) {
      expect(fs.existsSync(f.path)).toBe(true);
      expect(fs.statSync(f.path).size).toBeGreaterThan(0);
    }

    const sheetsDir = path.join(dir, 'sheets');
    const sheets = await buildSheets(tools, frames, sheetsDir);
    expect(sheets.length).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(sheets[0]!.path)).toBe(true);
    expect(sheets[0]!.frames.length).toBe(Math.min(9, frames.length));

    const zoomDir = path.join(dir, 'zoom');
    const zoomed = await zoomFrames(
      tools,
      video,
      { key: 'test', from: 2, to: 6, count: 4, maxEdge: 640 },
      info.duration,
      zoomDir,
    );
    expect(zoomed.frames.length).toBeGreaterThanOrEqual(1);
    expect(zoomed.frames.length).toBeLessThanOrEqual(4);
    for (const f of zoomed.frames) {
      expect(fs.existsSync(f.path)).toBe(true);
    }
  }, 30_000);
});
