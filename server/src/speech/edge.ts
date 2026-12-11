// 微软 Edge 浏览器「大声朗读」非官方免费 WebSocket TTS 客户端。
// 协议与 Sec-MS-GEC v2 算法移植自 edge-tts 7.4.2；输出固定为 audio-24khz-48kbitrate-mono-mp3。
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { SpeechPronunciationRule } from '@cosyee/shared';
import { HttpsProxyAgent } from 'https-proxy-agent';
import WebSocket, { type RawData } from 'ws';

export const EDGE_TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
export const EDGE_WSS_URL = `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${EDGE_TRUSTED_CLIENT_TOKEN}`;
export const EDGE_CHROMIUM_FULL_VERSION = '143.0.3650.75';
export const EDGE_CHROMIUM_MAJOR_VERSION = EDGE_CHROMIUM_FULL_VERSION.split('.')[0]!;
export const EDGE_SEC_MS_GEC_VERSION = `2-${EDGE_CHROMIUM_FULL_VERSION}`;
export const EDGE_OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
export const EDGE_TTS_MAX_SEG = 300;

export const EDGE_TIMEOUT_RETRIES = 1;

/** 单次请求多久没有任何进展（连上、收到帧）算超时。实测卡死的请求停在建立连接，正常长句总耗时可达 13 秒，所以不按总时长算 */
const DEFAULT_TIMEOUT_MS = 10_000;
/** 单次请求总时长上限，防止对端一直零星回帧 */
const MAX_REQUEST_MS = 30_000;
const MAX_CHUNK_UTF8_BYTES = 3000;
const WIN_EPOCH = 11644473600;

const EDGE_BASE_HEADERS: Record<string, string> = {
  'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${EDGE_CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${EDGE_CHROMIUM_MAJOR_VERSION}.0.0.0`,
  'Accept-Encoding': 'gzip, deflate, br, zstd',
  'Accept-Language': 'en-US,en;q=0.9',
};

const EDGE_WSS_HEADERS: Record<string, string> = {
  Pragma: 'no-cache',
  'Cache-Control': 'no-cache',
  Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
  ...EDGE_BASE_HEADERS,
};

// ───────────── Sec-MS-GEC v2 (SHA-256 变体 + CS64) ─────────────

const SHA256_INITIAL: readonly number[] = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

const SHA256_STATE: readonly number[] = [
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a,
  0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2,
];

const SHA256_SCHEDULE: readonly number[] = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba,
  0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33,
  0xd258b060, 0x72766564,
];

const SHA256_ROUND_CONSTANTS: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const SHA256_ADJUSTMENT = 0xc9dc06a7;
const SHA256_BLOCK_CONSTANTS: readonly number[] = [
  ...SHA256_ROUND_CONSTANTS.slice(0, 14),
  SHA256_ADJUSTMENT,
  ...SHA256_ROUND_CONSTANTS.slice(15),
];
const SHA256_SIGMA0_ADJUSTMENT = 0x059c0b80;
const SHA256_SIGMA1_ADJUSTMENT = 0x000b92c0;

const CS64_COEFFICIENTS: readonly (readonly [number, number])[] = [
  [0xe82e91b1, 0xb32700d0],
  [0x44de24c6, 0x88dff51d],
  [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5],
  [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464],
  [0xbed20560, 0x3c3c74f3],
  [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1],
  [0xcb49e3c6, 0xc5626167],
];
const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xf2f90b1a;
const CS64_ADJUSTMENT1 = 0x0b1a0000;

function rotr(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

function rol16(x: number): number {
  return ((x << 16) | (x >>> 16)) >>> 0;
}

function sigma0(x: number): number {
  return (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
}

function sigma1(x: number): number {
  return (rotr(x, 17) ^ rotr(x, 19) ^ (x >>> 10)) >>> 0;
}

function bigSigma0(x: number): number {
  return (rotr(x, 2) ^ rotr(x, 13) ^ rotr(x, 22)) >>> 0;
}

function bigSigma1(x: number): number {
  return (rotr(x, 6) ^ rotr(x, 11) ^ rotr(x, 25)) >>> 0;
}

function expandSha256Schedule(words: number[], firstWord = 16): void {
  for (let i = firstWord; i < 64; i++) {
    const s1 = sigma1(words[i - 2]!);
    const s0 = sigma0(words[i - 15]!);
    words[i] = (s1 + words[i - 7]! + s0 + words[i - 16]!) >>> 0;
  }
}

function sha256Rounds(state: readonly number[], words: readonly number[], firstRound = 0): number[] {
  let [a, b, c, d, e, f, g, h] = state as [number, number, number, number, number, number, number, number];
  const constants = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;
  for (let i = firstRound; i < 64; i++) {
    const t1 = (h + bigSigma1(e) + ((g ^ (e & (f ^ g))) >>> 0) + constants[i]! + words[i]!) >>> 0;
    const t2 = (bigSigma0(a) + (((a & b) | (c & (a | b))) >>> 0)) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  return [a, b, c, d, e, f, g, h];
}

function sha256Init(prefix7: Buffer): number[] {
  const words = new Array<number>(64).fill(0);
  words[14] = ((prefix7[0]! << 16) | (prefix7[1]! << 8) | prefix7[2]!) >>> 0;
  words[15] = prefix7.readUInt32BE(3);
  for (let i = 16; i < 30; i++) {
    let val = SHA256_SCHEDULE[i - 16]!;
    if (i - 2 >= 14) {
      const s1 = sigma1(words[i - 2]!);
      val = (val + (i === 16 ? ((s1 ^ SHA256_SIGMA1_ADJUSTMENT) >>> 0) : s1)) >>> 0;
    }
    if (i - 7 >= 14) {
      val = (val + words[i - 7]!) >>> 0;
    }
    if (i - 15 >= 14) {
      const s0 = sigma0(words[i - 15]!);
      val = (val + (i === 29 ? ((s0 ^ SHA256_SIGMA0_ADJUSTMENT) >>> 0) : s0)) >>> 0;
    }
    words[i] = val >>> 0;
  }
  words[30] = (
    sigma1(words[28]!) +
    words[23]! +
    sigma0(words[15]!) +
    words[14]! +
    SHA256_ADJUSTMENT -
    SHA256_ROUND_CONSTANTS[14]!
  ) >>> 0;
  expandSha256Schedule(words, 31);
  const working = sha256Rounds(SHA256_STATE, words, 14);
  return SHA256_INITIAL.map((x, idx) => (x + working[idx]!) >>> 0);
}

function sha256Digest(data: Buffer): Buffer {
  if (data.length < 7) {
    throw new Error('Token salt must contain at least seven bytes');
  }
  const length = 57 + data.length;
  const padZeros = (((55 - length) % 64) + 64) % 64;
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64BE(BigInt(length) * 8n, 0);
  const padded = Buffer.concat([data.subarray(7), Buffer.from([0x80]), Buffer.alloc(padZeros), lenBuf]);

  let state = sha256Init(data.subarray(0, 7));
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = new Array<number>(64);
    for (let j = 0; j < 16; j++) {
      words[j] = padded.readUInt32BE(offset + j * 4);
    }
    expandSha256Schedule(words, 16);
    const working = sha256Rounds(state, words, 0);
    state = state.map((x, idx) => (x + working[idx]!) >>> 0);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) {
    out.writeUInt32BE(state[i]!, i * 4);
  }
  return out;
}

function wordsLe4Even(data: Buffer): number[] {
  const padLen = ((-data.length % 4) + 4) % 4;
  const padded = padLen === 0 ? data : Buffer.concat([data, Buffer.alloc(padLen)]);
  if (padded.length === 0) return [];
  const count = padded.length / 4;
  const words = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    words[i] = padded.readUInt32LE(i * 4);
  }
  if (words.length % 2 !== 0) {
    words.push(0);
  }
  return words;
}

function cs64Digest(data: Buffer, digest: Buffer): [number, number] {
  const keyA = (digest.readUInt32LE(0) | 1) >>> 0;
  const keyB = (digest.readUInt32LE(4) | 1) >>> 0;
  const factors: [number, number] = [
    Math.imul(keyA, CS64_FACTOR) >>> 0,
    Math.imul(keyB, CS64_FACTOR) >>> 0,
  ];
  const terms: number[] = [];
  const offsets: number[] = [];
  for (let i = 0; i < CS64_COEFFICIENTS.length; i++) {
    const [coeff, off] = CS64_COEFFICIENTS[i]!;
    terms.push(Math.imul(coeff, factors[i % 2]!) >>> 0);
    offsets.push(off >>> 0);
  }
  const words = wordsLe4Even(Buffer.concat([Buffer.from([0]), data]));
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    let term = Math.imul(word, i % 2 === 0 ? keyA : keyB) >>> 0;
    let offset = Math.imul(rol16(word), i % 2 === 0 ? 0xef0569fb : 0xc31713db) >>> 0;
    if (i === 0) {
      term = (term + (Math.imul(CS64_ADJUSTMENT0, factors[0]) >>> 0)) >>> 0;
      offset = (offset + CS64_ADJUSTMENT1) >>> 0;
    }
    terms.push(term);
    offsets.push(offset);
  }

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i]!;
    const y = terms[i + 1]!;

    let t = rol16((offsets[i]! + x) >>> 0);
    let q = Math.imul(t, 0x76f50f34) >>> 0;
    swapAcc = (swapAcc + ((Math.imul(rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0;

    t = rol16((offsets[i + 1]! + y) >>> 0);
    q = Math.imul(t, 0x1881ce3c) >>> 0;
    swapLast = (Math.imul(rol16(q), 0x35bd1ec9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;

    state = (Math.imul(state, keyA) + x) >>> 0;
    state = Math.imul(rol16(state), 0xcf98b111) >>> 0;
    state = Math.imul(rol16(state), 0x87085b9f) >>> 0;
    state = Math.imul(rol16(state), 0x12ceb96d) >>> 0;
    state = Math.imul(rol16(state), 0x257e1d83) >>> 0;
    acc = (acc + state) >>> 0;

    t = (Math.imul(state, keyB) + y) >>> 0;
    t = Math.imul(rol16(t), 0xa27416f5) >>> 0;
    t = Math.imul(rol16(t), 0xd38396ff) >>> 0;
    state = Math.imul(rol16(Math.imul(rol16(t), 0x7c932b89) >>> 0), 0xbfa49f69) >>> 0;
    acc = (acc + state) >>> 0;
  }
  return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0];
}

/** 生成 v2 Sec-MS-GEC 令牌（格式：`<16 hex>-<64 hex>`） */
export function generateSecMsGecV2(unixTimestamp?: number): string {
  let ticks = unixTimestamp ?? Date.now() / 1000;
  ticks += WIN_EPOCH;
  ticks -= ticks % 300;
  const ticks100ns = BigInt(Math.round(ticks)) * 10_000_000n;
  const data = Buffer.from(`${ticks100ns.toString()}${EDGE_TRUSTED_CLIENT_TOKEN}`, 'ascii');
  const digest = sha256Digest(data);
  const [cs0, cs1] = cs64Digest(data, digest);
  const csBuf = Buffer.alloc(8);
  csBuf.writeUInt32LE(cs0, 0);
  csBuf.writeUInt32LE(cs1, 4);
  return `${csBuf.toString('hex').toUpperCase()}-${digest.toString('hex').toUpperCase()}`;
}

// ───────────── SSML 与文本工具 ─────────────

/** 移除 Edge TTS 服务端不支持的控制字符（替换为单个空格） */
export function removeIncompatibleChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 0 && code <= 8) || (code >= 11 && code <= 12) || (code >= 14 && code <= 31)) {
      out += ' ';
    } else {
      out += text[i]!;
    }
  }
  return out;
}

/** SSML 文本 XML 转义 */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 将发音词典以单次扫描文本替换方式应用到纯文本（较长原词优先匹配） */
export function applyPronunciation(text: string, rules?: readonly SpeechPronunciationRule[]): string {
  if (!rules || rules.length === 0 || !text) return text;
  const map = new Map<string, string>();
  const words: string[] = [];
  for (const r of rules) {
    const word = r.word.trim();
    const say = r.say.trim();
    if (!word || !say || map.has(word)) continue;
    map.set(word, say);
    words.push(word);
  }
  if (words.length === 0) return text;
  words.sort((a, b) => b.length - a.length);
  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(escaped.join('|'), 'g');
  return text.replace(re, (m) => map.get(m) ?? m);
}

/** Cosyee 语速（0.5–2.0，默认 1.0）→ Edge SSML prosody rate（`-50%` .. `+100%`） */
export function speedToEdgeRate(speed: number): string {
  const pct = !Number.isFinite(speed)
    ? 0
    : Math.max(-50, Math.min(100, Math.round((speed - 1.0) * 100)));
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

/** 将简写音色名（如 `zh-CN-XiaoxiaoNeural`、`zh-CN-liaoning-XiaobeiNeural`）转为 Edge SSML 完整格式 */
export function formatEdgeVoiceName(voice: string): string {
  const trimmed = voice.trim();
  const m = /^([a-z]{2,})-([A-Z]{2,})-(.+Neural)$/.exec(trimmed);
  if (!m) return trimmed;
  const lang = m[1]!;
  let region = m[2]!;
  let name = m[3]!;
  const dash = name.indexOf('-');
  if (dash !== -1) {
    region = `${region}-${name.slice(0, dash)}`;
    name = name.slice(dash + 1);
  }
  return `Microsoft Server Speech Text to Speech Voice (${lang}-${region}, ${name})`;
}

/** 构造 Edge SSML 字符串（输入为已 XML 转义的文本） */
export function buildEdgeSsml(escapedText: string, voice: string, speed: number): string {
  const voiceName = escapeXml(formatEdgeVoiceName(voice));
  const rate = speedToEdgeRate(speed);
  return (
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
    `<voice name='${voiceName}'>` +
    `<prosody pitch='+0Hz' rate='${rate}' volume='+0%'>` +
    `${escapedText}` +
    `</prosody></voice></speak>`
  );
}

/** 按 UTF-8 字节上限切分已转义的文本，避免截断多字节字符或 XML 实体 */
export function splitEscapedByUtf8Bytes(escapedText: string, maxBytes = MAX_CHUNK_UTF8_BYTES): string[] {
  const buf = Buffer.from(escapedText, 'utf8');
  if (buf.length <= maxBytes) {
    const trimmed = escapedText.trim();
    return trimmed ? [trimmed] : [];
  }
  const out: string[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const remaining = buf.length - offset;
    if (remaining <= maxBytes) {
      const piece = buf.subarray(offset).toString('utf8').trim();
      if (piece) out.push(piece);
      break;
    }
    let end = offset + maxBytes;
    // 优先在换行或空格处切分
    let split = -1;
    for (let i = end - 1; i > offset; i--) {
      if (buf[i] === 0x0a) {
        split = i;
        break;
      }
    }
    if (split < 0) {
      for (let i = end - 1; i > offset; i--) {
        if (buf[i] === 0x20) {
          split = i;
          break;
        }
      }
    }
    if (split < 0) {
      // 回退到完整的 UTF-8 字符边界（跳过续字节 10xxxxxx）
      split = end;
      while (split > offset && (buf[split]! & 0xc0) === 0x80) {
        split--;
      }
    }
    // 避免截断 XML 实体（&...;）
    const slice = buf.subarray(offset, split);
    const amp = slice.lastIndexOf(0x26); // '&'
    if (amp !== -1 && slice.indexOf(0x3b, amp) === -1) {
      split = offset + amp;
    }
    if (split <= offset) {
      // 极端情况：单字符或实体超长，硬切到安全 UTF-8 边界
      split = end;
      while (split > offset && (buf[split]! & 0xc0) === 0x80) split--;
      if (split <= offset) split = Math.min(buf.length, offset + maxBytes);
    }
    const piece = buf.subarray(offset, split).toString('utf8').trim();
    if (piece) out.push(piece);
    offset = split;
    while (offset < buf.length && (buf[offset] === 0x20 || buf[offset] === 0x0a || buf[offset] === 0x0d)) {
      offset++;
    }
  }
  return out;
}

// ───────────── 协议帧解析与编码 ─────────────

export function edgeDateString(date = new Date()): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${days[date.getUTCDay()]} ${months[date.getUTCMonth()]} ${pad(date.getUTCDate())} ${date.getUTCFullYear()} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`
  );
}

export function buildSpeechConfigFrame(timestamp: string): string {
  return (
    `X-Timestamp:${timestamp}\r\n` +
    `Content-Type:application/json; charset=utf-8\r\n` +
    `Path:speech.config\r\n\r\n` +
    `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"${EDGE_OUTPUT_FORMAT}"}}}}\r\n`
  );
}

export function buildSsmlFrame(requestId: string, timestamp: string, ssml: string): string {
  return (
    `X-RequestId:${requestId}\r\n` +
    `Content-Type:application/ssml+xml\r\n` +
    `X-Timestamp:${timestamp}Z\r\n` +
    `Path:ssml\r\n\r\n` +
    ssml
  );
}

export interface ParsedEdgeTextFrame {
  headers: Record<string, string>;
  body: string;
}

export function parseEdgeTextFrame(raw: string): ParsedEdgeTextFrame {
  const sep = raw.indexOf('\r\n\r\n');
  const headStr = sep === -1 ? raw : raw.slice(0, sep);
  const body = sep === -1 ? '' : raw.slice(sep + 4);
  const headers: Record<string, string> = {};
  for (const line of headStr.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return { headers, body };
}

export interface ParsedEdgeBinaryFrame {
  headers: Record<string, string>;
  audio: Buffer;
}

export function parseEdgeBinaryFrame(buf: Buffer): ParsedEdgeBinaryFrame {
  if (buf.length < 2) {
    throw new EdgeError('Edge 朗读返回了损坏的二进制帧（缺少头长度）', { reasonKey: 'edge-bad-frame' });
  }
  const headerLen = buf.readUInt16BE(0);
  if (2 + headerLen > buf.length) {
    throw new EdgeError('Edge 朗读返回了损坏的二进制帧（头长度越界）', { reasonKey: 'edge-bad-frame' });
  }
  const headStr = buf.subarray(2, 2 + headerLen).toString('utf8');
  const headers: Record<string, string> = {};
  for (const line of headStr.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  const audio = buf.subarray(2 + headerLen);
  return { headers, audio };
}

// ───────────── 错误类与 WebSocket 接口 ─────────────

export class EdgeError extends Error {
  readonly httpStatus?: number;
  readonly reasonKey: string;

  constructor(message: string, opts?: { httpStatus?: number; reasonKey?: string }) {
    super(message);
    this.name = 'EdgeError';
    this.httpStatus = opts?.httpStatus;
    this.reasonKey = opts?.reasonKey ?? (opts?.httpStatus ? `edge-http-${opts.httpStatus}` : 'edge-error');
  }
}

export interface EdgeWebSocketLike {
  send(data: string | Buffer): void;
  close(): void;
  terminate?(): void;
  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (data: RawData, isBinary: boolean) => void): this;
  on(event: 'unexpected-response', listener: (req: unknown, res: Pick<IncomingMessage, 'statusCode' | 'headers'> & { resume?: () => void }) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
}

export type EdgeWebSocketFactory = (url: string, headers: Record<string, string>) => EdgeWebSocketLike;

function resolveProxyUrl(): string | undefined {
  return process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || undefined;
}

function defaultCreateWebSocket(url: string, headers: Record<string, string>): EdgeWebSocketLike {
  const proxy = resolveProxyUrl();
  const agent = proxy ? new HttpsProxyAgent(proxy) : undefined;
  return new WebSocket(url, {
    headers,
    ...(agent ? { agent } : {}),
  }) as unknown as EdgeWebSocketLike;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(data);
}

export interface EdgeSpeechOptions {
  createWebSocket?: EdgeWebSocketFactory;
  timeoutMs?: number;
  /** 返回当前 unix 秒（测试可注入） */
  nowSec?: () => number;
}

export interface EdgeSynthesizeOptions {
  voice: string;
  speed?: number;
  pronunciation?: readonly SpeechPronunciationRule[];
  timeoutMs?: number;
  /** 每次选任务时求值，返回 true 表示后台预取（可给正式请求让路）；缺省为正式请求 */
  background?: () => boolean;
}

interface EdgeQueueTask {
  ssml: string;
  timeoutMs: number;
  background?: () => boolean;
  retriesLeft: number;
  resolve: (buf: Buffer) => void;
  reject: (err: unknown) => void;
}

export class EdgeSpeech {
  private readonly createWs: EdgeWebSocketFactory;
  private readonly timeoutMs: number;
  private readonly nowSec: () => number;
  private clockSkewSec = 0;
  private queue: EdgeQueueTask[] = [];
  private running = false;

  constructor(opts: EdgeSpeechOptions = {}) {
    this.createWs = opts.createWebSocket ?? defaultCreateWebSocket;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.nowSec = opts.nowSec ?? (() => Date.now() / 1000);
  }

  getClockSkewSec(): number {
    return this.clockSkewSec;
  }

  private currentUnixSec(): number {
    return this.nowSec() + this.clockSkewSec;
  }

  private buildWsUrl(connectionId: string): string {
    const gec = generateSecMsGecV2(this.currentUnixSec());
    return `${EDGE_WSS_URL}&ConnectionId=${connectionId}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}`;
  }

  private buildWsHeaders(): Record<string, string> {
    const muid = crypto.randomBytes(16).toString('hex').toUpperCase();
    return {
      ...EDGE_WSS_HEADERS,
      Cookie: `muid=${muid};`,
    };
  }

  /** 将文本合成为 MP3 Buffer（自动做发音词典替换、XML 转义与超长切分） */
  async synthesizeMp3(text: string, opts: EdgeSynthesizeOptions): Promise<Buffer> {
    const replaced = applyPronunciation(text, opts.pronunciation);
    const cleaned = removeIncompatibleChars(replaced).trim();
    if (!cleaned) {
      throw new EdgeError('Edge 朗读文本为空', { reasonKey: 'edge-empty-text' });
    }
    const escaped = escapeXml(cleaned);
    const chunks = splitEscapedByUtf8Bytes(escaped, MAX_CHUNK_UTF8_BYTES);
    const speed = opts.speed ?? 1.0;
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;

    const buffers: Buffer[] = [];
    for (const chunk of chunks) {
      const ssml = buildEdgeSsml(chunk, opts.voice, speed);
      const mp3 = await this.enqueueChunk(ssml, timeoutMs, opts.background);
      buffers.push(mp3);
    }
    return buffers.length === 1 ? buffers[0]! : Buffer.concat(buffers);
  }

  private enqueueChunk(ssml: string, timeoutMs: number, background?: () => boolean): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      this.queue.push({
        ssml,
        timeoutMs,
        background,
        retriesLeft: EDGE_TIMEOUT_RETRIES,
        resolve,
        reject,
      });
      this.drainQueue();
    });
  }

  private pickNextTask(): EdgeQueueTask | undefined {
    if (this.queue.length === 0) return undefined;
    let idx = this.queue.findIndex((t) => !t.background || !t.background());
    if (idx < 0) idx = 0;
    return this.queue.splice(idx, 1)[0];
  }

  private drainQueue(): void {
    if (this.running) return;
    this.running = true;
    void this.runQueueLoop();
  }

  private async runQueueLoop(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const task = this.pickNextTask();
        if (!task) break;
        try {
          const buf = await this.synthesizeChunkWithRetry(task.ssml, task.timeoutMs);
          task.resolve(buf);
        } catch (err) {
          if (err instanceof EdgeError && err.reasonKey === 'edge-timeout' && task.retriesLeft > 0) {
            task.retriesLeft -= 1;
            this.queue.unshift(task);
          } else {
            task.reject(err);
          }
        }
      }
    } finally {
      this.running = false;
      if (this.queue.length > 0) {
        this.drainQueue();
      }
    }
  }

  private async synthesizeChunkWithRetry(ssml: string, timeoutMs: number): Promise<Buffer> {
    let retried403 = false;
    while (true) {
      try {
        return await this.synthesizeChunkOnce(ssml, timeoutMs);
      } catch (err) {
        if (err instanceof Edge403Retryable && !retried403 && err.serverDateHeader) {
          const parsedMs = Date.parse(err.serverDateHeader);
          if (Number.isFinite(parsedMs)) {
            const serverSec = parsedMs / 1000;
            this.clockSkewSec += serverSec - this.currentUnixSec();
            retried403 = true;
            continue;
          }
        }
        if (err instanceof Edge403Retryable) {
          throw new EdgeError('Edge 朗读握手被拒绝（HTTP 403）', {
            httpStatus: 403,
            reasonKey: 'edge-http-403',
          });
        }
        throw err;
      }
    }
  }

  private synthesizeChunkOnce(ssml: string, timeoutMs: number): Promise<Buffer> {
    const connectionId = crypto.randomUUID().replace(/-/g, '');
    const requestId = crypto.randomUUID().replace(/-/g, '');
    const url = this.buildWsUrl(connectionId);
    const headers = this.buildWsHeaders();

    return new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      let turnEnded = false;
      const audioChunks: Buffer[] = [];
      let ws: EdgeWebSocketLike;

      const finish = (err: Error | null, result?: Buffer) => {
        if (settled) return;
        settled = true;
        clearTimeout(idleTimer);
        clearTimeout(totalTimer);
        try {
          if (err && ws?.terminate) ws.terminate();
          else ws?.close();
        } catch {
          // ignore close errors
        }
        if (err) reject(err);
        else resolve(result!);
      };

      const onTimeout = (ms: number) =>
        finish(new EdgeError(`Edge 朗读超时（>${Math.round(ms / 1000)} 秒）`, { reasonKey: 'edge-timeout' }));
      const idleTimer = setTimeout(() => onTimeout(timeoutMs), timeoutMs);
      const totalTimer = setTimeout(() => onTimeout(MAX_REQUEST_MS), MAX_REQUEST_MS);

      try {
        ws = this.createWs(url, headers);
      } catch (e) {
        finish(new EdgeError(`Edge 朗读建立连接失败：${e instanceof Error ? e.message : String(e)}`, { reasonKey: 'edge-connect' }));
        return;
      }

      ws.on('open', () => {
        if (settled) return;
        idleTimer.refresh();
        try {
          const ts = edgeDateString();
          ws.send(buildSpeechConfigFrame(ts));
          ws.send(buildSsmlFrame(requestId, ts, ssml));
        } catch (e) {
          finish(new EdgeError(`Edge 朗读发送请求失败：${e instanceof Error ? e.message : String(e)}`, { reasonKey: 'edge-send' }));
        }
      });

      ws.on('unexpected-response', (_req, res) => {
        res.resume?.();
        const status = res.statusCode ?? 0;
        if (status === 403) {
          const dateRaw = res.headers?.date;
          const dateHeader = Array.isArray(dateRaw) ? dateRaw[0] : dateRaw;
          finish(new Edge403Retryable(dateHeader));
        } else {
          finish(new EdgeError(`Edge 朗读握手失败（HTTP ${status}）`, { httpStatus: status || undefined, reasonKey: `edge-http-${status}` }));
        }
      });

      ws.on('message', (data, isBinary) => {
        if (settled) return;
        idleTimer.refresh();
        try {
          if (!isBinary) {
            const text = typeof data === 'string' ? data : rawDataToBuffer(data).toString('utf8');
            const { headers: msgHeaders } = parseEdgeTextFrame(text);
            const p = msgHeaders.Path;
            if (p === 'turn.end') {
              turnEnded = true;
              if (audioChunks.length === 0) {
                finish(new EdgeError('Edge 朗读未返回音频数据', { reasonKey: 'edge-no-audio' }));
              } else {
                finish(null, Buffer.concat(audioChunks));
              }
            }
            return;
          }
          const buf = rawDataToBuffer(data);
          const { headers: binHeaders, audio } = parseEdgeBinaryFrame(buf);
          if (binHeaders.Path !== 'audio') {
            finish(new EdgeError(`Edge 朗读返回了未知二进制通道：${binHeaders.Path ?? '空'}`, { reasonKey: 'edge-bad-path' }));
            return;
          }
          const contentType = binHeaders['Content-Type'];
          if (contentType && contentType !== 'audio/mpeg') {
            finish(new EdgeError(`Edge 朗读返回了意外的音频格式：${contentType}`, { reasonKey: 'edge-bad-mime' }));
            return;
          }
          if (!contentType) {
            if (audio.length === 0) return;
            finish(new EdgeError('Edge 朗读返回了缺少 Content-Type 的音频帧', { reasonKey: 'edge-bad-mime' }));
            return;
          }
          if (audio.length > 0) {
            audioChunks.push(audio);
          }
        } catch (e) {
          finish(e instanceof Error ? e : new EdgeError(String(e)));
        }
      });

      ws.on('error', (err) => {
        finish(new EdgeError(`Edge 朗读连接异常：${err.message}`, { reasonKey: 'edge-ws-error' }));
      });

      ws.on('close', (code) => {
        if (settled) return;
        if (!turnEnded) {
          if (audioChunks.length > 0) {
            finish(new EdgeError(`Edge 朗读连接提前关闭，音频不完整（code=${code}）`, { reasonKey: 'edge-incomplete' }));
          } else {
            finish(new EdgeError(`Edge 朗读连接在返回音频前关闭（code=${code}）`, { reasonKey: 'edge-closed' }));
          }
        }
      });
    });
  }
}

class Edge403Retryable extends Error {
  readonly serverDateHeader?: string;
  constructor(serverDateHeader?: string) {
    super('Edge 403');
    this.name = 'Edge403Retryable';
    this.serverDateHeader = serverDateHeader;
  }
}
