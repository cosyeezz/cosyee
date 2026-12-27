import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { cwd, directoryFixture, epoch, mixedDirectory, question } from './directoryFixture.js';

it('双根按活动时间交错排序，标题区分覆盖、空记录和未导入；单查和集合的可见性不同', async () => {
  const { get, sessions, write, dots, pins } = mixedDirectory();
  vi.spyOn(Date, 'now').mockReturnValue(epoch);
  const base = { cwd, dot: null, running: false, pinned: null };
  const claude = { ...base, id: 'claude', engine: 'claude', lastActiveAt: epoch + 1100, title: '手工', lastModel: 'synthetic', dot: 'running', running: true, pinned: 'manual' };
  const agy = { ...base, id: 'agy', engine: 'agy', lastActiveAt: epoch + 2000, title: '问题 agy', accountMissing: true, dot: 'waiting', running: true, pinned: 'manual' };
  const rows = [
    { ...base, id: 'dsh', engine: 'dsh', lastActiveAt: epoch + 7000, title: '旧 dsh', origin: { kind: 'handoff', sessionId: 'claude' } },
    { ...base, id: 'codebuddy', engine: 'codebuddy', lastActiveAt: epoch + 6000, title: '旧 codebuddy', dot: 'running', running: true },
    { ...base, id: 'kirocli', engine: 'kirocli', lastActiveAt: epoch + 5000, title: '旧 kirocli', dot: 'retry' },
    { ...base, id: 'codex', engine: 'codex', lastActiveAt: epoch + 4000, title: '旧 codex', dot: 'error' },
    { ...base, id: 'pi', engine: 'pi', lastActiveAt: epoch + 3000, title: '旧 pi', account: 'paused', accountMissing: true, persistent: 2 },
    agy, claude,
  ];
  expect(await get('sessions')).toStrictEqual(rows);
  for (const row of rows) expect(await sessions.get(row.id, cwd)).toEqual(row);
  expect(await sessions.get('stage', cwd)).toEqual({ ...base, id: 'stage', engine: 'claude', lastActiveAt: epoch + 8000, title: '旧 stage', hidden: true, skillOpt: { target: 'skill:cosyee:browser', stage: 'struct' } });
  expect(await sessions.get('released', cwd)).toEqual({ ...base, id: 'released', engine: 'claude', lastActiveAt: epoch + 10000, title: '旧 released' });
  for (const id of ['removed', 'gone', 'new', 'missing']) expect(await sessions.get(id, cwd)).toBeNull();
  expect(sessions.placeholder('removed', cwd)).toBeNull();
  expect(await get('deleted')).toStrictEqual([
    { id: 'gone', cwd, title: '文件已丢失', deletedAt: 3 },
    { id: 'removed', cwd, title: '删除时标题', deletedAt: 2 },
  ]);
  expect(pins.list().map(p => p.id)).toEqual(['agy', 'missing', 'claude', 'new', 'draft']);
  const placeholder = { ...base, pinned: 'auto', title: '', lastActiveAt: epoch, engine: 'claude' };
  const draft = { ...placeholder, id: 'draft', draft: true, dot: 'attention' };
  expect(await get('pins')).toStrictEqual([agy, claude, { ...placeholder, id: 'new', dot: 'running', running: true }, draft]);
  expect(await get('sessions/new/history')).toStrictEqual({ entries: [] });
  dots.setRunning('new', false);
  pins.onStatus('new', cwd, false);
  expect(await get('pins')).toStrictEqual([agy, claude, draft]);
  write('new', 1, [question('落盘')]);
  expect(await get('pins')).toStrictEqual([agy, claude, { ...placeholder, id: 'new', title: '问题 落盘' }, draft]);
});

it('无时间和未来时间取文件时间，乱序取最大消息时间；损坏、无消息、打开失败不影响其他行', async () => {
  const { write, open } = directoryFixture();
  const { sessions } = open();
  write('future', 0, [question('future', epoch + 99999)], epoch + 3000);
  write('none', 1, [{ ...question('none'), timestamp: undefined }], epoch + 2000);
  write('max', 0, [question('one', epoch + 1000), question('two')]);
  write('empty', 1, [{ type: 'mode' }]);
  fs.writeFileSync(write('broken', 0, []), '{');
  write('blocked', 1, [question('blocked')]);
  const openFile = fs.promises.open;
  const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...params) => {
    if (path.basename(String(params[0])) === 'blocked.jsonl') throw new Error('拒绝读取');
    return openFile(...params);
  });
  expect((await sessions.list(cwd)).map(r => [r.id, r.lastActiveAt])).toEqual([
    ['future', epoch + 3000], ['none', epoch + 2000], ['max', epoch + 1000],
  ]);
  for (const id of ['empty', 'broken', 'blocked']) expect(await sessions.get(id, cwd)).toBeNull();
  spy.mockRestore();
  expect((await sessions.get('blocked', cwd))?.title).toBe('问题 blocked');
});

it('同一批转录的详情、历史、用量、活动和原生子代理响应', async () => {
  const { get } = mixedDirectory();
  vi.spyOn(Date, 'now').mockReturnValue(epoch + 60_000);
  const routes = ['detail?full=1', 'history?turns=1', 'usage', 'activity', 'subagent/tool', 'subagent-costs'];
  const results = Object.fromEntries(await Promise.all(routes.map(async route => [route, await get(`sessions/claude/${route}`)])));
  expect(results).toMatchInlineSnapshot(`
    {
      "activity": {
        "mcp": [],
        "sessionMsgs": [],
        "skillCalls": {},
        "skills": [],
        "subagents": [
          {
            "endedAt": 1735689600000,
            "startedAt": 1735689600000,
            "status": "done",
            "taskId": "a1",
            "title": "检查",
            "toolUseId": "tool",
            "turn": 0,
          },
        ],
        "toolCalls": {
          "Agent": {
            "main": 1,
            "sub": 0,
          },
        },
        "version": "5.560.1735689660000.0",
      },
      "detail?full=1": {
        "branch": null,
        "contextTokens": 11,
        "createdAt": 1735689601000,
        "firstPrompt": "问题 claude",
        "lastMessageAt": 1735689601100,
        "lastPrompt": null,
        "lastReply": "回复",
        "lastReplyFull": "回复",
        "model": "synthetic",
        "toolCalls": 1,
        "userMessages": 1,
      },
      "history?turns=1": {
        "entries": [
          {
            "message": {
              "content": "问题 claude",
              "role": "user",
            },
            "parentUuid": null,
            "timestamp": "2025-01-01T00:00:01.000Z",
            "type": "user",
            "uuid": "claude",
          },
          {
            "message": {
              "content": [
                {
                  "text": "回复",
                  "type": "text",
                },
                {
                  "id": "tool",
                  "input": {
                    "description": "检查",
                  },
                  "name": "Agent",
                  "type": "tool_use",
                },
              ],
              "id": "msg",
              "model": "synthetic",
              "role": "assistant",
              "usage": {
                "input_tokens": 11,
                "output_tokens": 5,
              },
            },
            "parentUuid": "claude",
            "timestamp": "2025-01-01T00:00:01.100Z",
            "type": "assistant",
            "uuid": "reply",
          },
        ],
        "hasMore": false,
        "meta": {
          "cache": [
            {
              "at": 1735689601100,
              "create": 0,
              "id": "msg",
              "input": 11,
              "model": "synthetic",
              "output": 5,
              "rate": 0,
              "read": 0,
              "tools": [
                "tool",
              ],
              "turn": 0,
            },
          ],
        },
        "range": {
          "endLine": 3,
          "endTurn": 1,
          "startLine": 1,
          "startTurn": 0,
          "totalEntries": 2,
          "totalTurns": 1,
        },
        "replies": {},
        "translations": {},
        "version": "6.560.1735689660000",
      },
      "subagent-costs": {
        "items": [
          {
            "agentId": "a1",
            "cost": {
              "input": 0,
              "output": 0,
              "read": 0,
              "write": 0,
            },
            "models": [],
            "points": [],
            "requests": 0,
            "source": "native",
            "toolUseId": "tool",
            "uncached": 0,
            "unpriced": 0,
          },
        ],
      },
      "subagent/tool": {
        "entries": [
          {
            "message": {
              "content": "问题 child",
              "role": "user",
            },
            "parentUuid": null,
            "timestamp": "2025-01-01T00:00:00.000Z",
            "type": "user",
            "uuid": "child",
          },
        ],
      },
      "usage": {
        "at": 1735689660000,
        "main": {
          "models": [
            {
              "create": 0,
              "input": 11,
              "model": "synthetic",
              "output": 5,
              "read": 0,
              "requests": 1,
            },
          ],
          "total": {
            "create": 0,
            "input": 11,
            "output": 5,
            "read": 0,
            "requests": 1,
          },
        },
        "subs": {
          "models": [],
          "total": {
            "create": 0,
            "input": 0,
            "output": 0,
            "read": 0,
            "requests": 0,
          },
        },
      },
    }
  `);
});
