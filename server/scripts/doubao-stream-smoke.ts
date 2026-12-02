// 手动实测脚本：用真实豆包 Key 走双向流式 TTS（wss://openspeech.bytedance.com/api/v3/tts/bidirection），
// 把一段含技术词（GitHub、useState、TypeScript、JSON）的中英混合文本按 3～8 字随机切片模拟 LLM 流式送入，
// 拼出 24kHz WAV 写到 F:/Cosyee/.ui-shots/tts-compare/smoke-stream.wav，打印首包延迟、总时长与 logid。
// 运行：npx --workspace @cosyee/server tsx scripts/doubao-stream-smoke.ts
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SPEECH_VOICE } from '@cosyee/shared';
import { doubaoConfigPath, readDoubaoConfig } from '../src/speech/config.js';
import { DOUBAO_TTS_SAMPLE_RATE } from '../src/speech/doubao.js';
import { DoubaoBidiTtsClient } from '../src/speech/stream.js';
import { IncrementalSpeechCleaner } from '../src/speech/text.js';
import { encodeWav, pcm16ToFloat32 } from '../src/speech/wav.js';

const SAMPLE_MD =
  '我已经把代码推到 **GitHub** 了。前端页面用 `useState` 管理状态，接口返回的 JSON 数据也用 TypeScript 定义了完整类型，现在直接跑测试就行。';
const OUT_WAV = path.resolve('F:/Cosyee/.ui-shots/tts-compare/smoke-stream.wav');

function randomSlice(text: string, min = 3, max = 8): string[] {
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

async function main(): Promise<void> {
  const cfg = readDoubaoConfig();
  if (!cfg) {
    throw new Error(`未找到有效豆包配置：${doubaoConfigPath()}`);
  }
  const voice = cfg.ttsVoice || DEFAULT_SPEECH_VOICE;
  const client = new DoubaoBidiTtsClient({ apiKey: cfg.apiKey });
  const cleaner = new IncrementalSpeechCleaner();
  const pcmChunks: Buffer[] = [];

  try {
    const t0 = performance.now();
    await client.connect();
    const connectMs = Math.round(performance.now() - t0);

    let firstAudioAt: number | null = null;
    const sessionStartAt = performance.now();

    const done = new Promise<void>((resolve, reject) => {
      void client
        .startSession({
          voice,
          speed: 1.0,
          onAudio: (pcm) => {
            if (firstAudioAt === null) firstAudioAt = performance.now();
            pcmChunks.push(pcm);
          },
          onDone: () => resolve(),
          onError: (err) => reject(err),
        })
        .catch(reject);
    });

    const slices = randomSlice(SAMPLE_MD, 3, 8);
    console.log(`模拟流式送入：共 ${slices.length} 片（3~8 字随机切分）`);
    for (const slice of slices) {
      const cleaned = cleaner.push(slice);
      if (cleaned) client.sendText(cleaned);
      await sleep(30);
    }
    const tail = cleaner.flush();
    if (tail) client.sendText(tail);
    client.finishSession();

    await done;
    const totalMs = Math.round(performance.now() - sessionStartAt);
    const firstChunkMs = firstAudioAt === null ? -1 : Math.round(firstAudioAt - sessionStartAt);

    const pcm = Buffer.concat(pcmChunks);
    const samples = pcm16ToFloat32(pcm);
    const wav = encodeWav(samples, DOUBAO_TTS_SAMPLE_RATE);
    const audioSec = (samples.length / DOUBAO_TTS_SAMPLE_RATE).toFixed(2);

    fs.mkdirSync(path.dirname(OUT_WAV), { recursive: true });
    fs.writeFileSync(OUT_WAV, wav);

    console.log(`连接耗时: ${connectMs} ms`);
    console.log(`首包延迟: ${firstChunkMs} ms`);
    console.log(`总耗时:   ${totalMs} ms`);
    console.log(`音频时长: ${audioSec} s (${pcmChunks.length} chunks, ${pcm.length} PCM bytes)`);
    console.log(`logid:    ${client.logid ?? '(none)'}`);
    console.log(`输出文件: ${OUT_WAV}`);
  } finally {
    client.close();
  }
}

main().catch((err) => {
  console.error('流式实测失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
