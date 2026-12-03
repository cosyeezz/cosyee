import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeDoubaoApiKey } from './config.js';
import { DoubaoError, DoubaoSpeech } from './doubao.js';
import { Doubao3Speech, Speech } from './index.js';
import { classifyPreviewError } from './preview.js';
import { SpeechUsageStore } from './usage.js';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-speech-preview-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('classifyPreviewError', () => {
  it('tts3 分类覆盖 denied / not-found / key / quota / other', () => {
    expect(
      classifyPreviewError(
        'tts3',
        new DoubaoError('voice denied', { reasonKey: 'tts3:voice_access_denied', logid: 'req-1' }),
      ),
    ).toEqual({ code: 'denied', error: '该音色未开通', logid: 'req-1' });

    expect(
      classifyPreviewError('tts3', new DoubaoError('forbidden', { httpStatus: 403 })),
    ).toEqual({ code: 'denied', error: '该音色未开通' });

    expect(
      classifyPreviewError(
        'tts3',
        new DoubaoError('not found', { reasonKey: 'tts3:voice_not_found' }),
      ),
    ).toEqual({ code: 'not-found', error: '音色不存在' });

    expect(
      classifyPreviewError('tts3', new DoubaoError('http 404', { httpStatus: 404 })),
    ).toEqual({ code: 'not-found', error: '音色不存在' });

    expect(
      classifyPreviewError('tts3', new DoubaoError('unauthorized', { httpStatus: 401 })),
    ).toEqual({ code: 'key', error: 'API Key 无效' });

    expect(
      classifyPreviewError('tts3', new DoubaoError('payment required', { httpStatus: 402 })),
    ).toEqual({ code: 'quota', error: '额度不足或已停用' });

    expect(
      classifyPreviewError('tts3', new DoubaoError('limit', { reasonKey: 'tts3:quota_exceeded' })),
    ).toEqual({ code: 'quota', error: '额度不足或已停用' });

    expect(
      classifyPreviewError('tts3', new DoubaoError('insufficient balance on account')),
    ).toEqual({ code: 'quota', error: '额度不足或已停用' });

    const longMsg = 'x'.repeat(200);
    const other = classifyPreviewError('tts3', new Error(longMsg));
    expect(other.code).toBe('other');
    expect(other.error.length).toBeLessThanOrEqual(120);
  });

  it('tts2 分类覆盖 denied / not-found / key / other', () => {
    expect(
      classifyPreviewError(
        'tts2',
        new DoubaoError('access denied', { code: 45000030, httpStatus: 403, logid: 'log-2' }),
      ),
    ).toEqual({ code: 'denied', error: '该音色未开通', logid: 'log-2' });

    expect(
      classifyPreviewError('tts2', new DoubaoError('invalid speaker', { code: 45000001 })),
    ).toEqual({ code: 'not-found', error: '音色不存在' });

    expect(
      classifyPreviewError('tts2', new DoubaoError('http 401', { httpStatus: 401 })),
    ).toEqual({ code: 'key', error: 'API Key 无效' });

    expect(
      classifyPreviewError('tts2', new DoubaoError('http 403', { httpStatus: 403 })),
    ).toEqual({ code: 'key', error: 'API Key 无效' });

    expect(
      classifyPreviewError('tts2', new DoubaoError('invalid auth token')),
    ).toEqual({ code: 'key', error: 'API Key 无效' });

    expect(
      classifyPreviewError('tts2', new DoubaoError('bad api key')),
    ).toEqual({ code: 'key', error: 'API Key 无效' });

    expect(
      classifyPreviewError('tts2', new DoubaoError('服务内部错误', { httpStatus: 500 })),
    ).toEqual({ code: 'other', error: '服务内部错误' });
  });
});

describe('DoubaoSpeech 非 2xx 响应体解析错误码', () => {
  it('非 2xx JSON/NDJSON 响应解析出 code 后抛出带 code 的 DoubaoError', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ code: 45000030, message: 'speaker not authorized' }), {
        status: 403,
        headers: { 'x-tt-logid': 'log-45000030' },
      }),
    );
    const doubao = new DoubaoSpeech({ fetch: fetchMock as unknown as typeof fetch });
    let caught: unknown;
    try {
      await doubao.synthesizePcm('你好', { apiKey: 'k', voice: 'v', speed: 1 });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DoubaoError);
    expect((caught as DoubaoError).code).toBe(45000030);
    expect((caught as DoubaoError).httpStatus).toBe(403);
    expect((caught as DoubaoError).logid).toBe('log-45000030');
    expect(classifyPreviewError('tts2', caught).code).toBe('denied');
  });

  it('非 2xx 纯文本响应保持原 HTTP 错误行为', async () => {
    const fetchMock = vi.fn(async () =>
      new Response('Bad Gateway', { status: 502, headers: { 'x-tt-logid': 'log-502' } }),
    );
    const doubao = new DoubaoSpeech({ fetch: fetchMock as unknown as typeof fetch });
    let caught: unknown;
    try {
      await doubao.synthesizePcm('你好', { apiKey: 'k', voice: 'v', speed: 1 });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DoubaoError);
    expect((caught as DoubaoError).code).toBeUndefined();
    expect((caught as DoubaoError).httpStatus).toBe(502);
    expect((caught as DoubaoError).reasonKey).toBe('http:502');
  });
});

describe('Speech.test 临时试听分支', () => {
  it('无 API Key 时返回 code=key', async () => {
    const dir = makeTempDir();
    const speech = new Speech({
      keyFile: path.join(dir, 'doubao.json'),
      usageFile: path.join(dir, 'usage.json'),
    });
    const res = await speech.test({ engine: 'tts3', voice: 'zh_female_xiaohe_uranus_bigtts' });
    expect(res).toEqual({
      ok: false,
      provider: 'doubao',
      engine: 'tts3',
      code: 'key',
      error: '未配置豆包 API Key',
    });
  });

  it('引擎用量已停用时返回 code=quota', async () => {
    const dir = makeTempDir();
    const keyFile = path.join(dir, 'doubao.json');
    const usageFile = path.join(dir, 'usage.json');
    writeDoubaoApiKey('test-key', keyFile);
    const usage = new SpeechUsageStore({ file: usageFile });
    usage.calibrate('tts3', 0);

    const speech = new Speech({ keyFile, usage });
    const res = await speech.test({ engine: 'tts3', voice: 'zh_female_xiaohe_uranus_bigtts' });
    expect(res).toEqual({
      ok: false,
      provider: 'doubao',
      engine: 'tts3',
      code: 'quota',
      error: '额度不足或已停用',
    });
  });

  it('tts3 试听成功返回 base64 WAV、夹速截字并记录用量，不改设置', async () => {
    const dir = makeTempDir();
    const keyFile = path.join(dir, 'doubao.json');
    const usageFile = path.join(dir, 'usage.json');
    writeDoubaoApiKey('test-key', keyFile);

    const wavBuf = Buffer.from('RIFFtestwav');
    const doubao3 = new Doubao3Speech();
    const synthSpy = vi
      .spyOn(doubao3, 'synthesizeWav')
      .mockResolvedValue({ wav: wavBuf, requestId: 'req-preview-3' });

    const speech = new Speech({ keyFile, usageFile, doubao3 });
    speech.updateSettings({ pronunciation: [{ word: 'Cosyee', say: '扣西' }] });
    const beforeVoice = speech.getSettings().voice3;

    const longText = '测'.repeat(80);
    const res = await speech.test({
      engine: 'tts3',
      voice: 'zh_custom_voice',
      speed: 5.0,
      text: longText,
    });

    expect(res).toEqual({
      ok: true,
      provider: 'doubao',
      engine: 'tts3',
      logid: 'req-preview-3',
      audio: `data:audio/wav;base64,${wavBuf.toString('base64')}`,
    });
    expect(synthSpy).toHaveBeenCalledTimes(1);
    const [seg, params] = synthSpy.mock.calls[0]!;
    expect(seg).toEqual({ text: `${'测'.repeat(60)}。`, pause: 'sentence' });
    expect(params).toEqual({
      apiKey: 'test-key',
      voice: 'zh_custom_voice',
      speed: 2.0,
      pronunciation: [{ word: 'Cosyee', say: '扣西' }],
    });
    expect(speech.getSettings().voice3).toBe(beforeVoice);
    expect(speech.getUsage().items.tts3.used).toBeGreaterThan(0);
  });

  it('tts2 试听失败返回分类错误且不污染 cloudError', async () => {
    const dir = makeTempDir();
    const keyFile = path.join(dir, 'doubao.json');
    const usageFile = path.join(dir, 'usage.json');
    writeDoubaoApiKey('test-key', keyFile);

    const doubao = new DoubaoSpeech();
    vi.spyOn(doubao, 'synthesizeWav').mockRejectedValue(
      new DoubaoError('bad speaker', { code: 45000001, logid: 'log-bad-speaker' }),
    );

    const speech = new Speech({ keyFile, usageFile, doubao });
    expect(speech.status().cloud).toBe('ok');

    const res = await speech.test({ engine: 'tts2', voice: 'bad_voice', speed: 0.1 });
    expect(res).toEqual({
      ok: false,
      provider: 'doubao',
      engine: 'tts2',
      code: 'not-found',
      error: '音色不存在',
      logid: 'log-bad-speaker',
    });
    expect(speech.status().cloud).toBe('ok');
    expect(speech.status().cloudError).toBeUndefined();
  });
});
