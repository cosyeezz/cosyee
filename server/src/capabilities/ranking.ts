/** Small offline index. Tokens are retrieval terms, not a provider tokenizer. */
const synonyms = [
  ['邮件','电子邮件','邮箱','信箱','信件','mail','email','收件箱'],
  ['表格','工作簿','excel','xlsx','电子表格','试算表','工作表'],
  ['演示文稿','幻灯片','演示稿','ppt','pptx','powerpoint'],
  ['文档','文书','文字处理','word','docx'],
  ['合同','合约','协议书','契约'],
  ['检索','搜寻','搜索','查找','查询','search','find'],
  ['PDF','便携文档','pdf文件'],
  ['照片','图片','图像','image'],
  ['浏览器','网页','browser','网站'],
  ['日程','日历','calendar'],
  ['账单','付款单','bill'],
  ['翻译','译文','translate'],
  ['图表','绘图','可视化','chart'],
  ['压缩包','归档包','zip'],
  ['视频','影片','video'],
  ['音频','声音','audio'],
  ['单据','票据','凭单'],
  ['验真','验证真伪','真假','真伪','真伪鉴定','真伪查验','核验'],
  ['发票','invoice'],
  ['库存','存货','仓储','stock','inventory'],
  ['仓库','库房','货仓','warehouse'],
  ['数量','多少','数目','总数','总量','quantity'],
  ['提取','抽取','摘取','抽出','extract'],
  ['空闲','有空','空档','忙闲','空余','可用时间','availability'],
  ['纪要','纪要整理','纪要生成','会议记录','minutes'],
  ['物流','快递','货运','快运','logistics'],
  ['进度','进展','追踪','跟踪','tracking'],
  ['合并','拼接','合成','合为','整合','merge'],
  ['拆分','拆开','切分','分割','分拆','split'],
  ['比较','比对','对比','差异','compare','diff'],
  ['压缩','瘦身','压小','compress'],
  ['校对','纠错','错字','错别字','修正','proofread'],
  ['预订','预定','预约','book','reserve'],
  ['退订','取消','撤销','撤回','cancel'],
  ['去掉','移除','去除','移去','remove'],
  ['签约','签订','签署','签字'],
  ['识别','辨认','辨识','recognize'],
  ['发送','寄出','发出','传送','send'],
  ['绘制','绘画','画图','draw'],
  ['会议','开会','例会','meeting'],
  ['审核','审查','复核','审阅','review'],
  ['货物','商品','货品','产品','goods'],
  ['时长','工时','学时','课时','用时','小时','分钟','耗时','duration','hours'],
  ['能量','热量','千卡','大卡','千焦','卡路里','calories','kcal'],
  ['里程','路程','距离','千米','公里','distance'],
  ['重量','质量单位','公斤','千克','weight'],
  ['费用','花费','资费','收费','价格','单价','多少钱','price','fee'],
  ['名额','余票','剩余名额','空位','余位'],
  ['生成','创建','新建','建立','create'],
  ['统计','累计','合计','总计','汇总','总共','total'],
  ['预测','推测','预估','估计','估算','预计','estimate'],
].map(group=>group.map(s=>s.toLowerCase()));
const aliases=new Map(synonyms.flatMap(group=>group.map(word=>[word,group[0]] as const)));
const han=/\p{Script=Han}/u;
const ignored = new Set(('the to is for is by and of on at in only user one an from are or with this it if that all use used can you when a your these as any into current '
  +'using use this tool tools allow must should same via before after do not no then per cosyee mcp json useful will its returns name called call '
  +'使用 需要 一个 进行 当前 工具 支持 用户 只有 需要 可以 根据 不要 要求 将会 允许 之前 之后 本次 指定 如果 以及 帮我 我们 以下 在此 所有 '
  +'那个 看看 以前 大家 什么时候 哪儿 这张 这次 现在 以前 一下 多少次 之前 后来 帮忙 事情 有什么 时候 今天 明天 这份 其中 这个 什么 帮忙 怎么 如何 最后 帮助 必须 用于 或者 其他 已有 有效 对应 命令 需要 文件中的 相关').split(/\s+/u));
const stop=new Set(Array.from('我要请把和给的了是由或从里再到能将出做用在上有想看下这那与中为并帮吗哪啊个一份还'));
const segmenter = new Intl.Segmenter('zh',{granularity:'word'});
export const normalized=(s:string)=>s.normalize('NFKC').toLowerCase().trim();
export function termKey(term:string){return aliases.get(normalized(term))??normalized(term)}
/** Short labels for local fallback and display. Retrieval n-grams never go in the session prompt. */
export function localPhrases(source:string) {
  const phrases:string[]=[];
  for(const {segment,isWordLike} of segmenter.segment(normalized(source).replace(/[_./-]+/g,' '))){
    if(!isWordLike||segment.length<2||segment.length>30||ignored.has(segment)||/^\p{N}+$/u.test(segment))continue;
    phrases.push(segment);
    if(phrases.length>=12)break;
  }
  return phrases;
}
const compounds=Array.from(aliases).filter(([s])=>s.length>2&&han.test(s));
export function terms(source:string){
  const text=normalized(source);
  const tokens:string[]=[];
  for(const block of text.match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu)??[]){
    if(!han.test(block)){
      if(!ignored.has(block))tokens.push(aliases.get(block)??block);
      continue;
    }
    const chars=Array.from(block);
    if(chars.length===1&&!stop.has(block))tokens.push(block);
    for(let i=0;i<chars.length-1;i++){
      const pair=chars[i]+chars[i+1];
      if(!ignored.has(pair)&&(!stop.has(chars[i])&&!stop.has(chars[i+1])||aliases.has(pair)))tokens.push(aliases.get(pair)??pair);
    }
    for(const [word,key] of compounds)if(block.includes(word))tokens.push(key);
  }
  return tokens;
}
function queryTerms(query:string) {
  // Short requests often use separated verbs or a single-character verb followed by an object.
  const text=normalized(query).replace(/([\p{Script=Han}])(?:一?个|一下|一)\1/gu,'$1')
    .replace(/(\p{Script=Han})个(\p{Script=Han})/gu,'$1$2').replace(/是([\p{Script=Han}])是([\p{Script=Han}])/gu,'$1$2');
  const keys=new Set(terms(text));
  if (/(?:^|[，。的再并和帮我])(?:找|查|搜|翻)(?![找询索查])/u.test(text))keys.add('检索');
  if (/(?:^|[，。再并和帮我])订(?!单|阅)/u.test(text))keys.add('预订');
  if (/剩|余量|现货/u.test(text)&&/仓|库存|存货|货品|货物/u.test(text))keys.add('库存');
  return {keys, significant:new Set(localPhrases(text).map(termKey))};
}
// Preserve the actual spelling as well as the alias. A query verb and its alias
// are one piece of evidence, not an extra match on the shared characters.
function evidence(query: string, keys: ReadonlySet<string>) {
  const chars = new Map<string, Set<string>>();
  const literal = new Map<string, string[]>();
  for (const key of keys) chars.set(key,new Set(key));
  for (const [word,key] of aliases) {
    if (!chars.has(key) || !query.includes(word)) continue;
    for (const c of word) chars.get(key)!.add(c);
    const current = literal.get(key) ?? [];
    if (!current.some(w=>w.includes(word))) literal.set(key,[...current.filter(w=>!word.includes(w)),word]);
  }
  return {chars,literal};
}

// These verbs describe what to do, not what to operate on. When a request
// supplies an object, a verb alone is insufficient to select one of its tools.
const actions = new Set(['检索','生成','统计','比较','去掉','识别','合并','提取','发送','审核','预订','退订','拆分']);
const joiners = new Set(['和','与','并','再','以及','然后','随后','同时','另外','接着','最后','并且','顺便','and','then']);
function clauses(text: string) {
  const result: string[] = [];
  let segment = '';
  function finish() {
    const part = segment.trim();
    segment = '';
    if (!part || result.length >= 12) return;
    result.push(part);
  }
  for (const token of segmenter.segment(text)) {
    // Only split independent words. A conjunction character may be part of a name.
    if (joiners.has(token.segment) || /^[、,。;!?！？]$/u.test(token.segment)) finish();
    else segment += token.segment;
  }
  finish();
  return result.length < 2 ? [] : result.map(part=>queryTerms(part).keys).filter(set=>set.size);
}

export interface IndexedEntry {id?: string; name:string;description:string;category:string;keywords:string[]}
export class LocalRanking<T extends IndexedEntry> {
  private readonly postings=new Map<string,{n:number;tf:number;primary:boolean;named:boolean}[]>();
  private readonly length:number[]=[];
  private readonly labels:string[]=[];
  private readonly mean:number;
  constructor(private readonly entries:readonly T[]) {
    let total=0;
    entries.forEach((entry,n)=>{
      this.labels.push(normalized([entry.name,...entry.keywords,entry.description.slice(0,640)].join(' ')));
      const weighted=new Map<string,number>();
      const add=(s:string,w:number)=>{
        for(const token of terms(s))weighted.set(token,(weighted.get(token)??0)+w);
      };
      add(entry.name,4);
      const named=new Set(weighted.keys());
      for(const key of entry.keywords)add(key,2.4);
      const salient=new Set(weighted.keys());
      add(entry.description.slice(0,640),1);
      add(entry.category,1.3);
      let size=0;
      for(const [key,tf] of weighted){
        const posting=this.postings.get(key)??[];
        posting.push({n,tf,primary:salient.has(key),named:named.has(key)});this.postings.set(key,posting);size+=tf;
      }
      this.length.push(size);total+=size;
    });
    this.mean=total/Math.max(entries.length,1)||1;
  }
  search(query:string){
    const text=normalized(query);
    const parts = clauses(text);
    const {keys,significant}=queryTerms(query);
    const transforms=/(?:整理|导出|保存|生成|汇总|改写|翻译|转[换写]?)(?:成|为)|\binto\b/u.test(text);
    const {chars:spelling,literal} = evidence(text,keys);
    const multi=parts.length > 1 || (transforms && [...keys].filter(k=>this.postings.has(k)).length>1);
    const k1=1.2,b=.75;
    type Match={n:number;score:number;direct:boolean;primary:boolean;overlap:Map<string,number>};
    const candidates=new Map<number,Match>();
    for(const term of keys){
      const list=this.postings.get(term);
      if(!list)continue;
      const idf=Math.log(1+(this.entries.length-list.length+.5)/(list.length+.5));
      // Combine the synonym posting with the extra information supplied by its literal form.
      // If every match uses the same wording this contributes nothing.
      const forms=literal.get(term);
      const exact=forms ? new Set(list.filter(p=>forms.some(f=>this.labels[p.n].includes(f))).map(p=>p.n)) : undefined;
      const bonus=exact?.size ? Math.log(list.length/exact.size) : 0;
      for(const {n,tf,primary,named} of list){
        const match=candidates.get(n)??{n,score:0,direct:false,primary:false,overlap:new Map<string,number>()};
        const norm=k1*(1-b+b*this.length[n]/this.mean);
        const value=(idf+(exact?.has(n)?bonus:0))*tf*(k1+1)/(tf+norm);
        match.score+=value;
        match.primary ||= primary;
        match.direct ||= named;
        match.overlap.set(term,value);
        candidates.set(n,match);
      }
    }
    // Unigrams never create candidates. They only help distinguish close Chinese names
    // when the user inserts words or uses wording that splits a compound.
    const letters=new Set(Array.from(text).filter(c=>han.test(c)&&!stop.has(c)));
    // A brief request may include modal words and single characters. Keep these
    // out of the lexical evidence without ignoring an entire unknown operation.
    const residue=Array.from(segmenter.segment(text))
      .filter(s=>s.isWordLike && han.test(s.segment) && !ignored.has(s.segment))
      .flatMap(s=>Array.from(s.segment)).filter(c=>!stop.has(c));
    const keep=(m:Match)=>{
      if(m.overlap.size>1)return true;
      const name=normalized(this.entries[m.n].name);
      if(name&&text.includes(name))return true;
      const term=m.overlap.keys().next().value!;
      if (actions.has(term) && multi && !parts.some(part=>part.size===1 && part.has(term))) return false;
      if(multi&&(m.direct||transforms&&m.primary))return true;
      const other=residue.filter(c=>!spelling.get(term)!.has(c));
      const item=this.entries[m.n];
      const extra=new Set(other.filter(c=>item.name.includes(c)||item.description.includes(c)));
      if(m.direct && extra.size >= (significant.size<=2 && significant.has(term) ? 1 : 2))return true;
      if(significant.size<=1 && (other.length<=1||significant.has(term)&&m.direct))return true;
      return multi&&m.primary&&significant.has(term)&&significant.size<=2;
    };
    const ranked=[...candidates.values()].filter(keep);
    if(!ranked.length)return [];
    for(const m of ranked){
      const item=this.entries[m.n];
      const rest=new Set(letters);
      for(const term of m.overlap.keys())for(const c of spelling.get(term)!)rest.delete(c);
      const extra=Array.from(rest).filter(c=>item.name.includes(c)||item.description.includes(c));
      m.score*=1+Math.min(.5,extra.length*.14);
    }
    const stable = (n: number) => {
      const entry = this.entries[n];
      return entry.id ?? JSON.stringify([entry.name,entry.category,entry.description,entry.keywords]);
    };
    const order = (a:Match,b:Match) => {
      if (a.score !== b.score) return b.score-a.score;
      const lhs=stable(a.n),rhs=stable(b.n);
      return lhs<rhs ? -1 : lhs>rhs ? 1 : 0;
    };
    ranked.sort(order);
    // A repeated operation for a different subject shouldn't crowd out another intent.
    // A strict subset is weaker evidence for the same intent. For multiple
    // intents, limit this penalty to alternatives in the same category.
    const leaders=new Map<string,Match[]>();
    for(const m of ranked){
      const category=multi ? this.entries[m.n].category : '';
      const group=leaders.get(category)??[];
      if(group.some(other=>other.overlap.size>m.overlap.size&&[...m.overlap.keys()].every(k=>other.overlap.has(k)))) {
        m.score*=.16;
      } else if(group.length<16){
        group.push(m);leaders.set(category,group);
      }
    }
    const cutoff=ranked[0].score*(multi ? .20 : .56);
    ranked.sort(order);
    // Do not let a long or frequently repeated intent hide an unrelated short one.
    // Choose one supported result per clause before filling the remaining places.
    const winners=new Set<Match>();
    if (parts.length > 1) for (const part of parts) {
      let best: Match | undefined, score=0;
      for (const m of ranked) {
        let local=0;
        for (const key of part) local+=m.overlap.get(key) ?? 0;
        if (!local) continue;
        // Prefer matches that share more of the surrounding request for omitted subjects.
        const weight=local*Math.sqrt(m.score);
        if (weight>score) {best=m; score=weight;}
      }
      if (best) winners.add(best);
    }
    for (const m of ranked) if (m.score>=cutoff) winners.add(m);
    return [...winners].map(m=>this.entries[m.n]);
  }
}
export function estimateTokens(text:string) {
  let ascii=0,wide=0;
  for(const ch of text)if(ch.charCodeAt(0)<=127)ascii++;else wide++;
  return Math.ceil(ascii/3.5+wide*1.25);
}
