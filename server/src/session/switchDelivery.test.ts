import { expect, it } from 'vitest';
import { carryQueue, deliveryGate, nextInjection, type Injection } from './switchDelivery.js';

const target = { engine: 'pi', model: 'new', effort: 'low', accountId: 'b' } as const;
const message: Parameters<typeof carryQueue>[0][number] = {
  messageId: 'm', content: [{ type: 'text', text: ' 原文 ' }], at: 12, mode: 'queue', state: 'held', epoch: 'old',
  accountId: 'a', heldReason: 'restart', source: 'system', meta: {
    config: { engine: 'claude', model: 'old', effort: 'high', permissionMode: 'plan', ultracode: true },
    readOnly: true, toolPolicy: ['read'], plan: true, configBoot: 'boot', configOrder: 3,
    holdReasons: ['switch','env'], auto: true, external: true, machine: 'local', origin: 'source',
  },
};
it('无消息配置继续跟随会话，不补半份配置', () => {
  for (const meta of [undefined, { readOnly: true }]) {
    const [item] = carryQueue([{ ...message, meta }], 'old', 'new', target);
    expect(item?.meta).toStrictEqual(meta);
    expect(item).not.toHaveProperty('meta.config');
    expect(item).toMatchObject({ epoch: 'new', accountId: 'b' });
  }
});

const pending: Injection = { state: 'pending', descriptionId: 'd', seq: 1 };
const reserve = { kind: 'reserve', messageId: 'm', epoch: 'e', seq: 1 } as const;

it('切前与切中消息按原序改目标，保留原文、权限和叠加暂扣；不覆盖切后新设置', () => {
  const fresh = { ...message, epoch: 'new' };
  const queue = carryQueue([message, { ...message, messageId: 'm2', state: 'pending' }, fresh], 'old', 'new', target);
  const carried = { ...message, epoch: 'new', accountId: 'b',
    meta: { ...message.meta, config: { engine: 'pi', model: 'new', effort: 'low', permissionMode: 'plan' } } };
  expect(queue).toEqual([carried, { ...carried, messageId: 'm2', state: 'pending' }, fresh]);
  expect(message.meta?.config?.model).toBe('old');
  expect(() => carryQueue([message], 'other', 'new', target)).toThrow();
});

it('未决拒绝优先于等待；活动投递不可越过', () => {
  expect(deliveryGate(['held','delivering','unknown'])).toBe('reject');
  expect(deliveryGate(['delivering'])).toBe('wait');
  expect(deliveryGate(['pending','held'])).toBe('ready');
});

it('空队列不续做，撤回和明确未发释放说明，只有首条预留，开轮确认才消费', () => {
  expect(carryQueue([], 'old', 'new', target)).toEqual([]);
  const held = nextInjection(pending, reserve);
  expect(held).toMatchObject({ state: 'reserved', messageId: 'm' });
  expect(nextInjection(held, { ...reserve, messageId: 'm2' })).toEqual(held);
  for (const kind of ['withdraw','unsent'] as const) {
    expect(nextInjection(held, { ...reserve, kind })).toEqual(pending);
  }
  const done = nextInjection(held, { ...reserve, kind: 'confirm' });
  expect(done.state).toBe('consumed');
  expect(nextInjection(done, reserve)).toEqual(done);
});

it('未知回执锁住说明，旧代次或旧段不能重发；重发只允许新编号', () => {
  const unknown = nextInjection(nextInjection(pending, reserve), { ...reserve, kind: 'unknown' });
  expect(unknown.state).toBe('unknown');
  for (const kind of ['unsent','withdraw','reserve'] as const) expect(nextInjection(unknown, { ...reserve, kind })).toEqual(unknown);
  const resend = { ...reserve, kind: 'resend', newMessageId: 'retry' } as const;
  for (const patch of [{ seq: 2 }, { epoch: 'new' }, { messageId: 'other' }, { newMessageId: 'm' }]) {
    expect(nextInjection(unknown, { ...resend, ...patch })).toEqual(unknown);
  }
  const retry = nextInjection(unknown, resend);
  expect(retry).toMatchObject({ state: 'reserved', messageId: 'retry' });
  expect(nextInjection(retry, { ...reserve, kind: 'confirm' })).toEqual(retry);
  expect(nextInjection(unknown, { ...reserve, kind: 'confirm' }).state).toBe('consumed');
  expect(nextInjection(unknown, { ...reserve, kind: 'discard' })).toEqual(pending);
});
