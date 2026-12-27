import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeCwd } from '../../engine/shared/pathIds.js';
import { migrateSession } from './claude.js';

describe('migrate/claude', () => {
  let root: string;
  let prevEnv: string | undefined;

  beforeEach(() => {
    prevEnv = process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mig-claude-test-'));
    process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = root;
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR;
    else process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = prevEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('copies session jsonl and auxiliary files without deleting source', async () => {
    const sid = '11111111-2222-3333-4444-555555555555';
    const cwd = path.join(root, 'workspace', 'proj');
    const enc = encodeCwd(cwd);
    const accA = path.join(root, 'default');
    const accB = path.join(root, 'acc-b');

    fs.mkdirSync(path.join(accA, 'projects', enc, sid, 'tool-results'), { recursive: true });
    fs.mkdirSync(path.join(accA, 'session-env', sid), { recursive: true });
    fs.mkdirSync(path.join(accA, 'file-history', sid), { recursive: true });
    fs.mkdirSync(path.join(accA, 'tasks', sid), { recursive: true });
    fs.mkdirSync(path.join(accA, 'todos'), { recursive: true });

    const jsonlContent = '{"type":"session-owner","accountUuid":"aaa","sessionId":"' + sid + '"}\n{"type":"user","message":"hi"}\n';
    fs.writeFileSync(path.join(accA, 'projects', enc, `${sid}.jsonl`), jsonlContent);
    fs.writeFileSync(path.join(accA, 'projects', enc, sid, 'tool-results', 't1.txt'), 'tool output');
    fs.writeFileSync(path.join(accA, 'session-env', sid, 'env.json'), '{}');
    fs.writeFileSync(path.join(accA, 'file-history', sid, 'snap1'), 'snap');
    fs.writeFileSync(path.join(accA, 'tasks', sid, '1.json'), '{"id":1}');
    fs.writeFileSync(path.join(accA, 'todos', `${sid}-agent-1.json`), '[]');
    fs.writeFileSync(path.join(accA, 'todos', 'other-session-agent-1.json'), '[]');

    const res = await migrateSession({ sessionId: sid, cwd, fromAccountId: 'default', toAccountId: 'acc-b' });
    expect(res).toEqual({ ok: true, sessionId: sid });

    // Target has all copied files
    expect(fs.readFileSync(path.join(accB, 'projects', enc, `${sid}.jsonl`), 'utf8')).toBe(jsonlContent);
    expect(fs.readFileSync(path.join(accB, 'projects', enc, sid, 'tool-results', 't1.txt'), 'utf8')).toBe('tool output');
    expect(fs.readFileSync(path.join(accB, 'session-env', sid, 'env.json'), 'utf8')).toBe('{}');
    expect(fs.readFileSync(path.join(accB, 'file-history', sid, 'snap1'), 'utf8')).toBe('snap');
    expect(fs.readFileSync(path.join(accB, 'tasks', sid, '1.json'), 'utf8')).toBe('{"id":1}');
    expect(fs.readFileSync(path.join(accB, 'todos', `${sid}-agent-1.json`), 'utf8')).toBe('[]');
    // Unrelated todos are not copied
    expect(fs.existsSync(path.join(accB, 'todos', 'other-session-agent-1.json'))).toBe(false);
    // Source files remain untouched
    expect(fs.existsSync(path.join(accA, 'projects', enc, `${sid}.jsonl`))).toBe(true);
  });

  it('overwrites older target file when switching back and forth', async () => {
    const sid = '22222222-2222-3333-4444-555555555555';
    const cwd = path.join(root, 'ws');
    const enc = encodeCwd(cwd);
    const accA = path.join(root, 'acc-a');
    const accB = path.join(root, 'acc-b');

    fs.mkdirSync(path.join(accA, 'projects', enc), { recursive: true });
    fs.writeFileSync(path.join(accA, 'projects', enc, `${sid}.jsonl`), 'turn1\n');

    expect(await migrateSession({ sessionId: sid, cwd, fromAccountId: 'acc-a', toAccountId: 'acc-b' })).toEqual({ ok: true, sessionId: sid });
    // B progresses to turn2
    fs.writeFileSync(path.join(accB, 'projects', enc, `${sid}.jsonl`), 'turn1\nturn2\n');
    // Switch back B -> A
    expect(await migrateSession({ sessionId: sid, cwd, fromAccountId: 'acc-b', toAccountId: 'acc-a' })).toEqual({ ok: true, sessionId: sid });
    expect(fs.readFileSync(path.join(accA, 'projects', enc, `${sid}.jsonl`), 'utf8')).toBe('turn1\nturn2\n');
  });

  it('falls back to scanning projects/ if cwd encoding does not match directly', async () => {
    const sid = '33333333-2222-3333-4444-555555555555';
    const accA = path.join(root, 'acc-a');
    const accB = path.join(root, 'acc-b');
    fs.mkdirSync(path.join(accA, 'projects', 'custom-encoded-dir'), { recursive: true });
    fs.writeFileSync(path.join(accA, 'projects', 'custom-encoded-dir', `${sid}.jsonl`), 'data\n');

    const res = await migrateSession({ sessionId: sid, cwd: '/some/other/path', fromAccountId: 'acc-a', toAccountId: 'acc-b' });
    expect(res).toEqual({ ok: true, sessionId: sid });
    expect(fs.readFileSync(path.join(accB, 'projects', 'custom-encoded-dir', `${sid}.jsonl`), 'utf8')).toBe('data\n');
  });

  it('returns ok:false when session file is missing or ids are invalid', async () => {
    const missing = await migrateSession({
      sessionId: '44444444-2222-3333-4444-555555555555',
      cwd: '/tmp/x',
      fromAccountId: 'acc-a',
      toAccountId: 'acc-b',
    });
    expect(missing.ok).toBe(false);

    const badSid = await migrateSession({
      sessionId: '../escape',
      cwd: '/tmp/x',
      fromAccountId: 'acc-a',
      toAccountId: 'acc-b',
    });
    expect(badSid.ok).toBe(false);

    const badAcc = await migrateSession({
      sessionId: '44444444-2222-3333-4444-555555555555',
      cwd: '/tmp/x',
      fromAccountId: '../evil',
      toAccountId: 'acc-b',
    });
    expect(badAcc.ok).toBe(false);
  });

  it('returns ok:true as no-op when fromAccountId equals toAccountId', async () => {
    const sid = '55555555-2222-3333-4444-555555555555';
    expect(await migrateSession({ sessionId: sid, cwd: '/tmp', fromAccountId: 'default', toAccountId: 'default' })).toEqual({ ok: true, sessionId: sid });
  });
});
