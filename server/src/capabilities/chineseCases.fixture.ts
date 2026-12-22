export interface ChineseRow {
  id: string;
  name: string;
  description: string;
  category: string;
  provider?: string;
  keywords: string[];
  mode: 'resident' | 'deferred' | 'manual' | 'disabled';
  kind: 'tool' | 'skill';
}

interface ChineseQuery {
  query: string;
  type?: 'all' | 'tool' | 'skill';
  expected: string[];
  tag: 'synonym' | 'similar' | 'multi' | 'none' | 'denied' | 'filter';
}

type Entry = [id: string, name: string, description: string, keywords?: string[], mode?: ChineseRow['mode']];

function core(category: string, provider: string, skill: Entry, ...tools: Entry[]): ChineseRow[] {
  return [skill, ...tools].map(([id, name, description, keywords = [], mode = 'deferred'], i) => ({
    id, name, description, category, provider, keywords, mode, kind: i === 0 ? 'skill' : 'tool',
  }));
}

const small = [
  ...core('邮件', 'mailbox',
    ['digest', '邮件简报', '归纳未读来信，按紧急程度列出待办。'],
    ['mailSearch', '搜索邮件', '按主题、正文或附件名查找往来邮件。', ['邮箱', '检索']],
    ['mailSave', '保存邮件附件', '将选中的附件存到本地文件夹。', ['下载']],
    ['mailDraft', '新建邮件草稿', '填好收件人和正文，留待确认。'],
    ['mailArchive', '归档邮件', '将已处理的信件移出收件箱。'],
    ['mailForward', '自动转发来信', '把新邮件转寄至指定信箱。', [], 'disabled']),
  ...core('法务', 'legal',
    ['contractReview', '合同审查', '通读协议，标出履约风险和不对等条款。', ['审合同']],
    ['contractFields', '合同要素提取', '从合同中摘出双方、金额与到期日。'],
    ['contractDiff', '合同版本比对', '逐条列出两版合同的文字差异。'],
    ['clauseSearch', '条款库查询', '在标准条款库中查找参考措辞。'],
    ['seal', '加盖电子公章', '为定稿文件办理电子用印。', [], 'manual'],
    ['expiry', '合同到期提醒', '在续约截止日前发出通知。']),
  ...core('表格', 'sheets',
    ['sheetClean', '表格清洗', '梳理脏数据，统一日期格式并补齐缺失值。'],
    ['excel', '整理为Excel', '把记录按列整理并生成工作簿。', ['电子表格', 'xlsx']],
    ['dedup', '表格去重', '按指定列删除重复行。'],
    ['pivot', '数据透视表', '按多个维度分组统计数值。'],
    ['sheetMerge', '合并工作表', '把同列结构的多个表页纵向拼接。'],
    ['sheetSplit', '拆分工作表', '按字段值将一张表分成多个表页。']),
  ...core('日程', 'agenda',
    ['weeklyPlan', '每周排期', '根据任务优先级和空闲时段安排一周工作。'],
    ['free', '查询忙闲', '查看参会人日历中共同有空的时间。', ['空档']],
    ['book', '预订会议室', '锁定符合人数和设备要求的会议场地。'],
    ['release', '退订会议室', '取消场地预约并释放占用。'],
    ['invite', '发送会议邀请', '向参会人发出日历邀请函。'],
    ['reschedule', '会议改期', '调整已有会议的开始和结束时间。', ['延期']]),
  ...core('财务', 'ledger',
    ['expenseReview', '报销审核', '核对差旅凭证和报销标准，列出超支项。'],
    ['invoiceRead', '发票识别', '从票面图片读取税号和价税合计。'],
    ['invoiceCheck', '发票验真', '核验发票真伪及作废状态。', ['查验']],
    ['reconcile', '账单对账', '匹配银行流水与账簿，找出差额。'],
    ['budget', '预算余额查询', '查看部门尚可使用的经费。'],
    ['pay', '批量付款', '集中支付多笔应付账款。', [], 'manual']),
  ...core('文档', 'papers',
    ['proof', '文稿校对', '检查文章中的错别字、病句和标点。', ['纠错']],
    ['pdfMerge', '合并PDF', '将多份PDF按顺序拼成一个文件。'],
    ['pdfSplit', '拆分PDF', '按页码范围切分PDF文件。'],
    ['ocr', '扫描件转文字', '识别纸质扫描件，输出可编辑文本。', ['OCR']],
    ['toc', '插入文档目录', '根据标题层级生成带页码的目录。'],
    ['watermark', '文档水印', '在每页叠加浅色文字标记。']),
  ...core('图像', 'studio',
    ['poster', '海报设计', '围绕活动主题规划宣传海报的版面与配色。'],
    ['crop', '图片裁剪', '保留选定区域，去掉多余边缘。'],
    ['compress', '图片压缩', '在画质允许范围内减小图片体积。', ['瘦身']],
    ['cutout', '智能抠图', '分离主体并去除图片背景。', ['透明底']],
    ['resize', '图片缩放', '调整图像宽高像素。'],
    ['palette', '提取主色', '从图片采样生成常用色板。']),
  ...core('音视频', 'studio',
    ['minutes', '会议纪要', '从讨论内容梳理会议结论、责任人和行动项。'],
    ['transcribe', '录音转写', '把语音转换成带时间戳的逐字稿。', ['听写']],
    ['noise', '音频降噪', '削弱录音中的环境杂音。'],
    ['subtitle', '字幕对齐', '根据对白调整字幕时间轴。'],
    ['audio', '提取音轨', '从视频中单独导出声音。'],
    ['mute', '视频静音', '移除视频中的全部声音。']),
  ...core('物流', 'dispatch',
    ['route', '配送路线规划', '根据站点和送达时限安排车辆行程。'],
    ['track', '物流追踪', '凭运单号查看包裹运输进度。', ['查快递']],
    ['pickup', '预约揽件', '约定快递员上门取件的时间。'],
    ['label', '打印面单', '生成供贴在包裹上的寄递标签。'],
    ['receipt', '签收凭证查询', '查看收货时留下的签字照片。'],
    ['redirect', '包裹改址', '更改运输途中包裹的收货地址。', [], 'disabled']),
  ...core('库存', 'warehouse',
    ['inventory', '库存盘点', '核实实物与库存记录，汇总盘盈盘亏。'],
    ['stock', '库存查询', '查看各仓库中商品的可用数量。', ['存货'], 'resident'],
    ['inbound', '登记入库', '登记到货商品并增加库存。'],
    ['outbound', '登记出库', '记录领用数量并扣减库存。'],
    ['transfer', '仓间调拨', '将货物从一个仓库移到另一个仓库。'],
    ['restock', '补货预警', '当余量低于安全库存时提醒采购。']),
];

// 每个领域用六种业务对象共享一组适用操作；最后一项是综合流程。
type Pair = [string, string];
interface Domain {
  category: string;
  provider: string;
  objects: Pair[];
  actions: [string, string, string][];
}

const domains: Domain[] = [
  {
    category: '采购', provider: 'supply',
    objects: [['paper','纸张'], ['ink','墨盒'], ['box','包装箱'], ['lamp','灯具'], ['desk','办公桌'], ['fabric','面料']],
    actions: [
      ['quote','询价','向候选供应商征集报价。'], ['sample','申请样品','登记试用所需的样品规格。'],
      ['price','历史单价','查看近几次成交价格。'], ['lead','交期查询','确认供货周期和最早交付日期。'],
      ['order','采购下单','按选定规格生成采购单。'], ['select','选购方案','综合报价、质量和供货能力推荐供应商。'],
    ],
  },
  {
    category: '设备', provider: 'facilities',
    objects: [['lift','电梯'], ['pump','水泵'], ['fan','风机'], ['boiler','锅炉'], ['cooler','冷柜'], ['motor','电机']],
    actions: [
      ['serial','铭牌查询','读取型号与出厂编号。'], ['fault','报修','填写故障现象并提交维修单。'],
      ['service','保养预约','为定期维护安排技术人员。'], ['power','耗电统计','按日统计用电量。'],
      ['parts','备件清单','列出匹配的易损件型号。'], ['diagnose','故障诊断','结合运行参数和维修史推断异常原因。'],
    ],
  },
  {
    category: '培训', provider: 'academy',
    objects: [['safety','安全生产'], ['sales','销售技巧'], ['writing','公文写作'], ['aid','急救'], ['etiquette','商务礼仪'], ['design','工业设计']],
    actions: [
      ['enroll','课程报名','为学员预留听课名额。'], ['hours','学时查询','汇总已完成的课时。'],
      ['quiz','随堂测验','从题库抽取本节练习。'], ['grade','成绩登记','录入期末考核分数。'],
      ['cert','结业证书','为合格学员生成证书。'], ['teach','教案编排','按教学目标组织知识点和课堂活动。'],
    ],
  },
  {
    category: '招聘', provider: 'talent',
    objects: [['buyer','采购员'], ['editor','编辑'], ['cashier','出纳'], ['tester','测试员'], ['planner','策划师'], ['designer','插画师']],
    actions: [
      ['post','职位发布','公布岗位职责与任职要求。'], ['resume','简历筛选','按工作年限筛出候选简历。'],
      ['interview','面试安排','为应聘者分配面试官和场次。'], ['feedback','面评录入','记录面试评分和评语。'],
      ['offer','录用通知','生成包含入职日期的录用函。'], ['profile','岗位画像','分析岗位需求，提炼核心胜任能力。'],
    ],
  },
  {
    category: '园艺', provider: 'garden',
    objects: [['rose','月季'], ['orchid','兰花'], ['mint','薄荷'], ['basil','罗勒'], ['grape','葡萄'], ['lemon','柠檬']],
    actions: [
      ['water','浇水记录','记下灌溉时间和用水量。'], ['feed','施肥计算','按种植面积换算肥料用量。'],
      ['light','光照监测','统计每日有效日照时长。'], ['trim','修剪提醒','在适宜季节提示整枝。'],
      ['soil','土壤检测','读取根部土壤酸碱度。'], ['care','养护指导','结合叶片状态和气候制定养护计划。'],
    ],
  },
  {
    category: '场馆', provider: 'venues',
    objects: [['pool','游泳馆'], ['gym','健身房'], ['court','羽毛球馆'], ['rink','滑冰场'], ['theatre','剧场'], ['gallery','美术馆']],
    actions: [
      ['open','开放时间','查看节假日营业时段。'], ['ticket','售票','按场次和票种出票。'],
      ['refund','退票','撤销未使用的门票。'], ['gate','入场核销','核验票码并标记已入场。'],
      ['crowd','客流统计','统计每小时进出人数。'], ['capacity','限流预案','依据历史客流和容量规划分时入场。'],
    ],
  },
  {
    category: '餐饮', provider: 'canteen',
    objects: [['soup','汤品'], ['cake','蛋糕'], ['bread','面包'], ['salad','沙拉'], ['pasta','意面'], ['juice','果汁']],
    actions: [
      ['recipe','配方换算','按目标份数调整原料用量。'], ['cost','成本核算','计算每份原材料成本。'],
      ['allergy','过敏原标注','在菜单上标明易致敏成分。'], ['energy','热量估算','根据配料重量估算能量。'],
      ['taste','试吃评分','收集口感和风味评价。'], ['develop','新品研发','结合时令食材和顾客偏好设计新口味。'],
    ],
  },
  {
    category: '出版', provider: 'press',
    objects: [['novel','小说'], ['poem','诗集'], ['atlas','地图册'], ['comic','漫画'], ['textbook','教材'], ['essay','散文集']],
    actions: [
      ['isbn','书号登记','关联出版物编号和版次。'], ['cover','封面打样','生成供印前确认的封面样张。'],
      ['print','印量查询','统计各版次印刷册数。'], ['royalty','版税计算','按销量和约定比例计提稿酬。'],
      ['proofs','校样签收','记录样书交接情况。'], ['market','发行策划','选择读者群体和发行渠道，拟定上市节奏。'],
    ],
  },
  {
    category: '质量', provider: 'factory',
    objects: [['bolt','螺栓'], ['gear','齿轮'], ['bearing','轴承'], ['spring','弹簧'], ['pipe','钢管'], ['plate','铝板']],
    actions: [
      ['batch','批次追溯','查明生产线和原料批号。'], ['size','尺寸检验','对照公差判断尺寸是否合格。'],
      ['defect','缺陷登记','记录表面瑕疵的位置与等级。'], ['reject','不良率统计','计算抽检中不合格品占比。'],
      ['rework','返工派单','把不合格品交给指定班组。'], ['improve','工艺改进','分析常见缺陷并提出工序调整建议。'],
    ],
  },
  {
    category: '环保', provider: 'monitor',
    objects: [['dust','粉尘'], ['ozone','臭氧'], ['carbon','一氧化碳'], ['sulfur','二氧化硫'], ['nitrogen','二氧化氮'], ['smog','细颗粒物']],
    actions: [
      ['sensor','测点地图','标出监测站所在位置。'], ['reading','浓度查询','读取最新监测值。'],
      ['limit','超标告警','超过规定限值时通知值班员。'], ['trend','趋势曲线','绘制逐小时浓度变化图。'],
      ['calibrate','仪器校准记录','查看传感器上次校准结果。'], ['source','污染溯源','结合风向和多站读数分析污染来源。'],
    ],
  },
  {
    category: '客户服务', provider: 'support',
    objects: [['repair','维修工单'], ['return','退货工单'], ['exchange','换货工单'], ['complaint','投诉工单'], ['consult','咨询工单'], ['install','安装工单']],
    actions: [
      ['assign','分派','指定负责处理的客服人员。'], ['priority','优先级调整','更改队列中的紧急程度。'],
      ['urge','催办','提醒经办人尽快处理。'], ['close','结案','记录解决结果并关闭工单。'],
      ['survey','满意度回访','收集客户对服务的评价。'], ['review','复盘','分析处理耗时和客户反馈，定位服务短板。'],
    ],
  },
  {
    category: '交通', provider: 'fleet',
    objects: [['van','面包车'], ['bus','大巴车'], ['truck','货车'], ['taxi','出租车'], ['crane','吊车'], ['sweeper','清扫车']],
    actions: [
      ['mileage','里程登记','录入出车前后的里程表读数。'], ['fuel','油耗统计','计算百公里平均耗油量。'],
      ['annual','年检预约','选择检测站和验车时段。'], ['park','停车定位','查看车辆最后停放的位置。'],
      ['driver','司机排班','分配各班次驾驶员。'], ['renew','更新评估','结合车龄和维保开销评估换车时机。'],
    ],
  },
  {
    category: '活动', provider: 'events',
    objects: [['fair','展销会'], ['race','趣味跑'], ['show','音乐节'], ['salon','读书沙龙'], ['forum','行业论坛'], ['bazaar','公益市集']],
    actions: [
      ['checkin','现场签到','核对报名信息并记录到场情况。'], ['badge','制作胸牌','按参会名单排版姓名牌。'],
      ['volunteer','志愿者招募','发布服务岗位和所需人数。'], ['material','物料领用','记录现场物资的领取情况。'],
      ['guest','嘉宾接待','登记嘉宾抵达时间及接待人。'], ['run','执行策划','统筹现场流程、人员分工和应急措施。'],
    ],
  },
  {
    category: '租赁', provider: 'rental',
    objects: [['camera','相机'], ['tent','帐篷'], ['bike','自行车'], ['speaker','音箱'], ['projector','投影仪'], ['tripod','三脚架']],
    actions: [
      ['rent','租金试算','根据租期估算总费用。'], ['deposit','押金登记','记录已收保证金数额。'],
      ['extend','续租','延长租用期限。'], ['inspect','归还验收','核实归还时的外观和配件。'],
      ['late','逾期催还','向超期未还的租客发送提示。'], ['rate','定价分析','根据淡旺季和出租率设计分档租价。'],
    ],
  },
  {
    category: '工程', provider: 'site',
    objects: [['bridge','桥梁'], ['road','公路'], ['tunnel','隧道'], ['dam','水坝'], ['port','码头'], ['rail','铁路']],
    actions: [
      ['drawing','图纸索引','按标段查找施工图编号。'], ['progress','进度填报','登记当日完成的工程量。'],
      ['shift','施工日志','记录现场天气和作业班组。'], ['risk','隐患上报','提交施工现场的安全隐患。'],
      ['accept','验收登记','记录分项工程验收结论。'], ['schedule','工期推演','依据工序依赖和资源约束预测完工时间。'],
    ],
  },
];

export function chineseCatalog(size: 'small' | 'large'): ChineseRow[] {
  const rows = small.map(row => ({ ...row, keywords: [...row.keywords] }));
  if (size === 'large') {
    for (const { category, provider, objects, actions } of domains) {
      for (const [objectId, object] of objects) {
        actions.forEach(([actionId, action, detail], index) => {
          rows.push({ id: `${objectId}_${actionId}`, name: object + action, description: `${object}：${detail}`,
            category, provider, keywords: [], mode: 'deferred', kind: index === actions.length - 1 ? 'skill' : 'tool' });
        });
      }
    }
  }
  return rows;
}

// 只标直接完成意图的能力，不把可能用到的前置步骤计为必选。
export const chineseQueries: readonly ChineseQuery[] = [
  { query: '翻翻邮箱里以前的往来信件', expected: ['mailSearch'], tag: 'synonym' },
  { query: '帮我看看这份协议有什么坑', expected: ['contractReview'], tag: 'synonym' },
  { query: '大家什么时候都有空', expected: ['free'], tag: 'synonym' },
  { query: '这张票据是真是假', expected: ['invoiceCheck'], tag: 'synonym' },
  { query: '给照片瘦个身', expected: ['compress'], tag: 'synonym' },
  { query: '快递到哪儿了', expected: ['track'], tag: 'synonym' },
  { query: '仓里还剩多少货', expected: ['stock'], tag: 'synonym' },
  { query: '帮文章挑挑错字', expected: ['proof'], tag: 'synonym' },
  { query: '取消会议室预约', expected: ['release'], tag: 'similar' },
  { query: '订一间能开会的会议室', expected: ['book'], tag: 'similar' },
  { query: '把一份PDF按页拆开', expected: ['pdfSplit'], tag: 'similar' },
  { query: '把多份PDF合成一本', expected: ['pdfMerge'], tag: 'similar' },
  { query: '这批货刚到，登记入库', expected: ['inbound'], tag: 'similar' },
  { query: '登记领用出库', expected: ['outbound'], tag: 'similar' },
  { query: '从视频里单独导出声音', expected: ['audio'], tag: 'similar' },
  { query: '视频去掉声音只留画面', expected: ['mute'], tag: 'similar' },
  { query: '找邮件里的合同并整理成Excel', type: 'all', expected: ['mailSearch', 'contractFields', 'excel'], tag: 'multi' },
  { query: '对比两版合同，再审查履约风险', expected: ['contractDiff', 'contractReview'], tag: 'multi' },
  { query: '查大家的空档、订会议室并发会议邀请', expected: ['free', 'book', 'invite'], tag: 'multi' },
  { query: '录音先降噪再转写，最后整理会议纪要', expected: ['noise', 'transcribe', 'minutes'], tag: 'multi' },
  { query: '合并工作表后删除重复行', expected: ['sheetMerge', 'dedup'], tag: 'multi' },
  { query: '识别发票上的税号并验真', expected: ['invoiceRead', 'invoiceCheck'], tag: 'multi' },
  { query: '裁剪图片后再压缩', expected: ['crop', 'compress'], tag: 'multi' },
  { query: '查明天的潮汐', expected: [], tag: 'none' },
  { query: '给古诗标注平仄', expected: [], tag: 'none' },
  { query: '帮我调吉他弦', expected: [], tag: 'none' },
  { query: '预测下一次月食', expected: [], tag: 'none' },
  { query: '解一道微积分题', expected: [], tag: 'none' },
  { query: '把这段话翻译成法语', expected: [], tag: 'none' },
  { query: '加盖电子公章', expected: [], tag: 'denied' },
  { query: '批量付款', expected: [], tag: 'denied' },
  { query: '自动转发来信', expected: [], tag: 'denied' },
  { query: '包裹改址', expected: [], tag: 'denied' },
  { query: '会议纪要', type: 'skill', expected: ['minutes'], tag: 'filter' },
  { query: '会议纪要', type: 'tool', expected: [], tag: 'filter' },
  { query: '物流追踪', type: 'tool', expected: ['track'], tag: 'filter' },
  { query: '物流追踪', type: 'skill', expected: [], tag: 'filter' },
  { query: '合同审查与合同要素提取', type: 'skill', expected: ['contractReview'], tag: 'filter' },
  { query: '合同审查与合同要素提取', type: 'tool', expected: ['contractFields'], tag: 'filter' },
];
