import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DriverEvent, EngineDriver } from '../../contract.js';
import { cosyeeTools, FakeCli, turn } from './fake.js';

const SKIP_DEFAULT = 'The user chose not to answer these questions. Continue with your best judgment.';

describe('Pi 与 ACP 共用桥（ToolBridge）的旧工具拒绝与提问清洗', () => {
  let f: FakeCli | undefined;
  let driver: EngineDriver | undefined;

  afterEach(async () => {
    await driver?.dispose();
    f?.cleanup();
    driver = undefined;
    f = undefined;
  });

  async function boot(type: 'pi' | 'codebuddy' | 'dsh' | 'kirocli') {
    f = new FakeCli(type);
    driver = await f.adapter.createDriver(f.ctx);
    const spec = await f.spec();
    spec.resources = { ...spec.resources, cosyeeTools };
    const emit = (e: DriverEvent) => f!.events.push(e);
    const session = await driver.start(spec, emit);
    const events = <K extends DriverEvent['kind']>(kind: K) =>
      f!.events.filter((e): e is Extract<DriverEvent, { kind: K }> => e.kind === kind)
        .map(e => e.data as Extract<DriverEvent, { kind: K }>['data']);
    return { f, session, events };
  }

  it.each(['pi', 'codebuddy', 'dsh', 'kirocli'] as const)(
    '%s 拒绝旧工具，普通提问支持跳过、清洗与空问题',
    async type => {
      const { f: cli, session, events } = await boot(type);
      // 挂起一个回合让 bridge.turnId 生效
      cli.scripts.push([{ kind: 'gate', id: 'hold' }]);
      await session.prompt(turn('开始'));
      await vi.waitFor(() => expect(cli.children.some(c => !c.ended)).toBe(true), { interval: 5 });
      const proc = cli.children.find(c => !c.ended)!;
      await vi.waitFor(() => expect(events('turn.start')).toHaveLength(1), { interval: 5 });

      const waitReq = async (n: number) => {
        await vi.waitFor(() => expect(events('request')).toHaveLength(n), { interval: 5 });
        return events('request')[n - 1];
      };

      // 1. 提问清洗后为空：不弹卡片，模型立即收到错误回复，不一直等
      const emptyAsk = await Promise.race([
        proc.callCosyee('tools/call', {
          name: 'AskUserQuestion',
          arguments: {
            questions: [
              null,
              { question: 123, options: [{ label: 'A' }] },
              { question: '缺 options' },
            ],
          },
        }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('空问题卡住未及时回复模型')), 1000)),
      ]);
      expect(emptyAsk.isError).toBe(true);
      expect(emptyAsk.content[0].text).toBeTruthy();
      expect(events('request')).toHaveLength(0);

      // 2. 混合有效与畸形提问：前端只收到清洗后问题，回答回传 main 格式
      const askCall = proc.callCosyee('tools/call', {
        name: 'AskUserQuestion',
        arguments: {
          questions: [
            { question: 99, options: [] },
            {
              question: '选哪个？',
              header: '选择',
              multiSelect: 'not-bool',
              extra: 'drop-me',
              options: [
                { label: 1, description: '坏' },
                { label: '甲', description: '说明' },
                { label: '乙', description: 42 },
              ],
            },
          ],
        },
      });
      const askReq = await waitReq(1);
      expect(askReq).toMatchObject({
        kind: 'question',
        questions: [
          {
            question: '选哪个？',
            header: '选择',
            options: [{ label: '甲', description: '说明' }, { label: '乙' }],
          },
        ],
      });
      if (askReq.kind !== 'question') throw new Error('expected question request');
      expect('multiSelect' in askReq.questions[0]).toBe(false);
      expect(await session.reply(askReq.requestId, { kind: 'answer', answers: { '选哪个？': '甲' } })).toEqual({ ok: true });
      const askRes = await askCall;
      expect(askRes.isError).toBe(false);
      expect(askRes.content[0].text).toBe(
        'User has answered your questions: "选哪个？"="甲". You can now continue with the user\'s answers in mind.',
      );

      // 3. 跳过提问：回传 main 英文默认文案
      const skipCall = proc.callCosyee('tools/call', {
        name: 'AskUserQuestion',
        arguments: { questions: [{ question: '继续？', options: [{ label: '是' }] }] },
      });
      const skipReq = await waitReq(2);
      expect(await session.reply(skipReq.requestId, { kind: 'skip' })).toEqual({ ok: true });
      const skipRes = await skipCall;
      expect(skipRes.isError).toBe(false);
      expect(skipRes.content[0].text).toBe(SKIP_DEFAULT);

      for (const name of ['EnterPlanMode', 'ExitPlanMode']) {
        const denied = await proc.callCosyee('tools/call', { name, arguments: {} });
        expect(denied.isError === true || denied.code < 0).toBe(true);
      }
      expect(events('request')).toHaveLength(2);

      cli.gate('hold').release();
      await vi.waitFor(() => expect(events('turn.end')).toHaveLength(1), { interval: 5 });
      await session.close();
    },
  );
});
