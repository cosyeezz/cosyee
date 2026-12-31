import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import { expect, it, onTestFinished, vi } from 'vitest';
import { spawnHost } from '../engine/runtime/process.js';
import { connectProcess } from './mcpProcess.js';

const timeout = () => AbortSignal.timeout(4000);
const cwd = realpathSync(tmpdir());
const spec = { name: 'test', transport: 'stdio' as const, command: process.execPath, env: { MCP_TEST: 'explicit' } };
async function launch(handler: string) {
  const script = `
    const send = frame => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...frame}) + '\\r\\n');
    const seen = [];
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {jsonrpc,id,method,params} = JSON.parse(line);
      if (jsonrpc !== '2.0') process.exit(1);
      seen.push({id,method,params});
      ${handler}
    });`;
  const spawn = vi.fn(spawnHost);
  const opening = new AbortController();
  const connection = await connectProcess({ ...spec, args: ['-e', script] }, { spawn }, cwd, ['MCP_TEST', 'MCP_REMOVE'], opening.signal);
  onTestFinished(() => connection.close());
  opening.abort(); // discovery deadline must not own the live process
  const proc = spawn.mock.results[0].value;
  return { connection, spawn, proc };
}

it('uses driver cwd and env, sends only explicit frames and matches reversed, split UTF-8 replies', async () => {
  const { connection, spawn, proc } = await launch(`
    if (seen.length === 3) {
      process.stderr.write('x'.repeat(256 * 1024));
      send({id,result:{cwd:process.cwd(),env:process.env.MCP_TEST,seen}});
      const bytes = Buffer.from(JSON.stringify({jsonrpc:'2.0',id:seen[1].id,result:{text:'你好'}})+'\\n');
      const split = bytes.indexOf('你')+1;
      process.stdout.write(bytes.subarray(0,split));
      setTimeout(() => process.stdout.write(bytes.subarray(split)),10);
    }`);
  expect(spawn).toHaveBeenCalledWith(process.execPath, expect.any(Array), { cwd, env: { MCP_TEST: 'explicit', MCP_REMOVE: undefined } });
  await connection.notify('notifications/initialized', {}, timeout());
  const results = await Promise.all([connection.request('tools/call', {name:'a'}, timeout()), connection.request('tools/call', {name:'b'}, timeout())]);
  expect(results).toEqual([{text:'你好'}, {cwd, env:'explicit', seen:[
    {method:'notifications/initialized', params:{}}, {id:1,method:'tools/call',params:{name:'a'}}, {id:2,method:'tools/call',params:{name:'b'}},
  ]}]);
  await Promise.all([connection.close(), connection.close()]);
  await expect(proc.exited).resolves.toBeDefined();
});

it('cancels once without retry, ignores late replies and invalidates on list_changed', async () => {
  const { connection } = await launch(`
    if (method === 'notifications/cancelled') send({id:params.requestId,result:{late:true}});
    if (method === 'tools/list') {
      send({method:'notifications/tools/list_changed'});
      send({id,result:{seen}});
    }`);
  const changed = vi.fn();
  connection.onToolsChanged!(changed);
  const caller = new AbortController();
  const call = connection.request('tools/call', {}, caller.signal);
  caller.abort(new Error('private'));
  await expect(call).rejects.toThrow(/^MCP stdio transport failed$/);
  await expect(connection.request('tools/list', {}, timeout())).resolves.toEqual({seen:[
    {id:1,method:'tools/call',params:{}}, {method:'notifications/cancelled',params:{requestId:1}}, {id:2,method:'tools/list',params:{}},
  ]});
  expect(changed).toHaveBeenCalledTimes(1);
});

it.each([
  'process.exit(2)',
  `process.stdout.write('private\\n')`,
  `process.stdout.write('x'.repeat(8*1024*1024+1))`,
  `send({id:99,result:{private:true}})`,
])('fails pending and future calls and reaps on disconnect: %s', async handler => {
  const { connection, proc } = await launch(handler);
  const changed = vi.fn();
  connection.onToolsChanged!(changed);
  const request = () => connection.request('tools/call', {}, timeout());
  await expect(Promise.all([request(), request()])).rejects.toThrow(/^MCP stdio transport failed$/);
  expect(changed).toHaveBeenCalledTimes(1);
  await expect(request()).rejects.toThrow(/^MCP stdio transport failed$/);
  await proc.exited;
});

it('rejects oversized outbound frames locally and stops the driver tree once on close', async () => {
  const { connection, proc } = await launch(`if (method === 'ping') send({id,result:{count:seen.length}})`);
  const stop = vi.spyOn(proc, 'stop');
  await expect(connection.notify('large', {text:'界'.repeat(3 * 1024 * 1024)}, timeout())).rejects.toThrow('MCP stdio');
  await expect(connection.request('ping', {}, timeout())).resolves.toEqual({count:1});
  const pending = expect(connection.request('tools/call', {}, timeout())).rejects.toThrow('MCP stdio');
  await Promise.all([pending, connection.close(), connection.close()]);
  expect(stop).toHaveBeenCalledTimes(1);
  await expect(proc.exited).resolves.toBeDefined();
});

it('does not expose spawn or server errors, or start an aborted connection', async () => {
  const spawn = vi.fn(() => { throw new Error('private'); });
  await expect(connectProcess(spec, {spawn}, cwd, [], AbortSignal.abort('private'))).rejects.toThrow(/^MCP stdio transport failed$/);
  expect(spawn).not.toHaveBeenCalled();
  await expect(connectProcess(spec, {spawn}, cwd, [], timeout())).rejects.toThrow(/^MCP stdio transport failed$/);
  const { connection } = await launch(`send({id,error:{code:-1,message:'private'}})`);
  await expect(connection.request('tools/call', {}, timeout())).rejects.toThrow(/^MCP stdio transport failed$/);
});
