// 手动实测脚本：用真实豆包 Key 合成一句含技术词的中文 WAV，再重采样为 16kHz 送豆包识别并打印结果。
// 运行：npx --workspace @cosyee/server tsx scripts/doubao-smoke.ts
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SPEECH_VOICE } from '@cosyee/shared';
import { doubaoConfigPath, readDoubaoConfig } from '../src/speech/config.js';
import { DOUBAO_TTS_SAMPLE_RATE, DoubaoSpeech } from '../src/speech/doubao.js';
import { resamplePcm16 } from '../src/speech/wav.js';

const SAMPLE_TEXT = '这个 API 返回的是 JSON，前端用 TypeScript 定义好类型就行。';
const OUT_WAV = path.resolve('F:/Cosyee/.ui-shots/tts-compare/smoke-tts.wav');

async function main(): Promise<void> {
  const cfg = readDoubaoConfig();
  if (!cfg) {
    throw new Error(`未找到有效豆包配置：${doubaoConfigPath()}`);
  }
  const voice = cfg.ttsVoice || DEFAULT_SPEECH_VOICE;
  const doubao = new DoubaoSpeech();

  console.log('[1/2] TTS 合成中...');
  const tts = await doubao.synthesizeWav(
    { text: SAMPLE_TEXT, pause: 'sentence' },
    { apiKey: cfg.apiKey, voice, speed: 1.0 },
  );
  fs.mkdirSync(path.dirname(OUT_WAV), { recursive: true });
  fs.writeFileSync(OUT_WAV, tts.wav);
  console.log(`TTS 完成: bytes=${tts.wav.length}, logid=${tts.logid ?? '(none)'}, wav=${OUT_WAV}`);

  // 从生成的 WAV（44 字节头）取出 24kHz PCM，重采样为 16kHz 后送识别
  const pcm24k = tts.wav.subarray(44);
  const pcm16k = resamplePcm16(pcm24k, DOUBAO_TTS_SAMPLE_RATE, 16000);
  console.log(`[2/2] STT 识别中 (pcm16k=${pcm16k.length} bytes)...`);
  const stt = await doubao.transcribe(pcm16k, 16000, { apiKey: cfg.apiKey });
  console.log(`STT 完成: logid=${stt.logid ?? '(none)'}`);
  console.log(`原文: ${SAMPLE_TEXT}`);
  console.log(`识别: ${stt.text}`);
}

main().catch((err) => {
  console.error('实测失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
