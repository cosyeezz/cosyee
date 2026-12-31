import { expect, it } from 'vitest';
import { McpToolSession } from './mcpToolSession.js';

const list = (id: number, cursor?: string) => ({method:'tools/list', id, params:{cursor}});
const call = (id: number, name = 'echo') => ({method:'tools/call', id, params:{name}});
const echo = {name:'echo',inputSchema:{type:'object'},provider:'private',dir:'private'};
const cancel = (requestId:number) => ({method:'notifications/cancelled',params:{requestId}});

it('projects only unambiguous valid tools, checks current policy and rejects batch calls', () => {
  let allowed = true;
  const s = new McpToolSession(() => allowed);
  expect(s.request(call(0))).toBe(false);
  expect(s.request(list(1))).toBe(true);
  const frame = {id:1,result:{tools:[echo,{name:'no-schema'},{name:'bad',inputSchema:{}},
    {...echo,name:'dup'},{...echo,name:'dup'}],secret:'private'}};
  expect(s.response(frame)).toBe('listed');
  expect(frame.result).toEqual({tools:[{name:'echo',description:'',inputSchema:{type:'object'}}]});
  expect(s.request(call(2,'dup'))).toBe(false);
  expect(s.request(call(2))).toBe(true);
  expect(s.request(call(2))).toBe(false);
  allowed = false;
  expect(s.request(call(3))).toBe(false);
  expect(s.request([call(4)] as never)).toBe(false);
  expect(s.definitions()).toEqual([]);
});

it('does not resurrect an invalidated list or block relisting after cancellation', () => {
  const s = new McpToolSession(() => true);
  for (const id of [0,1]) {
    expect(s.request(list(id))).toBe(true);
    if (!id) s.response({method:'notifications/tools/list_changed'});
    else expect(s.request(cancel(id))).toBe(true);
  }
  expect(s.request(list(2))).toBe(true);
  for (const id of [0,1]) {
    const late = {id,result:{tools:[echo]}};
    s.response(late);
    expect(late).not.toHaveProperty('result');
    expect(s.request(call(3))).toBe(false);
  }
  s.response({id:2,result:{tools:[echo],nextCursor:'opaque'}});
  expect(s.request(call(4))).toBe(true);
  expect(s.request(cancel(4))).toBe(true);
  expect(s.request(call(4))).toBe(false);
  expect(s.request(list(5,'other'))).toBe(false);
  expect(s.request(list(5,'opaque'))).toBe(true);
  s.response({id:5,result:{tools:[echo]}});
  expect(s.request(call(6))).toBe(false);
});
