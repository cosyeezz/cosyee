// 手动实测脚本：用真实豆包 Key 测 TTS 3.0（小何 3.0）：
// 1. HTTP 单向流式合成，写 F:/Cosyee/.ui-shots/tts3-compare/smoke-xiaohe.wav
// 2. WebSocket 双向流式按 3～8 字切片送入同一句，写 F:/Cosyee/.ui-shots/tts3-compare/smoke-xiaohe-stream.wav
// 打印首包延迟与 request_id（绝不打印 API Key）。
// 运行：npx --workspace @cosyee/server tsx scripts/doubao3-smoke.ts
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SPEECH_VOICE3 } from '@cosyee/shared';
import { doubaoConfigPath, readDoubaoConfig } from '../src/speech/config.js';
import {
  DOUBAO3_TTS_SAMPLE_RATE,
  Doubao3BidiTtsClient,
  Doubao3Speech,
} from '../src/speech/doubao3.js';
import { encodeWav, pcm16ToFloat32 } from '../src/speech/wav.js';

const SAMPLE_TEXT = '这个 bug 出在 useState 的初始值上，GitHub 和 TypeScript 都没问题。';
const OUT_DIR = path.resolve('F:/Cosyee/.ui-shots/tts3-compare');
const OUT_HTTP_WAV = path.join(OUT_DIR, 'smoke-xiaohe.wav');
const OUT_STREAM_WAV = path.join(OUT_DIR, 'smoke-xiaohe-stream.wav');

function sliceChunks(text: string, min = 3, max = 8): string[] {
  const chunks: string[] = [];
  let i = 0;
  while (i < text.length) {
    const len = min + Math.floor(Math.random() * (max - min + 1));
    chunks.push(text.slice(i, i + len));
    i += len;
  }
  return chunks;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runHttp(apiKey: string, voice: string): Promise<void> {
  const tts3 = new Doubao3Speech();
  const t0 = performance.now();
  const res = await tts3.synthesizePcm(SAMPLE_TEXT, {
    apiKey,
    voice,
    speed: 1.0,
  });
  const totalMs = Math.round(performance.now() - t0);
  const samples = pcm16ToFloat32(res.pcm);
  const wav = encodeWav(samples, DOUBAO3_TTS_SAMPLE_RATE);
  const audioSec = (samples.length / DOUBAO3_TTS_SAMPLE_RATE).toFixed(2);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_HTTP_WAV, wav);

  console.log('=== TTS 3.0 HTTP 单向 ===');
  console.log(`voice:      ${voice}`);
  console.log(`request_id: ${res.requestId}`);
  console.log(`总耗时:     ${totalMs} ms`);
  console.log(`音频时长:   ${audioSec} s (${res.pcm.length} PCM bytes)`);
  console.log(`输出文件:   ${OUT_HTTP_WAV}`);
}

async function runStream(apiKey: string, voice: string): Promise<void> {
  const client = new Doubao3BidiTtsClient({ apiKey, closeOnFinish: true });
  const pcmChunks: Buffer[] = [];
  let firstAudioAt: number | null = null;
  let sendStartAt = 0;

  try {
    let resolveDone!: () => void;
    let rejectDone!: (err: Error) => void;
    const done = new Promise<void>((res, rej) => {
      resolveDone = res;
      rejectDone = rej;
    });

    const t0 = performance.now();
    await client.startSession({
      voice,
      speed: 1.0,
      onAudio: (pcm) => {
        if (firstAudioAt === null) firstAudioAt = performance.now();
        pcmChunks.push(pcm);
      },
      onDone: () => resolveDone(),
      onError: (err) => rejectDone(err),
    });
    const readyMs = Math.round(performance.now() - t0);

    const slices = sliceChunks(SAMPLE_TEXT, 3, 8);
    sendStartAt = performance.now();
    for (const slice of slices) {
      client.sendText(slice);
      await sleep(30);
    }
    client.finishSession({ close: true });

    await done;
    const totalMs = Math.round(performance.now() - sendStartAt);
    const firstChunkMs = firstAudioAt === null ? -1 : Math.round(firstAudioAt - sendStartAt);

    const pcm = Buffer.concat(pcmChunks);
    const samples = pcm16ToFloat32(pcm);
    const wav = encodeWav(samples, DOUBAO3_TTS_SAMPLE_RATE);
    const audioSec = (samples.length / DOUBAO3_TTS_SAMPLE_RATE).toFixed(2);

    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(OUT_STREAM_WAV, wav);

    console.log('=== TTS 3.0 WebSocket 双向 ===');
    console.log(`voice:      ${voice}`);
    console.log(`request_id: ${client.logid ?? '(none)'}`);
    console.log(`切分片数:   ${slices.length} 片（3~8 字）`);
    console.log(`建连+ready: ${readyMs} ms`);
    console.log(`首包延迟:   ${firstChunkMs} ms`);
    console.log(`总耗时:     ${totalMs} ms`);
    console.log(`音频时长:   ${audioSec} s (${pcmChunks.length} chunks, ${pcm.length} PCM bytes)`);
    console.log(`输出文件:   ${OUT_STREAM_WAV}`);
  } finally {
    client.close();
  }
}

async function main(): Promise<void> {
  const cfg = readDoubaoConfig();
  if (!cfg) {
    throw new Error(`未找到有效豆包配置：${doubaoConfigPath()}`);
  }
  const voice = DEFAULT_SPEECH_VOICE3;
  await runHttp(cfg.apiKey, voice);
  await runStream(cfg.apiKey, voice);
}

main().catch((err) => {
  console.error('TTS 3.0 实测失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
