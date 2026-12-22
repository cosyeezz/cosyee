import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DecisionInput, DecisionProtocol } from '@cosyee/shared';
import { DecisionService, type PrivateEndpoint } from './service.js';

const input: DecisionInput & { history: string[] } = {
  state: { query: '查合同并发邮件' }, history: ['旧消息不可发送'],
  questions: [
    { id: 'send', type: 'binary', instructions: '需要发信？' },
    { id: 'first', type: 'choice', instructions: '先做什么？', choices: { find: '检索', mail: '发信' } },
    { id: 'rank', type: 'score', instructions: '紧急程度', levels: ['低', '中', '高'] },
  ],
};
const questions = {
  send: { type: 'noul', instructions: '需要发信？' },
  first: { type: 'choice', instructions: '先做什么？', criteria: { find: '检索', mail: '发信' } },
  rank: { type: 'score', instructions: '紧急程度', criteria: ['低', '中', '高'] },
};
const bodies = {
  jev: { model: 'fixture-jev', state: { query: '查合同并发邮件' }, questions },
  gemini: { model: 'fixture-gemini', input: '{"query":"查合同并发邮件"}', questions },
  decision2: { model: 'fixture-decision2', state: '{"query":"查合同并发邮件"}', questions },
  compatible: { model: 'fixture-compatible', state: { query: '查合同并发邮件' }, questions },
};
const answers = {
  rank: { type: 'score', score: 1.5, legend: { 0: '低', 1: '中', 2: '高' }, probabilities: { 0: 0, 1: .5, 2: .5 } },
  first: { type: 'choice', choice: 'find', probabilities: { mail: .2, find: .8 } },
  send: { type: 'noul', noul: .65 },
};
const auth = { jev: 'bearer', gemini: 'google', decision2: 'api-key', compatible: 'none' } as const;
function endpoint(origin: string, id: DecisionProtocol): PrivateEndpoint {
  return { id, protocol: id, label: id, model: 'fixture-' + id, url: origin + '/' + id,
    auth: auth[id], secret: id === 'compatible' ? undefined : 'synthetic-' + id,
    configured: false, threshold: .7, timeoutMs: 2500 };
}

// Keep only redacted observations; compare credentials on the receiving side.
function validHeaders(req: http.IncomingMessage, raw: string) {
  const expected: Record<string, string> = {
    '/jev': 'authorization:Bearer synthetic-jev', '/gemini': 'x-goog-api-key:synthetic-gemini',
    '/decision2': 'x-api-key:synthetic-decision2', '/compatible': '',
  };
  const fields: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const key = req.rawHeaders[i].toLowerCase(), value = req.rawHeaders[i + 1];
    if (['authorization', 'x-api-key', 'x-goog-api-key', 'cookie'].includes(key) || value.includes('synthetic-')) {
      fields.push(key + ':' + value);
    }
  }
  return fields.join(',') === expected[req.url ?? ''] && !raw.includes('synthetic-') &&
    !JSON.stringify(req.headers).includes('旧消息不可发送') && req.headers.accept === 'application/json' &&
    req.headers['content-type'] === 'application/json';
}

type Reply = (res: http.ServerResponse) => void;
interface Fixture {
  service: DecisionService;
  origin: string;
  replies: Reply[];
  seen: { url?: string; method?: string; valid: boolean; body: unknown }[];
}
async function local(run: (fixture: Fixture) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-decision-wire-'));
  const service = new DecisionService(), replies: Reply[] = [], seen: Fixture['seen'] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { raw += chunk; });
    req.on('end', () => {
      let body: unknown;
      try { body = JSON.parse(raw.replace(/synthetic-\w+/g, '[redacted]')); } catch { body = null; }
      seen.push({ url: req.url, method: req.method, valid: validHeaders(req, raw), body });
      const reply = replies.shift();
      if (reply) reply(res);
      else res.writeHead(500).end();
    });
  });
  await new Promise<void>((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('missing port');
    fs.writeFileSync(path.join(root, 'listener.json'), JSON.stringify({ pid: process.pid, host: addr.address, port: addr.port }));
    await run({ service, origin: 'http://127.0.0.1:' + addr.port, replies, seen });
  } finally {
    service.close();
    await new Promise<void>(ok => { server.close(() => ok()); server.closeAllConnections(); });
  }
}
const json = (data: unknown): Reply => res => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data)); };

describe('DecisionService default HTTP transport (synthetic loopback)', () => {
  it('routes one state with keyed questions, isolates credentials and maps out-of-order answers', () =>
    local(async ({ service, origin, replies, seen }) => {
      const endpoints = (['jev', 'gemini', 'decision2', 'compatible'] as const).map(id => endpoint(origin, id));
      service.configure(endpoints, { default: 'jev', categories: 'gemini', candidates: 'decision2' });
      await expect(service.decide('discovery', input, false)).rejects.toMatchObject({ code: 'unauthorized' });
      expect(seen).toHaveLength(0);
      for (const [id, business] of [['jev', 'discovery'], ['gemini', 'categories'], ['decision2', 'candidates'], ['compatible', 'categories']] as const) {
        const compatible = id === 'compatible';
        if (compatible) service.configure(endpoints, { default: 'jev', discovery: 'compatible' });
        replies.push(json({
          answers: compatible ? { ...answers, send: { type: 'binary', value: true }, rank: { type: 'score', score: 1.5 } } : answers,
          usage: id === 'gemini' ? { total_input_tokens: 17, total_output_tokens: 4 } : { input_tokens: 17, output_tokens: 4 },
        }));
        expect(await service.decide(business, input, true)).toStrictEqual({ answers: [
          compatible ? { id: 'send', type: 'binary', value: true } : { id: 'send', type: 'binary', value: false, probability: .65 },
          { id: 'first', type: 'choice', value: 'find', probabilities: { find: .8, mail: .2 } },
          { id: 'rank', type: 'score', value: 1.5, ...(!compatible && { probabilities: [0, .5, .5] }) },
        ], usage: { input: 17, output: 4 } });
        expect(seen.shift()).toStrictEqual({ method: 'POST', url: '/' + id, valid: true, body: bodies[id] });
        expect(service.view().status[id]).toMatchObject({ requests: 1, succeeded: 1, failed: 0, input: 17, output: 4, health: 'ok' });
      }
      expect(seen).toHaveLength(0);
      expect(JSON.stringify(service.view())).not.toMatch(/synthetic-|旧消息|查合同/);
    }));

  it('rejects malformed replies, disconnects and redirects without retries, then recovers', () =>
    local(async ({ service, origin, replies, seen }) => {
      service.configure([endpoint(origin, 'jev')], { default: 'jev' });
      replies.push(res => res.end('{'), json({ answers: { ...answers, send: { type: 'noul', noul: 2 } } }),
        res => res.destroy(), res => res.writeHead(307, { location: origin + '/trap' }).end(),
        res => res.writeHead(401).end(), json({ answers }));
      const decide = () => service.decide('discovery', input, true);
      for (const code of ['invalid', 'invalid', 'unavailable', 'unavailable', 'unauthorized']) {
        await expect(decide()).rejects.toMatchObject({ code });
        expect(service.view().status.jev.health).toBe(code);
        expect(seen.splice(0).map(x => x.url)).toEqual(['/jev']);
      }
      await expect(decide()).resolves.toHaveProperty('answers.0.value', false);
      expect(service.view().status.jev).toMatchObject({ requests: 6, failed: 5, succeeded: 1, health: 'ok' });
    }));

  it('times out once and cancels a pending response on reconfiguration', () =>
    local(async ({ service, origin, replies, seen }) => {
      const jev = endpoint(origin, 'jev');
      service.configure([{ ...jev, timeoutMs: 500 }], { default: 'jev' });
      const decide = () => service.decide('discovery', input, true);
      const closed: string[] = [];
      replies.push(res => { res.once('close', () => closed.push('timeout')); res.write('{'); });
      await expect(decide()).rejects.toMatchObject({ code: 'timeout' });
      expect(service.view().status.jev).toMatchObject({ requests: 1, failed: 1, health: 'timeout' });
      service.configure([jev], { default: 'jev' });
      const arrived = new Promise<void>(ok => replies.push(res => {
        res.once('close', () => closed.push('cancelled'));
        res.write('{');
        ok();
      }));
      const pending = decide();
      await Promise.race([arrived, pending]);
      service.configure([endpoint(origin, 'compatible')], { default: 'compatible' });
      await expect(pending).rejects.toMatchObject({ code: 'unavailable' });
      await expect.poll(() => closed.slice().sort()).toEqual(['cancelled', 'timeout']);
      expect(seen.map(x => x.url)).toEqual(['/jev', '/jev']);
      expect(service.view().status.compatible).toMatchObject({ requests: 0, health: 'unknown' });
    }));
});
