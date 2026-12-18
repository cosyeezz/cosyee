import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonPipe } from './pipe.js';

function setup() {
  const input = new PassThrough();
  const output = new PassThrough();
  const sent: any[] = [];
  let buffer = '';
  input.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    let pos: number;
    while ((pos = buffer.indexOf('\0')) !== -1) {
      sent.push(JSON.parse(buffer.slice(0, pos)));
      buffer = buffer.slice(pos + 1);
    }
  });
  const events: [string, unknown][] = [];
  const lost = vi.fn();
  const pipe = new JsonPipe(input, output, (method, params) => events.push([method, params]), lost);
  return { input, output, sent, events, lost, pipe };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('JsonPipe：NUL 分隔的 CDP/窗口助手通道', () => {
  it('按 id 匹配回应、转发事件，并原样带 sessionId', async () => {
    const { output, sent, events, pipe } = setup();
    const pending = pipe.call<{ ok: boolean }>('Page.getLayoutMetrics', { a: 1 }, 's1');
    await new Promise(resolve => setImmediate(resolve));
    expect(sent).toEqual([{ id: 1, method: 'Page.getLayoutMetrics', params: { a: 1 }, sessionId: 's1' }]);
    output.write('{"method":"Target.targetCreated","params":{"x":1}}\0{"id":99,"result":{}}\0');
    output.write('{"id":1,"result":{"ok":true}}\0');
    await expect(pending).resolves.toEqual({ ok: true });
    expect(events).toEqual([['Target.targetCreated', { x: 1 }]]);
    pipe.close();
  });

  it('错误回应转为不含对端细节的失败，忽略未知 id', async () => {
    const { output, pipe } = setup();
    const pending = pipe.call('Bad');
    await new Promise(resolve => setImmediate(resolve));
    output.write('{"id":77,"result":{}}\0{"id":1,"error":{"message":"secret detail"}}\0');
    await expect(pending).rejects.toThrow('浏览器操作失败');
    const second = pipe.call('Bad');
    await new Promise(resolve => setImmediate(resolve));
    output.write('{"id":2,"error":{}}\0');
    await expect(second).rejects.toThrow('浏览器操作失败');
  });

  it('超时移除在途请求；超过并发上限拒绝新调用', async () => {
    vi.useFakeTimers();
    const { pipe } = setup();
    const pending = pipe.call('Slow');
    const assertion = expect(pending).rejects.toThrow('浏览器操作超时');
    await vi.advanceTimersByTimeAsync(8000);
    await assertion;
    const calls = Array.from({ length: 64 }, (_, i) => pipe.call('Many' + i).catch(() => {}));
    await expect(pipe.call('Over')).rejects.toThrow('浏览器通道不可用');
    await vi.advanceTimersByTimeAsync(8000);
    await Promise.all(calls);
    pipe.close();
  });

  it('非法 JSON 或超长缓冲关闭通道并拒绝全部在途调用', async () => {
    const a = setup();
    const pending = a.pipe.call('Wait');
    const assertion = expect(pending).rejects.toThrow('浏览器通道已关闭');
    a.output.write('not json\0');
    await assertion;
    expect(a.lost).toHaveBeenCalledTimes(1);
    await expect(a.pipe.call('After')).rejects.toThrow('浏览器通道不可用');

    const b = setup();
    const second = b.pipe.call('Wait');
    const secondAssertion = expect(second).rejects.toThrow('浏览器通道已关闭');
    b.output.write('x'.repeat(16 * 1024 * 1024 + 1));
    await secondAssertion;
    expect(b.lost).toHaveBeenCalledTimes(1);
  });

  it('关闭幂等，input 出错也会关闭并拒绝在途调用', async () => {
    const { input, pipe, lost } = setup();
    const pending = pipe.call('Wait');
    const assertion = expect(pending).rejects.toThrow('浏览器通道已关闭');
    input.destroy(new Error('broken'));
    await assertion;
    expect(lost).toHaveBeenCalledTimes(1);
    pipe.close();
    pipe.close();
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it('跨 chunk 的半截 JSON 与多字节 UTF-8 正确拼帧，多个回应连续解析', async () => {
    const { output, pipe } = setup();
    const first = pipe.call<{ text: string }>('First');
    const second = pipe.call<{ n: number }>('Second');
    await new Promise(resolve => setImmediate(resolve));
    const payload = Buffer.from(JSON.stringify({ id: 1, result: { text: '中文🙂' } }) + '\0', 'utf8');
    const emoji = Buffer.from('🙂', 'utf8');
    const cut = payload.indexOf(emoji) + 2;
    output.write(payload.subarray(0, cut));
    output.write(payload.subarray(cut, cut + 3));
    await new Promise(resolve => setImmediate(resolve));
    expect(second).toBeInstanceOf(Promise);
    output.write(Buffer.concat([payload.subarray(cut + 3),
      Buffer.from(JSON.stringify({ id: 2, result: { n: 2 } }) + '\0')]));
    await expect(first).resolves.toEqual({ text: '中文🙂' });
    await expect(second).resolves.toEqual({ n: 2 });
    pipe.close();
  });

  it('输出流结束/关闭只触发一次 lost 并拒绝在途请求', async () => {
    const { output, pipe, lost } = setup();
    const pending = pipe.call('Wait');
    const assertion = expect(pending).rejects.toThrow('浏览器通道已关闭');
    output.end();
    await assertion;
    expect(lost).toHaveBeenCalledTimes(1);
    await expect(pipe.call('After')).rejects.toThrow('浏览器通道不可用');
    pipe.close();
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it('窗口助手的受控拒绝原因与错误码可穿透，普通错误仍保持通用文案', async () => {
    const { output, pipe } = setup();
    const rejected = pipe.call('Input');
    await new Promise(resolve => setImmediate(resolve));
    output.write('{"id":1,"error":true,"code":"INVALID_ARGUMENT","reason":"连击次数无效"}\0');
    await expect(rejected).rejects.toMatchObject({ message: '连击次数无效', code: 'INVALID_ARGUMENT' });
    const generic = pipe.call('Other');
    await new Promise(resolve => setImmediate(resolve));
    output.write('{"id":2,"error":true,"code":"INTERNAL","reason":"secret detail"}\0');
    await expect(generic).rejects.toMatchObject({ message: '浏览器操作失败' });
    const long = pipe.call('Long');
    await new Promise(resolve => setImmediate(resolve));
    output.write(JSON.stringify({ id: 3, error: true, reason: 'x'.repeat(201) }) + '\0');
    await expect(long).rejects.toMatchObject({ message: '浏览器操作失败' });
    pipe.close();
  });
});
