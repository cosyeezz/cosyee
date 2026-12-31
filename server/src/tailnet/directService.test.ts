import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { directOwner, directSnapshot } from './directService.js';

const peer = '100.108.140.0';
const node = { ID: 'B', HostName: 'laptop', DNSName: 'laptop.test', OS: 'macOS', Online: true, TailscaleIPs: [peer] };
const state = { BackendState: 'Running', Self: { ...node, ID: 'A', UserID: 42 }, CurrentTailnet: { StableID: 'domain' }, Peer: { b: node } };

it('scopes to login and stable node IDs, not names or model selection', () => {
  const a = directSnapshot(state, peer, 'wifi');
  const b = directSnapshot({ ...state, Peer: { b: { ...node, HostName: 'renamed' } } }, peer, 'wifi');
  expect(a.pair).toBe(b.pair);
  expect(directOwner({ ...state, Self: { ...state.Self, UserID: 77 } })).not.toBe(a.owner);
  expect(directOwner({ ...state, CurrentTailnet: { StableID: 'other' } })).not.toBe(a.owner);
  expect(() => directOwner({ ...state, BackendState: 'Stopped' })).toThrow();
  expect(() => directSnapshot({ ...state, Peer: { b: { ...node, Online: false } } }, peer, 'wifi')).toThrow();
});

function fixture() {
  const request = vi.fn(async () => ({ job: null }));
  const handle = vi.fn(async () => ({ ok: true }));
  const handler = createHandler({ port: () => 12345, direct: { request }, directPeer: { handle }, agentToken: 'agent' } as unknown as HttpDeps);
  async function send(path: string, body?: object, remoteAddress = '127.0.0.1', headers = {}) {
    const req = Object.assign(new PassThrough(), { url: `/api/${path}`, method: body ? 'POST' : 'GET', socket: { remoteAddress },
      headers: { host: '127.0.0.1:12345', 'content-type': 'application/json', ...headers } });
    const res = { req, status: 0, setHeader() {}, writeHead(code: number) { this.status = code; }, end() {} };
    req.end(JSON.stringify(body));
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    return res.status;
  }
  return { request, handle, send };
}

it('routes local session start, poll and personal memory separately from peer messages', async () => {
  const { request, handle, send } = fixture();
  expect(await send('tailnet/direct', { peer, action: 'start' })).toBe(200);
  expect(await send(`tailnet/direct?peer=${peer}`)).toBe(200);
  expect(await send('tailnet/direct/experience')).toBe(200);
  expect(request.mock.calls).toEqual([[false, true, { peer, action: 'start' }], [false, false, { peer }], [true, false, { peer: null }]]);
  expect(await send('collab/direct-peer', { action: 'network' }, peer)).toBe(200);
  expect(handle).toHaveBeenCalledWith(peer, { action: 'network' });
});

it('does not expose jobs or experience to remote, forwarded or agent requests', async () => {
  const { request, send } = fixture();
  expect(await send('tailnet/direct', { peer, action: 'start' }, peer)).toBe(403);
  expect(await send('tailnet/direct/experience', undefined, '127.0.0.1', { 'x-forwarded-for': peer })).toBe(403);
  expect(await send('tailnet/direct/experience', undefined, '127.0.0.1', { 'x-cosyee-agent-token': 'agent' })).toBe(403);
  expect(request).not.toHaveBeenCalled();
});
