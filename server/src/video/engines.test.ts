import { describe, expect, it } from 'vitest';
import {
  matchFfmpegAsset,
  parseFfmpegChecksums,
  parseFfmpegRelease,
  parseFfmpegVersion,
} from './ffmpegEngine.js';
import {
  compareYtdlpVersion,
  parseYtdlpChecksums,
  parseYtdlpRelease,
  parseYtdlpVersion,
  ytdlpAssetName,
} from './ytdlpEngine.js';

const asset = (name: string) => ({ name, browser_download_url: `https://github.com/x/${name}`, size: 10 });

describe('ffmpeg 组件', () => {
  const release = parseFfmpegRelease({
    tag_name: 'latest',
    assets: [
      asset('checksums.sha256'),
      asset('ffmpeg-master-latest-win64-gpl.zip'),
      asset('ffmpeg-n7.0-latest-win64-gpl-7.0.zip'),
      asset('ffmpeg-n7.1-latest-win64-gpl-7.1.zip'),
      asset('ffmpeg-n7.1-latest-win64-gpl-shared-7.1.zip'),
      asset('ffmpeg-n7.1-latest-linux64-gpl-7.1.tar.xz'),
      asset('ffmpeg-n7.1-latest-linuxarm64-gpl-7.1.tar.xz'),
    ],
  });

  it('release 版本取资产里最高的 n 版本', () => {
    expect(release.version).toBe('7.1');
  });

  it('按平台匹配 GPL 静态包，跳过 master / shared', () => {
    expect(matchFfmpegAsset(release.assets, 'win32', 'x64')?.name).toBe('ffmpeg-n7.1-latest-win64-gpl-7.1.zip');
    expect(matchFfmpegAsset(release.assets, 'linux', 'x64')?.name).toBe('ffmpeg-n7.1-latest-linux64-gpl-7.1.tar.xz');
    expect(matchFfmpegAsset(release.assets, 'linux', 'arm64')?.name).toBe('ffmpeg-n7.1-latest-linuxarm64-gpl-7.1.tar.xz');
    expect(matchFfmpegAsset(release.assets, 'darwin', 'arm64')).toBeNull();
  });

  it('解析校验和与版本', () => {
    const h = 'a'.repeat(64);
    expect(parseFfmpegChecksums(`${'b'.repeat(64)}  other.zip\n${h}  ffmpeg-n7.1-latest-win64-gpl-7.1.zip\n`, 'ffmpeg-n7.1-latest-win64-gpl-7.1.zip')).toBe(h);
    expect(parseFfmpegChecksums('', 'x')).toBeNull();
    expect(parseFfmpegVersion('ffmpeg version n7.1.1-14-g1234 Copyright (c) 2000-2025')).toBe('7.1.1');
    expect(parseFfmpegVersion('ffmpeg version 6.0 Copyright')).toBe('6.0');
    expect(parseFfmpegVersion('garbage')).toBeNull();
  });
});

describe('yt-dlp 组件', () => {
  it('各平台资产名', () => {
    expect(ytdlpAssetName('win32', 'x64')).toBe('yt-dlp.exe');
    expect(ytdlpAssetName('linux', 'x64')).toBe('yt-dlp_linux');
    expect(ytdlpAssetName('darwin', 'arm64')).toBe('yt-dlp_macos');
    expect(ytdlpAssetName('win32', 'ia32')).toBeNull();
  });

  it('解析 release、校验和、版本', () => {
    const r = parseYtdlpRelease({ tag_name: '2025.10.22', assets: [asset('yt-dlp.exe'), asset('SHA2-256SUMS')] });
    expect(r.version).toBe('2025.10.22');
    expect(r.assets.map((a) => a.name)).toEqual(['yt-dlp.exe', 'SHA2-256SUMS']);
    expect(() => parseYtdlpRelease({ tag_name: 'nightly' })).toThrow();
    const h = 'c'.repeat(64);
    expect(parseYtdlpChecksums(`${h}  yt-dlp.exe\n${'d'.repeat(64)}  yt-dlp_linux`, 'yt-dlp.exe')).toBe(h);
    expect(parseYtdlpVersion('2025.10.22\n')).toBe('2025.10.22');
    expect(compareYtdlpVersion('2025.10.22', '2025.9.1')).toBe(1);
    expect(compareYtdlpVersion('2025.01.01', '2025.01.01')).toBe(0);
  });
});
