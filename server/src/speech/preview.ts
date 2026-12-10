// 语音临时试听（不修改已保存设置、不影响全局 cloudError 状态）及错误分类。
import type {
  SpeechSettings,
  SpeechTestErrorCode,
  SpeechTestOptions,
  SpeechTestResult,
} from '@cosyee/shared';
import { DoubaoError, type DoubaoSpeech } from './doubao.js';
import type { Doubao3Speech } from './doubao3.js';
import type { EdgeSpeech } from './edge.js';
import type { SpeechSegment } from './text.js';
import { type SpeechUsageStore, countTts2Chars, countTts3Chars } from './usage.js';

export type PreviewEngine = 'edge' | 'tts3' | 'tts2';

export interface PreviewSpeechDeps {
  getSettings(): SpeechSettings;
  getApiKey(): string | null;
  edge: Pick<EdgeSpeech, 'synthesizeMp3'>;
  doubao: Pick<DoubaoSpeech, 'synthesizeWav'>;
  doubao3: Pick<Doubao3Speech, 'synthesizeWav'>;
  usage: Pick<SpeechUsageStore, 'view' | 'record'>;
  defaultText: string;
}

export interface PreviewErrorInfo {
  code: SpeechTestErrorCode;
  error: string;
  logid?: string;
}

const PREVIEW_ERROR_TEXT: Record<Exclude<SpeechTestErrorCode, 'other'>, string> = {
  denied: '该音色未开通',
  'not-found': '音色不存在',
  key: 'API Key 无效',
  quota: '额度不足或已停用',
};

const MAX_PREVIEW_TEXT_LEN = 60;
const MAX_OTHER_ERROR_LEN = 120;

export function hasPreviewOverride(
  opts?: SpeechTestOptions,
): opts is SpeechTestOptions & { engine: PreviewEngine; voice: string } {
  return (
    (opts?.engine === 'edge' || opts?.engine === 'tts3' || opts?.engine === 'tts2') &&
    typeof opts.voice === 'string' &&
    opts.voice.trim().length > 0
  );
}

/** 将豆包 3.0 / 2.0 试听失败归类为前端可直接提示的错误码和简短中文说明 */
export function classifyPreviewError(engine: PreviewEngine, err: unknown): PreviewErrorInfo {
  const isDoubao = err instanceof DoubaoError;
  const logid = isDoubao ? err.logid : undefined;
  const httpStatus = isDoubao ? err.httpStatus : undefined;
  const reasonKey = isDoubao ? err.reasonKey : '';
  const codeNum = isDoubao ? err.code : undefined;
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');

  let code: SpeechTestErrorCode = 'other';
  if (engine === 'edge') {
    if (/not-found|no-audio|未返回音频/i.test(rawMessage)) {
      code = 'not-found';
    }
  } else if (engine === 'tts3') {
    if (reasonKey === 'tts3:voice_access_denied' || httpStatus === 403) {
      code = 'denied';
    } else if (reasonKey === 'tts3:voice_not_found' || httpStatus === 404) {
      code = 'not-found';
    } else if (httpStatus === 401) {
      code = 'key';
    } else if (
      httpStatus === 402 ||
      /quota|insufficient|balance/i.test(reasonKey) ||
      /quota|insufficient|balance/i.test(rawMessage)
    ) {
      code = 'quota';
    }
  } else {
    if (codeNum === 45000030) {
      code = 'denied';
    } else if (codeNum === 45000001) {
      code = 'not-found';
    } else if (
      httpStatus === 401 ||
      httpStatus === 403 ||
      /auth|token|key/i.test(rawMessage)
    ) {
      code = 'key';
    }
  }

  const error =
    code === 'other'
      ? rawMessage.trim().slice(0, MAX_OTHER_ERROR_LEN) || '试听失败'
      : PREVIEW_ERROR_TEXT[code];

  return { code, error, ...(logid ? { logid } : {}) };
}

/** 使用临时指定的引擎、音色与语速合成试听音频（data:audio/wav;base64,... 或 data:audio/mpeg;base64,...） */
export async function runSpeechPreview(
  deps: PreviewSpeechDeps,
  opts: SpeechTestOptions & { engine: PreviewEngine; voice: string },
): Promise<SpeechTestResult> {
  const engine = opts.engine;
  const voice = opts.voice.trim();
  const settings = deps.getSettings();

  const rawSpeed =
    typeof opts.speed === 'number' && Number.isFinite(opts.speed) ? opts.speed : settings.speed;
  const speed = Math.max(0.5, Math.min(2.0, rawSpeed));
  const rawText = typeof opts.text === 'string' ? opts.text.trim() : '';
  const clipped = (rawText.length > 0 ? rawText : deps.defaultText).slice(0, MAX_PREVIEW_TEXT_LEN);
  // 不带句末标点的极短句（如「你好」）豆包会报「No readable text」，补一个句号
  const text = /[。！？.!?]$/.test(clipped) ? clipped : `${clipped}。`;

  if (engine === 'edge') {
    try {
      const mp3 = await deps.edge.synthesizeMp3(text, {
        voice,
        speed,
        pronunciation: settings.pronunciation,
      });
      return {
        ok: true,
        provider: 'doubao',
        engine: 'edge',
        audio: `data:audio/mpeg;base64,${mp3.toString('base64')}`,
      };
    } catch (e) {
      const info = classifyPreviewError('edge', e);
      return {
        ok: false,
        provider: 'doubao',
        engine: 'edge',
        code: info.code,
        error: info.error,
      };
    }
  }

  const apiKey = deps.getApiKey();
  if (!apiKey) {
    return {
      ok: false,
      provider: 'doubao',
      engine,
      code: 'key',
      error: '未配置豆包 API Key',
    };
  }

  const usageView = deps.usage.view(settings);
  if (usageView.items[engine].stopped) {
    return {
      ok: false,
      provider: 'doubao',
      engine,
      code: 'quota',
      error: PREVIEW_ERROR_TEXT.quota,
    };
  }

  const seg: SpeechSegment = { text, pause: 'sentence' };

  try {
    if (engine === 'tts3') {
      const res = await deps.doubao3.synthesizeWav(seg, {
        apiKey,
        voice,
        speed,
        pronunciation: settings.pronunciation,
      });
      deps.usage.record('tts3', countTts3Chars(text));
      return {
        ok: true,
        provider: 'doubao',
        engine: 'tts3',
        ...(res.requestId ? { logid: res.requestId } : {}),
        audio: `data:audio/wav;base64,${res.wav.toString('base64')}`,
      };
    }

    const res = await deps.doubao.synthesizeWav(seg, {
      apiKey,
      voice,
      speed,
    });
    deps.usage.record('tts2', countTts2Chars(text));
    return {
      ok: true,
      provider: 'doubao',
      engine: 'tts2',
      ...(res.logid ? { logid: res.logid } : {}),
      audio: `data:audio/wav;base64,${res.wav.toString('base64')}`,
    };
  } catch (e) {
    const info = classifyPreviewError(engine, e);
    return {
      ok: false,
      provider: 'doubao',
      engine,
      code: info.code,
      error: info.error,
      ...(info.logid ? { logid: info.logid } : {}),
    };
  }
}
