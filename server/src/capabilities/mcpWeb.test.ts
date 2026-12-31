import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { expect, it, onTestFinished, vi } from 'vitest';
import { discoverMcp } from './mcpClient.js';
import { connectWeb } from './mcpWeb.js';

async function loopback(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error();
  return `http://127.0.0.1:${address.port}`;
}
const spec = (url: string, transport: 'http' | 'sse' = 'http') => ({
  url, transport, name: 'test', headers: { authorization: 'Bearer private' },
});
const timeout = () => AbortSignal.timeout(3000);
const result = (id: number) => JSON.stringify({jsonrpc:'2.0', id, result:{protocolVersion:'2025-03-26'}});

it('negotiates on explicit initialize, notifies and stops reading an open POST stream after the result', async () => {
  const seen: unknown[] = [];
  const url = await loopback(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const {method, id} = body ? JSON.parse(body) : {method:req.method};
    seen.push([method, id, req.headers['mcp-session-id'], req.headers['mcp-protocol-version'], req.headers.authorization]);
    if (method === 'initialize') {
      res.writeHead(200, {'content-type':'application/json; charset=utf-8','Mcp-Session-Id':'session'}).end(result(id));
    } else if (!id) res.writeHead(202).end();
    else {
      res.writeHead(200, {'content-type':'text/event-stream'});
      res.write(': ping\r\n\r\ndata: {"jsonrpc":"2.0",\r');
      setImmediate(() => res.write(`\ndata: "method":"notifications/tools/list_changed"}\r\n\r\ndata: ${result(id)}\n\n`));
    }
  });
  const fetcher = vi.fn(fetch);
  const conn = await connectWeb(spec(url), fetcher, timeout());
  expect(fetcher).not.toHaveBeenCalled();
  const changed = vi.fn();
  conn.onToolsChanged!(changed);
  await conn.request('initialize', {}, timeout());
  await conn.notify('notifications/initialized', {}, timeout());
  await expect(conn.request('tools/list', {}, timeout())).resolves.toEqual({protocolVersion:'2025-03-26'});
  await conn.close();
  expect(changed).toHaveBeenCalledOnce();
  expect(seen).toEqual([
    ['initialize', 1, undefined, undefined, 'Bearer private'],
    ['notifications/initialized', undefined, 'session', '2025-03-26', 'Bearer private'],
    ['tools/list', 2, 'session', '2025-03-26', 'Bearer private'],
    ['DELETE', undefined, 'session', '2025-03-26', 'Bearer private'],
  ]);
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it('discovers and invokes a tool before deleting only the negotiated session, without following redirects', async () => {
  const foreign = vi.fn<RequestListener>((_, res) => { res.end(); });
  const target = await loopback(foreign);
  const seen: unknown[] = [];
  const url = await loopback(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const {method, id, params} = body ? JSON.parse(body) : {method:req.method};
    seen.push([req.url, method, params, req.headers['mcp-session-id'], req.headers['mcp-protocol-version']]);
    if (req.method === 'DELETE') return res.writeHead(307, {location:target}).end();
    if (!id) return res.writeHead(202).end();
    const payload = method === 'initialize' ? {protocolVersion:'2025-03-26', capabilities:{tools:{}}}
      : method === 'tools/list' ? {tools:[{name:'echo', inputSchema:{type:'object'}}]}
      : {content:[{type:'text', text:params.arguments.text}]};
    res.writeHead(200, {'content-type':'application/json','mcp-session-id':id === 1 ? 'owned' : 'other'})
      .end(JSON.stringify({jsonrpc:'2.0', id, result:payload}));
  });
  const path = '/rpc?k=1';
  const conn = await connectWeb(spec(url + path), fetch, timeout());
  try {
    const client = await discoverMcp(conn, timeout());
    expect(client.tools).toMatchObject([{name:'echo'}]);
    await expect(client.call('echo', {text:'hello'}, timeout())).resolves.toEqual({content:[{type:'text', text:'hello'}]});
  } finally { await Promise.all([conn.close(), conn.close()]); }
  expect(seen).toEqual([
    [path, 'initialize', expect.objectContaining({protocolVersion:expect.any(String)}), undefined, undefined],
    [path, 'notifications/initialized', {}, 'owned', '2025-03-26'],
    [path, 'tools/list', {}, 'owned', '2025-03-26'],
    [path, 'tools/call', {name:'echo', arguments:{text:'hello'}}, 'owned', '2025-03-26'],
    [path, 'DELETE', undefined, 'owned', '2025-03-26'],
  ]);
  expect(foreign).not.toHaveBeenCalled();
});

it.each([
  ['initialize', 401], ['tools/call', 403], ['legacy GET', 403], ['legacy POST', 401],
] as const)('reports auth immediately without replay or leaking details: %s %i', async (stage, status) => {
  const auth = vi.fn();
  const seen: string[] = [];
  const url = await loopback((req, res) => {
    seen.push(req.method!);
    if (stage === 'legacy POST' && req.method === 'GET') {
      res.writeHead(200, {'content-type':'text/event-stream'}).write('event: endpoint\ndata: /message\n\n');
      return;
    }
    if (stage === 'tools/call' && seen.length === 1) {
      res.writeHead(200, {'content-type':'application/json','mcp-session-id':'private'}).end(result(1));
      return;
    }
    res.writeHead(status, {'www-authenticate':'Bearer private'}).write('private'); // Leave body open.
  });
  const open = () => connectWeb(spec(url + '/private', stage.startsWith('legacy') ? 'sse' : 'http'), fetch, timeout(), auth);
  const error = new Error('MCP web transport failed');
  if (stage === 'legacy GET') await expect(open()).rejects.toEqual(error);
  else {
    const conn = await open();
    try {
      if (stage === 'tools/call') await conn.request('initialize', {}, timeout());
      expect(auth).not.toHaveBeenCalled();
      await expect(conn.request(stage === 'legacy POST' ? 'initialize' : stage, {}, timeout())).rejects.toEqual(error);
      expect(auth).toHaveBeenCalledOnce();
    } finally { await conn.close(); }
  }
  expect(auth.mock.calls).toEqual([[]]);
  expect(seen).toEqual(stage === 'tools/call' ? ['POST', 'POST', 'DELETE']
    : stage === 'legacy GET' ? ['GET'] : stage === 'legacy POST' ? ['GET', 'POST'] : ['POST']);
});

it.each(['owned', 'stateless'])('invalidates only a negotiated session on 404: %s', async mode => {
  const auth = vi.fn(), changed = vi.fn();
  const seen: unknown[] = [];
  const url = await loopback((req, res) => {
    seen.push([req.method, req.headers['mcp-session-id']]);
    if (seen.length === 1) {
      if (mode === 'owned') res.setHeader('mcp-session-id', 'owned');
      res.writeHead(200, {'content-type':'application/json'}).end(result(1));
    } else if (seen.length === 2) res.writeHead(404).end('private');
    else res.writeHead(200, {'content-type':'application/json'}).end(result(3));
  });
  const conn = await connectWeb(spec(url), fetch, timeout(), auth);
  conn.onToolsChanged!(changed);
  try {
    await conn.request('initialize', {}, timeout());
    await expect(conn.request('tools/call', {}, timeout())).rejects.toEqual(new Error('MCP web transport failed'));
    expect(changed).toHaveBeenCalledTimes(mode === 'owned' ? 1 : 0);
    const next = conn.request('tools/list', {}, timeout());
    if (mode === 'owned') await expect(next).rejects.toThrow('MCP web transport failed');
    else await expect(next).resolves.toEqual({protocolVersion:'2025-03-26'});
  } finally { await conn.close(); }
  expect(auth).not.toHaveBeenCalled();
  expect(seen).toEqual(mode === 'owned' ? [['POST', undefined], ['POST', 'owned']]
    : [['POST', undefined], ['POST', undefined], ['POST', undefined]]);
});

it('cancels on the original session before bounded DELETE, without replay', async () => {
  const controller = new AbortController();
  const seen: unknown[] = [];
  const url = await loopback(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const {method, id, params} = body ? JSON.parse(body) : {method:req.method};
    seen.push([method, id, params, req.headers['mcp-session-id'], req.headers['mcp-protocol-version']]);
    if (id === 1) res.writeHead(200, {'content-type':'application/json','mcp-session-id':'original'}).end(result(id));
    if (id === 2) {
      res.writeHead(200, {'content-type':'text/event-stream'}).write(': waiting\n\n');
      setImmediate(() => controller.abort());
    }
    // Neither cleanup request receives a response.
  });
  const conn = await connectWeb(spec(url), fetch, timeout());
  await conn.request('initialize', {}, timeout());
  await expect(conn.request('tools/call', {}, controller.signal)).rejects.toMatchObject({name:'AbortError'});
  await conn.close();
  expect(seen).toEqual([
    ['initialize', 1, {}, undefined, undefined],
    ['tools/call', 2, {}, 'original', '2025-03-26'],
    ['notifications/cancelled', undefined, {requestId:2}, 'original', '2025-03-26'],
    ['DELETE', undefined, undefined, 'original', '2025-03-26'],
  ]);
}, 2000);

it('bounds close even when an injected fetcher ignores abort and prevents session replacement', async () => {
  const url = await loopback((_, res) => {
    res.writeHead(200, {'content-type':'application/json','mcp-session-id':'owned'}).end(result(1));
  });
  const fetcher = vi.fn<typeof fetch>((input, init) => init?.method === 'DELETE'
    ? new Promise<Response>(() => {}) : fetch(input, init));
  const conn = await connectWeb(spec(url), fetcher, timeout());
  const init = conn.request('initialize', {}, timeout());
  await expect(conn.request('initialize', {}, timeout())).rejects.toThrow('MCP web');
  await init;
  await expect(conn.request('initialize', {}, timeout())).rejects.toThrow('MCP web');
  await conn.close();
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true);
}, 2000);

it.each(['stateless', 'invalid'])('never deletes a configured or unconfirmed session: %s', async mode => {
  const seen: unknown[] = [];
  const url = await loopback((req, res) => {
    seen.push([req.method, req.headers['mcp-session-id']]);
    if (mode === 'invalid') res.setHeader('mcp-session-id', 'unconfirmed');
    res.writeHead(200, {'content-type':'application/json'}).end(result(mode === 'invalid' ? 42 : 1));
  });
  const conn = await connectWeb({...spec(url), headers:{'Mcp-Session-Id':'configured'}}, fetch, timeout());
  const init = conn.request('initialize', {}, timeout());
  if (mode === 'invalid') await expect(init).rejects.toThrow('MCP web');
  else await init;
  await conn.close();
  expect(seen).toEqual([['POST', undefined]]);
});

it.each(['http', 'sse'] as const)('invalidates on list_changed and unexpected active stream EOF: %s', async transport => {
  let end!: () => void;
  const url = await loopback((req, res) => {
    if (transport === 'sse' && req.method === 'POST') {
      res.writeHead(202).end();
      end();
      return;
    }
    res.writeHead(200, {'content-type':'text/event-stream'});
    if (transport === 'sse') res.write('event: endpoint\ndata: /message\n\n');
    end = () => res.end('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
    if (transport === 'http') end();
  });
  const conn = await connectWeb(spec(url, transport), fetch, timeout());
  const changed = vi.fn();
  conn.onToolsChanged!(changed);
  await expect(conn.request('tools/list', {}, timeout())).rejects.toThrow('MCP web');
  await conn.close();
  expect(changed).toHaveBeenCalledTimes(2);
});

it('keeps the legacy GET beyond setup, matches replies before POST ack and closes pending calls', async () => {
  let push: (id: number) => void;
  let ready!: () => void;
  const waiting = new Promise<void>(resolve => { ready = resolve; });
  const paths: string[] = [];
  const url = await loopback(async (req, res) => {
    paths.push(req.url!);
    if (req.method === 'GET') {
      res.writeHead(200, {'content-type':'text/event-stream'});
      res.write('event: endpoint\ndata: ./message?k=1\n\n');
      push = id => { res.write(`event: message\ndata: ${result(id)}\n\n`); };
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const {id} = JSON.parse(body);
    if (id === 1) push(id);
    else ready();
    res.writeHead(202).end();
  });
  const setup = new AbortController();
  const conn = await connectWeb(spec(url + '/api/sse', 'sse'), fetch, setup.signal);
  setup.abort();
  await conn.request('initialize', {}, timeout());
  const pending = expect(conn.request('tools/call', {}, timeout())).rejects.toThrow('MCP web');
  await waiting;
  await conn.close();
  await pending;
  await expect(conn.request('tools/list', {}, timeout())).rejects.toThrow('MCP web');
  expect(paths).toEqual(['/api/sse', '/api/message?k=1', '/api/message?k=1']);
});

it('rejects foreign legacy endpoints and redirects without forwarding credentials', async () => {
  const foreign = vi.fn<RequestListener>((_, res) => { res.end(); });
  const target = await loopback(foreign);
  const url = await loopback((req, res) => {
    if (req.method === 'GET') res.writeHead(200, {'content-type':'text/event-stream'}).write(`event: endpoint\ndata: ${target}/private\n\n`);
    else res.writeHead(307, {location:target + '/private'}).end();
  });
  await expect(connectWeb(spec(url, 'sse'), fetch, timeout())).rejects.toThrow('MCP web transport failed');
  const conn = await connectWeb(spec(url), fetch, timeout());
  await expect(conn.request('tools/call', {}, timeout())).rejects.toThrow('MCP web transport failed');
  await conn.close();
  expect(foreign).not.toHaveBeenCalled();
});

it.each(['wrong id', 'oversize', 'disconnect', 'cancel'])('fails closed without replay: %s', async mode => {
  const controller = new AbortController();
  let count = 0;
  const url = await loopback((req, res) => {
    count++;
    if (mode === 'disconnect') return req.socket.destroy();
    if (mode === 'wrong id') return res.writeHead(200, {'content-type':'application/json'}).end(result(21));
    res.writeHead(200, {'content-type':'text/event-stream'}).write('data: ');
    if (mode === 'oversize') res.write('x'.repeat(8 * 1024 * 1024));
    else setImmediate(() => controller.abort());
  });
  const conn = await connectWeb(spec(url + '/private'), fetch, timeout());
  const call = conn.request('tools/call', {}, AbortSignal.any([timeout(), controller.signal]));
  if (mode === 'cancel') await expect(call).rejects.toMatchObject({name:'AbortError'});
  else await expect(call).rejects.toEqual(new Error('MCP web transport failed'));
  await conn.close();
  expect(count).toBe(1);
});
