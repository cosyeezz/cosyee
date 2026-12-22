import { expect, it } from 'vitest';
import { chineseCatalog, chineseQueries } from './chineseCases.fixture.js';

export const chineseHoldout: typeof chineseQueries = [
  { query: '上几次买墨盒，每个是多少钱？', expected: ['ink_price'], tag: 'synonym' },
  { query: '冷柜不制冷了，帮忙提个维修申请', expected: ['cooler_fault'], tag: 'synonym' },
  { query: '急救课我累计上了多少个小时？', expected: ['aid_hours'], tag: 'synonym' },
  { query: '为通过面试的插画师拟一份带入职日期的 offer', expected: ['designer_offer'], tag: 'synonym' },
  { query: '这盆兰花的土偏酸还是偏碱？', expected: ['orchid_soil'], tag: 'synonym' },
  { query: '节假日游泳馆几点开门？', expected: ['pool_open'], tag: 'synonym' },
  { query: '一杯果汁大约有多少千卡？', expected: ['juice_energy'], tag: 'synonym' },
  { query: '这部小说各版加起来一共印了多少本？', expected: ['novel_print'], tag: 'synonym' },
  { query: '看看出租车跑一百公里要烧多少升油', expected: ['taxi_fuel'], tag: 'synonym' },
  { query: '扫描的纸质通知能用 OCR 变成可编辑的文本吗？', expected: ['ocr'], tag: 'synonym' },

  { query: '包装箱最早哪天能交货？', expected: ['box_lead'], tag: 'similar' },
  { query: '请供应商报一下这款包装箱的价格', expected: ['box_quote'], tag: 'similar' },
  { query: '查一下这批齿轮用的是哪个批号的原料', expected: ['gear_batch'], tag: 'similar' },
  { query: '这批齿轮抽检下来不合格的占比是多少？', expected: ['gear_reject'], tag: 'similar' },
  { query: '看一下臭氧现在的浓度读数', expected: ['ozone_reading'], tag: 'similar' },
  { query: '把今天臭氧浓度的逐小时变化画出来', expected: ['ozone_trend'], tag: 'similar' },
  { query: '退货工单一直没人跟进，催下经办人', expected: ['return_urge'], tag: 'similar' },
  { query: '这张换货工单优先级调到最高', expected: ['exchange_priority'], tag: 'similar' },
  { query: '投影仪我还想多租两天，麻烦续一下', expected: ['projector_extend'], tag: 'similar' },
  { query: '租一周投影仪要花多少钱？', expected: ['projector_rent'], tag: 'similar' },

  { query: '行业论坛要做参会胸牌，还要登记嘉宾几点到、谁接待', expected: ['forum_badge', 'forum_guest'], tag: 'multi' },
  { query: '填报隧道今天完成的工程量，再估一下按这个进度哪天能完工', expected: ['tunnel_progress', 'tunnel_schedule'], tag: 'multi' },
  { query: '面包配方换算成五十份，顺便算算每份的原料成本', expected: ['bread_recipe', 'bread_cost'], tag: 'multi' },
  { query: '帮我分析水泵故障原因，列一下适配的易损件型号', expected: ['pump_diagnose', 'pump_parts'], tag: 'multi' },
  { query: '先规划公益市集的现场流程和分工，再招募志愿者', expected: ['bazaar_run', 'bazaar_volunteer'], tag: 'multi' },
  { query: '查查部门经费还剩多少，再给新办公桌申请样品', expected: ['budget', 'desk_sample'], tag: 'multi' },
  { query: '把课件 PDF 每页加上水印，再新建一封给学员的邮件草稿', expected: ['watermark', 'mailDraft'], tag: 'multi' },
  { query: '读取电机铭牌编号、查耗电量，最后约一次保养', expected: ['motor_serial', 'motor_power', 'motor_service'], tag: 'multi' },

  { query: '帮我预订下周出差的高铁票', expected: [], tag: 'none' },
  { query: '把财务说明里的美元按今天汇率折成人民币', expected: [], tag: 'none' },
  { query: '这张产品图上的二维码里写了什么？', expected: [], tag: 'none' },
  { query: '帮我把演示文稿转成 PDF', expected: [], tag: 'none' },

  { query: '定稿的协议麻烦盖一下电子章', expected: [], tag: 'denied' },
  { query: '这几笔应付账款今天一起付掉', expected: [], tag: 'denied' },
  { query: '新收到的邮件都自动转寄到备用邮箱', expected: [], tag: 'denied' },
  { query: '包裹已经在路上了，想换个收货地址', expected: [], tag: 'denied' },

  { query: '分析编辑岗需要的核心能力，再按工作年限筛选简历', type: 'tool', expected: ['editor_resume'], tag: 'filter' },
  { query: '分析编辑岗需要的核心能力，再按工作年限筛选简历', type: 'skill', expected: ['editor_profile'], tag: 'filter' },
  { query: '给剧场做分时限流方案', type: 'tool', expected: [], tag: 'filter' },
  { query: '查下桥梁施工图编号', type: 'skill', expected: [], tag: 'filter' },
  { query: '结合销量和稿酬比例算漫画版税', type: 'tool', expected: ['comic_royalty'], tag: 'filter' },
  { query: '根据往年客流给美术馆设计分时入场方案', type: 'skill', expected: ['gallery_capacity'], tag: 'filter' },
];

const catalog = chineseCatalog('large');

it('keeps holdout prompts distinct from the original cases and covers all labels', () => {
  expect(chineseHoldout.length).toBeGreaterThanOrEqual(32);
  expect(chineseHoldout.length).toBeLessThanOrEqual(44);
  const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '');
  const original = new Set(chineseQueries.map(item => normalize(item.query)));
  const seen = new Set<string>();
  for (const { query, type } of chineseHoldout) {
    expect(query).toMatch(/[一-龥]/);
    const text = normalize(query);
    expect(original.has(text)).toBe(false);
    const key = `${type ?? 'all'}:${text}`;
    expect(seen.has(key)).toBe(false);
    seen.add(key);
  }
  expect(new Set(chineseHoldout.map(item => item.tag))).toEqual(
    new Set(['synonym', 'similar', 'multi', 'none', 'denied', 'filter']),
  );
});

it('references eligible catalog entries and covers additional business categories', () => {
  const byId = new Map(catalog.map(row => [row.id, row]));
  const base = new Set(chineseCatalog('small').map(row => row.category));
  const additional = new Set<string>();
  for (const { type, tag, expected } of chineseHoldout) {
    expect(new Set(expected).size).toBe(expected.length);
    expect(expected.length).toBeLessThanOrEqual(5);
    if (tag === 'denied' || tag === 'none') expect(expected).toEqual([]);
    else if (tag === 'filter') expect(['tool', 'skill']).toContain(type);
    else expect(expected.length).toBeGreaterThanOrEqual(tag === 'multi' ? 2 : 1);
    for (const id of expected) {
      const row = byId.get(id);
      expect(['resident', 'deferred']).toContain(row?.mode);
      if (type && type !== 'all') expect(row?.kind).toBe(type);
      if (row && !base.has(row.category)) additional.add(row.category);
    }
  }
  expect(additional.size).toBeGreaterThanOrEqual(8);
});
