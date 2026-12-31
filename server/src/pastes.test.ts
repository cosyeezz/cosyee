import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pasteDigest, savePaste } from './pastes.js';
import { saveUpload, sweepUploads, UPLOAD_TTL } from './uploads.js';

function upload(...chunks: string[]) {
  const req = Object.assign(Readable.from(chunks.map(s => Buffer.from(s))), { headers: {} });
  return saveUpload(req as IncomingMessage, 'same.txt');
}

describe('pasteDigest', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-digest-'));
    vi.stubEnv('COSYEE_HOME', tmp);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('全局和项目粘贴与分块上传按内容复用 SHA-256，查询不回读、不重算', async () => {
    const data = Buffer.from('GIF89a123');
    const expected = crypto.createHash('sha256').update(data).digest('hex');
    const files = [await savePaste(data), await savePaste(data, 'image/gif', tmp), await upload('GIF89a', '123')];
    const hash = vi.spyOn(crypto, 'createHash');
    const read = vi.spyOn(fs, 'readFileSync');
    for (const file of files) {
      expect(pasteDigest(file)).toBe(expected);
      expect(pasteDigest(file)).toBe(expected);
    }
    expect(hash).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('同名异内容不合并，原路径等长改写、清理和未知路径不返回旧摘要', async () => {
    const a = await upload('abc');
    const b = await upload('xyz');
    expect(pasteDigest(a)).toBeDefined();
    expect(pasteDigest(b)).toBeDefined();
    expect(pasteDigest(a)).not.toBe(pasteDigest(b));
    fs.writeFileSync(a, 'def');
    fs.utimesSync(a, 1, 1);
    expect(pasteDigest(a)).toBeUndefined();
    expect(await sweepUploads(Date.now() + UPLOAD_TTL + 1000)).toBe(2);
    expect(pasteDigest(b)).toBeUndefined();
    const stat = vi.spyOn(fs, 'lstatSync');
    expect(pasteDigest(b)).toBeUndefined();
    expect(pasteDigest(path.join(tmp, 'unknown'))).toBeUndefined();
    expect(stat).not.toHaveBeenCalled();
  });
});
