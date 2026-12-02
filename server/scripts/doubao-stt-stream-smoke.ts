// 手动实测脚本：用真实豆包 Key 测流式语音识别（bigmodel_async）：
// 读取 .ui-shots/tts3-compare/smoke-xiaohe.wav（24kHz），重采样到 16kHz 后按 200ms 节奏送入 DoubaoSttStreamSession，
// 打印 ready / partial / definite / final、首字延迟与送出音频秒数（绝不打印 API Key）。
// 运行：npx --workspace @cosyee/server tsx scripts/doubao-stt-stream-smoke.ts
import fs from 'node:fs';
import path from 'node:path';
import { doubaoConfigPath, readDoubaoConfig } from '../src/speech/config.js';
import { DOUBAO_STT_CHUNK_BYTES, DOUBAO_STT_SAMPLE_RATE } from '../src/speech/doubao.js';
import { DoubaoSttStreamSession } from '../src/speech/sttStream.js';
import { resamplePcm16 } from '../src/speech/wav.js';

const WAV_PATH = path.resolve('F:/Cosyee/.ui-shots/tts3-compare/smoke-xiaohe.wav');

function readWavPcm16(filePath: string): { rate: number; pcm: Buffer } {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`不是合法 WAV 文件: ${filePath}`);
  }
  let rate = 16000;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      rate = buf.readUInt32LE(offset + 12);
    } else if (id === 'data') {
      return { rate, pcm: buf.subarray(offset + 8, offset + 8 + size) };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error(`WAV 缺少 data 块: ${filePath}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const cfg = readDoubaoConfig(doubaoConfigPath());
  if (!cfg?.apiKey) {
    console.error('未在 ~/.cosyee/speech/doubao.json 找到 apiKey');
    process.exit(1);
  }

  const { rate, pcm } = readWavPcm16(WAV_PATH);
  const pcm16k = resamplePcm16(pcm, rate, DOUBAO_STT_SAMPLE_RATE);
  const durationSec = (pcm16k.length / (DOUBAO_STT_SAMPLE_RATE * 2)).toFixed(2);
  console.log(`=== 豆包流式识别实测 ===`);
  console.log(`音频文件: ${WAV_PATH}`);
  console.log(`原始采样率: ${rate}Hz → 16kHz PCM ${pcm16k.length} 字节 (${durationSec}s)`);

  let firstAudioSentAt: number | null = null;
  let firstPartialAt: number | null = null;
  let audioSecondsSent = 0;
  const t0 = performance.now();

  let resolveDone!: (finalText: string) => void;
  let rejectDone!: (err: Error) => void;
  const done = new Promise<string>((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });

  const session = new DoubaoSttStreamSession(
    {
      apiKey: cfg.apiKey,
      rate: DOUBAO_STT_SAMPLE_RATE,
      paceMs: 0, // 脚本侧按真实 200ms 间隔推包，模拟麦克风实时流
    },
    {
      onReady: (logid) => {
        console.log(`[${Math.round(performance.now() - t0)}ms] ready${logid ? ` (logid=${logid})` : ''}`);
      },
      onPartial: (text, definiteText) => {
        const now = performance.now();
        if (firstPartialAt === null && text.trim()) {
          firstPartialAt = now;
        }
        console.log(`[${Math.round(now - t0)}ms] partial: "${text}" (definite="${definiteText}")`);
      },
      onDefinite: (text, definiteText) => {
        console.log(`[${Math.round(performance.now() - t0)}ms] definite: "${text}" (definite="${definiteText}")`);
      },
      onFinal: (text) => {
        console.log(`[${Math.round(performance.now() - t0)}ms] final: "${text}"`);
        resolveDone(text);
      },
      onError: (err) => {
        rejectDone(err);
      },
      onAudioSent: (seconds) => {
        audioSecondsSent = seconds;
      },
    },
  );

  // 按 200ms 节奏逐包推入 6400 字节（模拟实时麦克风）
  for (let off = 0; off < pcm16k.length; off += DOUBAO_STT_CHUNK_BYTES) {
    const end = Math.min(pcm16k.length, off + DOUBAO_STT_CHUNK_BYTES);
    if (firstAudioSentAt === null) firstAudioSentAt = performance.now();
    session.pushPcm(pcm16k.subarray(off, end));
    if (end < pcm16k.length) await sleep(200);
  }
  session.end();

  const finalText = await done;
  const firstWordMs =
    firstAudioSentAt !== null && firstPartialAt !== null ? Math.round(firstPartialAt - firstAudioSentAt) : null;
  console.log('--- 汇总 ---');
  console.log(`最终结果:   ${finalText}`);
  console.log(`首字延迟:   ${firstWordMs !== null ? `${firstWordMs} ms` : 'N/A'}`);
  console.log(`送出时长:   ${audioSecondsSent.toFixed(2)} s`);
  console.log(`总耗时:     ${Math.round(performance.now() - t0)} ms`);
}

main().catch((e) => {
  console.error('实测失败:', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
