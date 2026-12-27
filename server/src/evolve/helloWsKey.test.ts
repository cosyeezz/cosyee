import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { encodeCwd } from '../engine/shared/pathIds.js';
import { helloWsKeyOf } from './helloWsKey.js';

describe('helloWsKeyOf', () => {
  it('helloWsKeyOf：不存在的目录返回 null；非 git 目录用自身路径', () => {
    expect(helloWsKeyOf(path.join(os.tmpdir(), 'no-such-dir-for-hello-ws'))).toBeNull();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hello-ws-'));
    try {
      const key = helloWsKeyOf(dir);
      expect(key).toBe(encodeCwd(path.resolve(dir).replace(/^[a-z]:/, (d) => d.toUpperCase())));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
