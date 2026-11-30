import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateSession } from './kirocli.js';

describe('migrate/kirocli', () => {
  let root: string;
  let prevEnv: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mig-kiro-'));
    prevEnv = process.env.COSYEE_KIROCLI_DIR;
    process.env.COSYEE_KIROCLI_DIR = root;
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.COSYEE_KIROCLI_DIR;
    else process.env.COSYEE_KIROCLI_DIR = prevEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('copies session dir (skipping .lock), updates session-index, copies prompt and merges compact state', async () => {
    const sid = 'sess_a7f417d1-770c-4cf0-84ba-ce3bc32fc30f';
    const bucket = 'd2b7a124bb0975fa';
    const dirA = path.join(root, 'accA');
    const dirB = path.join(root, 'accB');

    fs.mkdirSync(path.join(dirA, 'sessions', bucket, sid), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'sessions', bucket, sid, 'session.json'), '{"id":"' + sid + '"}');
    fs.writeFileSync(path.join(dirA, 'sessions', bucket, sid, 'messages.jsonl'), '{"role":"user"}\n');
    fs.writeFileSync(path.join(dirA, 'sessions', bucket, sid, '.lock'), '');

    fs.mkdirSync(path.join(dirA, 'session-index'), { recursive: true });
    fs.writeFileSync(
      path.join(dirA, 'session-index', `${bucket}.jsonl`),
      JSON.stringify({ op: 'add', sessionPath: `${bucket}/${sid}`, at: 1700000000000 }) + '\n',
    );

    fs.mkdirSync(path.join(dirA, 'cosyee-session-prompts'), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'cosyee-session-prompts', `${sid}.txt`), 'custom agent prompt');
    fs.writeFileSync(
      path.join(dirA, 'cosyee-compact.json'),
      JSON.stringify({ windows: { 'claude-sonnet-4': 200000 }, sessions: { [sid]: 'claude-sonnet-4' } }),
    );

    // 目标账号已有其它会话缓存
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(
      path.join(dirB, 'cosyee-compact.json'),
      JSON.stringify({ windows: { auto: 150000 }, sessions: { sess_other: 'auto' } }),
    );

    const res = await migrateSession({ sessionId: sid, cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(res).toEqual({ ok: true, sessionId: sid });

    // 复制了会话内容并跳过了 .lock
    expect(fs.readFileSync(path.join(dirB, 'sessions', bucket, sid, 'session.json'), 'utf8')).toContain(sid);
    expect(fs.readFileSync(path.join(dirB, 'sessions', bucket, sid, 'messages.jsonl'), 'utf8')).toBe('{"role":"user"}\n');
    expect(fs.existsSync(path.join(dirB, 'sessions', bucket, sid, '.lock'))).toBe(false);

    // session-index 已追加且重复迁移不重复写
    const idxLines = fs.readFileSync(path.join(dirB, 'session-index', `${bucket}.jsonl`), 'utf8').trim().split('\n');
    expect(idxLines).toHaveLength(1);
    expect(JSON.parse(idxLines[0]!)).toEqual({ op: 'add', sessionPath: `${bucket}/${sid}`, at: 1700000000000 });

    const res2 = await migrateSession({ sessionId: sid, cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(res2).toEqual({ ok: true, sessionId: sid });
    const idxLines2 = fs.readFileSync(path.join(dirB, 'session-index', `${bucket}.jsonl`), 'utf8').trim().split('\n');
    expect(idxLines2).toHaveLength(1);

    // Cosyee 提示词与 compact 状态已同步
    expect(fs.readFileSync(path.join(dirB, 'cosyee-session-prompts', `${sid}.txt`), 'utf8')).toBe('custom agent prompt');
    expect(JSON.parse(fs.readFileSync(path.join(dirB, 'cosyee-compact.json'), 'utf8'))).toEqual({
      windows: { auto: 150000, 'claude-sonnet-4': 200000 },
      sessions: { sess_other: 'auto', [sid]: 'claude-sonnet-4' },
    });

    // 源目录未删
    expect(fs.existsSync(path.join(dirA, 'sessions', bucket, sid, 'session.json'))).toBe(true);
  });

  it('returns ok:false when source session is missing or IDs are invalid', async () => {
    const r1 = await migrateSession({ sessionId: 'sess_missing', cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(r1.ok).toBe(false);

    const r2 = await migrateSession({ sessionId: '../escape', cwd: 'F:/Cosyee', fromAccountId: 'accA', toAccountId: 'accB' });
    expect(r2.ok).toBe(false);

    const r3 = await migrateSession({ sessionId: 'sess_ok', cwd: 'F:/Cosyee', fromAccountId: '../bad', toAccountId: 'accB' });
    expect(r3.ok).toBe(false);
  });
});
