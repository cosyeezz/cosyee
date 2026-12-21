(() => {
  'use strict'
  const { project, compare, metrics } = HealthData
  const $ = selector => document.querySelector(selector)
  const pages = ['健康概览','服务状态','资源分布','用户体验','变化趋势','调用链','异常中心','诊断报告']
  const scenes = ['异常','正常','加载','空','失败','过期','离线','拒绝','风暴','恢复','未知','外部快照']
  const missing = { 加载:'正在读取快照…', 空:'此范围没有样本', 失败:'快照读取失败', 过期:'快照已过期', 离线:'节点离线，恢复情况未知', 拒绝:'未授权，无法查看快照', 未知:'覆盖不足，健康状态未知' }
  const dialog = $('dialog')
  const now = Date.UTC(2026,11,21,10,30)
  const fmt = at => new Date(at).toISOString().slice(0,19).replace('T',' ')
  const value = (n,unit='') => n == null ? '未知' : `${n}${unit}`
  const ms = n => value(n,' ms')
  const name = r => `${metrics[r.metric]} · ${r.service}`
  const code = r => `A-${r.operation ?? '未知'} / ${r.at}`
  const alert = r => ['关注','警告','严重','紧急'].includes(r.level)
  const active = r => alert(r) && !r.recovered
  const tone = r => r.recovered || r.level === '正常' ? 'ok' : ['严重','紧急'].includes(r.level) ? 'danger' : alert(r) ? 'warn' : 'text-2'
  const status = r => `<i class="dot" style="--tone:var(--${tone(r)})"></i>${r.recovered ? '已恢复' : r.level || r.status}`
  const button = (label,action,primary=false) => `<button class="ui-btn${primary?' primary':''}" data-act="${action}">${label}</button>`
  const options = (list,selected) => list.map(v => `<option${String(v)===String(selected)?' selected':''}>${v}</option>`).join('')
  const bar = (n,max,color='accent') => n == null ? '' : `<div class="tick"><i style="width:${Math.min(100,n/Math.max(1,max)*100)}%;--tone:var(--${color})"></i></div>`
  const stats = entries => `<div class="stats">${entries.map(([label,v])=>`<div><small>${label}</small><strong>${v}</strong></div>`).join('')}</div>`
  let data=[], rows=[], page=0, scene='异常', offset=0, filter={}, history='当前', paused=false, pending, selected, stage=0, query='', mode='实际用量', client='全部客户端'
  let returnTo, returnY, view='', picked=new Set(), report=false, generation=0
  const actions = new Map()
  const demo = () => scene !== '外部快照'
  const spans = [['切换请求',0,620],['受理',0,38],['读取历史',38,422],['排队等待',38,310],['并行预取',50,166],['界面提交',460,120],['可见帧',580,null]]
  function simulate(s) {
    if (missing[s]) return []
    const fixtures = [ ['switch','Runtime',620,240,310,'严重'], ['queue','Storage',310,86,92,'警告'], ['ack','Mailbox',38,40,38], ['text','Driver',880,900,908], ['gap','Web',94,100,90], ['cancel','Delegate',61,60,65] ]
    return project(Array.from({length:s==='风暴'?125:fixtures.length},(_,i)=>{
      const [metric,service,p95,baseline,after,level='正常'] = fixtures[i%fixtures.length]
      const current = s==='正常'?baseline:p95
      return { metric,service,at:now-i*5000,node:i<4?1:2,session:i<2?7:8,operation:104+i,task:42+i,client:['Web','桌面','移动'][i%3],
        p50:Math.round(current*.54),p95:current,p99:Math.round(current*1.3),baseline,n:264-i,after,afterN:205,matched:i!==5,
        version:17,nextVersion:18,error:i===1?0.3:0,cpu:32+i%10,rss:480+i,backlog:i===1?12:0,affected:i===0?18:3,
        level:s==='正常'?'正常':s==='风暴'?'严重':level,recovered:s==='恢复'&&level!=='正常' }
    }))
  }
  function reset() { filter={}; offset=0; history=scene==='恢复'?'已恢复':'当前'; query=''; client='全部客户端'; selected=null; picked.clear(); report=false }
  function load(s,items) {
    generation++; pending=null; paused=false; if(dialog.open) dialog.close()
    $('#body').replaceChildren(); returnTo=null
    scene=s; data=items || simulate(s); actions.clear(); reset(); draw()
  }
  // Push only pre-authorized, redacted aggregates. No polling or browser persistence.
  window.healthCenter = Object.freeze({
    replace(items) { try { load('外部快照',project(items)) } catch { load('失败') } },
    offer(items) {
      try { pending=project(items); if (!document.hidden) $('#pending').hidden=false } catch { load('失败') }
    },
    revoke() { load('拒绝') }
  })
  document.addEventListener('visibilitychange',()=>{ if (!document.hidden && pending) $('#pending').hidden=false })
  $('#file').onchange=async e=>{
    const f=e.target.files[0]; e.target.value=''; if(!f) return
    const token=++generation
    try {
      if(f.size>262144) throw new RangeError()
      const text=await f.text()
      if(token===generation) window.healthCenter.replace(JSON.parse(text))
    } catch { if(token===generation) load('失败') }
  }
  $('#theme').onclick=()=>{ const root=document.documentElement; root.dataset.theme=root.dataset.theme==='dark'?'light':'dark' }
  $('#scenario').innerHTML=options(scenes); $('#scenario').lastElementChild.disabled=true
  $('#scenario').onchange=e=>load(e.target.value)
  $('#refresh').onclick=()=>{ paused=!paused; draw() }
  $('#pending').onclick=()=>{ if(pending && !paused) load('外部快照',pending) }
  $('#mobile').innerHTML=options(pages)
  $('#mobile').onchange=e=>go(pages.indexOf(e.target.value))
  function go(i) { page=i; offset=0; draw(); window.scrollTo(0,0) }
  const latest = () => Math.max(0,...data.map(r=>r.at))
  function scope() {
    const keys={ node:'全部节点',service:'全部服务',session:'全部会话',minutes:'近 15 分钟' }
    $('#scope').innerHTML=Object.entries(keys).map(([key,label])=>{
      const list=key==='minutes'?['近 5 分钟','近 60 分钟']:[...new Set(data.map(r=>r[key]).filter(x=>x!=null))]
      return `<select aria-label="${label}" data-filter="${key}"><option value="">${label}</option>${list.map(v=>`<option value="${v}" ${String(v)===filter[key]?'selected':''}>${key==='node'?'节点 ':key==='session'?'会话 ':''}${v}</option>`).join('')}</select>`
    }).join('')+button('清除筛选','reset')
    const cutoff=latest()-Number((filter.minutes||'近 15 分钟').split(' ')[1])*60000
    rows=data.filter(r=>r.at>=cutoff && ['node','service','session'].every(k=>!filter[k] || String(r[k])===filter[k]))
    $('#stamp').textContent=`${demo()?'合成演示':'外部快照'}${data.length?' · '+fmt(latest())+' UTC':''} · ${demo()?'缺 CLI 源时间':'仅含授权摘要'}${paused?' · 已锁定':''}`
    $('#refresh').textContent=paused?'恢复刷新':'暂停刷新'; $('#pending').hidden=!pending; $('#pending').disabled=paused
  }
  function list(items,render) {
    if(!items.length) return '<p>此范围没有匹配记录</p>'
    if(offset>=items.length) offset=0
    return items.slice(offset,offset+50).map(render).join('')+(items.length>50?`<div class="row">${offset?button('上一页','prev'):''}${offset+1}–${Math.min(offset+50,items.length)} / ${items.length}${offset+50<items.length?button('下一页','next'):''}</div>`:'')
  }
  const key = r => data.indexOf(r)
  const flag = r => actions.get(r)||''
  function incident(r) {
    return `<div class="line"><div class="fill"><b>${name(r)}</b><br><small>${status(r)} · ${ms(r.p95)} · ${value(r.affected)} 个会话 ${flag(r)}</small></div>${button('详情','detail:'+key(r))}${button('AI 预览','ai:'+key(r))}</div>`
  }
  function overview() {
    const issues=rows.filter(active), first=issues[0], known=rows.filter(r=>r.p95!=null), totals=demo()&&!Object.values(filter).some(Boolean)&&scene!=='风暴'
    const title=first?`${metrics[first.metric]}异常 · ${value(first.affected)} 个会话受影响`:rows.every(r=>r.level==='正常'||r.recovered)?'当前没有活动异常':'覆盖不足，健康状态未知'
    const hero=`<article class="row"><div class="fill"><strong>${title}</strong>${first?`节点 ${value(first.node)} · ${first.service} · p95 ${ms(first.p95)}，基线 ${ms(first.baseline)}`:'最近变化见下方快照'}</div>${first?button('查看异常','detail:'+key(first),true)+button('AI 分析与优化','ai:'+key(first)):''}</article>`
    const summary=stats([['在线节点',totals?'2 / 3':'未知'],['活动异常',rows.some(r=>r.level&&r.level!=='未知')?issues.length:'未知'],['未知节点',totals?1:'未知'],['样本覆盖',`${known.length} / ${rows.length}`]])
    return hero+summary+(totals?'<p>可用性 99.8%（有效 899 / 901 秒） · 活跃会话 26 · 实例 4 · CPU 46% · 内存 62% · 磁盘 71%</p>':'')+`<div class="grid"><section><h2>体验延迟 · p95</h2><p>本次 / 基线 · 样本量</p>${rows.filter(r=>['ack','text','switch','gap'].includes(r.metric)).slice(0,4).map(r=>`<div class="line"><div class="fill"><b>${metrics[r.metric]}</b>${bar(r.p95,Math.max(r.baseline||0,r.p95||0)*1.1,tone(r))}</div><span>${ms(r.p95)} / ${ms(r.baseline)}<br><small>n = ${value(r.n)}</small></span></div>`).join('')||'无体验样本'}</section><section><h2>${issues.length?'优先处理':'最近变化'}</h2>${issues.length?issues.slice(0,3).map(incident).join('') : rows.slice(0,3).map(r=>`<div class="line">${status(r)} · ${name(r)} · ${ms(r.p95)}</div>`).join('')}${button('全部异常 →','page:6')}</section></div>`
  }
  function services() {
    return `<section>${list(rows,r=>`<details><summary>${status(r)}　<b>${r.service}</b> · ${metrics[r.metric]}　p95 ${ms(r.p95)}　错误 ${value(r.error,'%')}　积压 ${value(r.backlog)}　RSS ${value(r.rss,' MiB')}</summary><p>${fmt(r.at)} UTC · ${demo()?'依赖 Host · '+(alert(r)?'触发阈值':'未触发阈值'):'依赖未知'} · ${r.status}</p>${alert(r)?button('查看异常','detail:'+key(r)):''}</details>`)}</section>`
  }
  function resources() {
    return `<div class="row">${['实际用量','分配额度'].map(m=>`<button data-act="mode:${m}" aria-pressed="${mode===m}">${m}</button>`).join('')}</div><section><h2>全局 · 共享进程不按会话累加</h2>${list(rows,r=>`<details open><summary>节点 ${value(r.node)} · ${r.service} · ${r.status}</summary>${demo()?`<details open><summary>VM · 沙箱 01 · Host 共享</summary>${mode==='分配额度'?'4 核 / 8 GiB':`<b>${r.service}</b> · CPU ${value(r.cpu,'%')} · RSS ${value(r.rss,' MiB')}${bar(r.cpu,100)}`}<p>关联会话 ${value(r.session)} · 独占量未知</p></details>`:mode==='实际用量'?`CPU ${value(r.cpu,'%')} · RSS ${value(r.rss,' MiB')}`:'未提供额度'}</details>`)}</section>`
  }
  function experience() {
    return `<select aria-label="客户端" id="client">${options(['全部客户端','Web','桌面','移动'],client)}</select><section>${list(rows.filter(r=>client==='全部客户端'||client===r.client),r=>`<div class="line"><div class="fill"><b>${name(r)}</b><p>${r.client||'未知'} · ${r.status} · n = ${value(r.n)}</p>p50 ${ms(r.p50)}　p95 ${ms(r.p95)}　p99 ${ms(r.p99)}</div>${button('峰值链路','trace:'+key(r))}</div>`)}</section>`
  }
  function plot(series) {
    const peak=Math.max(1,...series)
    return `<svg role="img" aria-label="合成曲线，峰值 ${peak}" viewBox="0 0 400 100" preserveAspectRatio="none"><polyline fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke" points="${series.map((n,i)=>`${i*400/(series.length-1)},${95-90*n/peak}`).join(' ')}"/></svg>`
  }
  function comparison(r) {
    const result=compare(r), delta=result==='证据不足'?'':` · Δ ${+(r.after-r.p95).toFixed(2)} ms`
    return `<div class="line"><div class="fill"><b>${name(r)}</b> · 任务 ${value(r.task)}<p>前 v${value(r.version)}　${ms(r.p95)} / n=${value(r.n)}　→　后 v${value(r.nextVersion)}　${ms(r.after)} / n=${value(r.afterN)}</p>${r.matched?'同负载配对':'条件未匹配'}</div><b>${result}${delta}</b></div>`
  }
  function trends() {
    const r=rows.includes(selected)?selected:rows[0]
    const ordered=[r,...rows.filter(item=>item!==r)]
    return `<section><h2>优化前后 · p95</h2><p>按同组且两窗各 ≥ 100 个样本判断方向，不代表显著性。</p>${demo()?`<p>${name(r)} · 并发 8 · 历史 1 万条 · 10:25 维护 · v17 → v18</p>${plot([r.baseline,r.baseline,r.p95*.7,r.p95,r.p95*.8,r.after,r.after])}<div class="row">${button('锁定近 5 分钟','lock')}${button('查看峰值','trace:'+key(r))}</div>`:''}${list(ordered,comparison)}</section>`
  }
  function traces() {
    return `<div class="row"><input class="ui-input" id="query" type="search" maxlength="32" aria-label="定位编号" placeholder="异常、会话、任务、操作编号">${button('定位','search')}</div><section>${list(rows.filter(r=>!query||[code(r),r.task,r.operation,r.session].some(v=>v!=null&&String(v).includes(query))),r=>`<div class="line"><div class="fill"><b>${name(r)}</b> · 操作 ${value(r.operation)}<p>会话 ${value(r.session)} · 任务 ${value(r.task)} · ${fmt(r.at)}</p></div>${button('打开链路','trace:'+key(r))}</div>`)}</section>`
  }
  function alerts() {
    return `<div class="row">${['当前','历史','已恢复'].map(h=>`<button aria-pressed="${history===h}" data-act="history:${h}">${h}</button>`).join('')}</div><section>${list(rows.filter(r=>alert(r)&&(history==='历史'||(history==='当前'?active(r):r.recovered))),incident)}</section>`
  }
  function reports() {
    return `<p>选择一项异常复核摘要和证据范围。仅本地只读模拟，不创建普通会话。</p><section>${list(rows.filter(alert),r=>`<div class="line"><div class="fill">${code(r)} · ${name(r)}</div>${button('报告范围','preview:'+key(r))}</div>`)}</section>`
  }
  function draw() {
    $('#scenario').value=scene; $('#mobile').value=pages[page]
    $('nav').innerHTML=pages.map((p,i)=>`<button aria-current="${page===i?'page':'false'}" data-act="page:${i}"><small>0${i+1}</small>${p}</button>`).join('')
    scope()
    $('#content').innerHTML=`<h1>${pages[page]}</h1>`+(rows.length?[overview,services,resources,experience,trends,traces,alerts,reports][page]():`<section role="status"><h2>${missing[scene]||missing.空}</h2><p>缺失数据不计为正常或零值。</p>${button('重置到合成演示','demo')}</section>`)
    if($('#query')) $('#query').value=query
  }
  function summary(r) {
    return `<p>${code(r)} · ${status(r)} · ${r.recovered?'已恢复':active(r)?'未恢复':'未报告异常'}</p><h2>${name(r)} · ${value(r.affected)} 个会话受影响</h2><p>${fmt(r.at)} UTC · ${demo()?`持续 15 分钟 · ${r.client} 沙箱`:'持续与环境未知'} · v${value(r.version)}</p><div class="line"><b>当前 ${ms(r.p95)}</b>基线 ${ms(r.baseline)} · n=${value(r.n)}</div><p>节点 ${value(r.node)} / 会话 ${value(r.session)} / 任务 ${value(r.task)} / 操作 ${value(r.operation)}</p>`
  }
  function evidence(r) {
    if(!demo()) return []
    return [`E1 · ${r.service} 前 3 分钟 CPU ${r.cpu-6}% → 后 2 分钟 ${r.cpu}%`, `E2 · Host → ${r.service} → Web · 后台索引维护（同期关联）`, `E3 · 操作 ${r.operation} · ${r.status} · p99 ${ms(r.p99)}`]
  }
  function detail(r) {
    return summary(r)+`<h2>证据索引</h2>${evidence(r).map(v=>`<p>${v}</p>`).join('')||'<p>缺少现场引用</p>'}<p>CLI 源时间缺失，不能归因于模型。</p><div class="row">${button('AI 分析与优化','ai:'+key(r),true)}${button('调用链','trace:'+key(r))}</div><hr><div class="row">${['确认','静默 1 小时','静默至今日结束'].map(a=>button(a,'mark:'+a)).join('')}</div><p role="status">${flag(r)} · 仅模拟标记，不隐藏紧急状态</p>`
  }
  function trace(r) {
    if(!demo()||r.operation!==104||scene==='正常') return summary(r)+'<p>此操作未提供阶段记录，不能用分位数替代单次耗时。</p>'
    return `<p>操作 104 · 客户端时钟 · 实色执行 / 斜纹等待 / 虚线缺段</p>${spans.map(([label,start,duration],i)=>`<div class="line"><button data-act="stage:${i}" aria-pressed="${stage===i}" style="margin-left:${i===3?24:i?12:0}px">${label}</button><div class="track"><i class="${i===3?'wait':duration==null?'missing':''}" style="margin-left:${start/6.2}%;width:${(duration??40)/6.2}%"></i></div>${ms(duration)}</div>`).join('')}<p>${spans[stage][0]} · CPU % · 现场采样</p>${plot([12,32,42+stage*4,34,29,18])}<p>脱敏日志索引 · op=104 · phase=${stage} · offset=${spans[stage][1]} ms</p>`
  }
  function preview(r) {
    const refs=evidence(r)
    return summary(r)+`<h2>仅带入摘要 · 可选证据</h2>${refs.map((v,i)=>`<label><input type="checkbox" data-ref="${i}" ${picked.has(i)?'checked':''}>${v}</label>`).join('')||'<p>没有可用引用</p>'}<p>${demo()?'E4 · 日志引用已过期，不能选择。':''}排除对话、提示词、思考、凭据、密钥、文件正文、命令参数和工具载荷。</p><p>本地模拟，只读，不调用模型、不发送数据、不执行修复。</p>${button(report?'生成本地报告':'开始模拟诊断','start',true)}`
  }
  function result(r) {
    const refs=evidence(r)
    const parts=[['发生事实',`${name(r)} · p95 ${ms(r.p95)} / 基线 ${ms(r.baseline)}`],['影响',`节点 ${value(r.node)} · ${value(r.affected)} 个会话`],['可能原因',picked.has(1)?'索引维护与异常同期，因果待验证':'仅凭摘要无法归因'],['直接证据',[...picked].map(i=>refs[i]).join('；')||'仅摘要，未选现场证据'],['缺口','缺 CLI 源时间，未验证跨域时序'],['建议','先隔离后台负载，再复测同一批操作'],['验证',`任务 ${value(r.task)} · 同组双窗：${compare(r)}`]]
    return `<p>模拟只读诊断 · ${code(r)}</p>${parts.map(([k,v])=>`<div class="line"><b>${k}</b><div class="fill">${v}</div></div>`).join('')}${comparison(r)}<div class="row">${button('复核导出授权','review')}${button('查看优化对比','compare')}</div>`
  }
  function open(type,r) {
    if(!dialog.open){ returnTo=document.activeElement; returnY=scrollY; stage=0 }
    if(selected!==r || type==='ai'||type==='preview') picked.clear()
    selected=r; view=type
    if(type==='ai'||type==='preview') report=type==='preview'
    paint(); if(!dialog.open) dialog.showModal()
    dialog.scrollTop=0; $('#back').focus({preventScroll:true})
  }
  function paint() {
    $('#title').textContent=({detail:'异常详情',trace:'调用链',ai:'AI 分析与优化 · 预览',preview:'报告范围',result:'诊断报告',review:'授权复核'})[view]
    $('#body').innerHTML=({detail,trace,ai:preview,preview,result,review:()=>'<p>未接入授权服务，拒绝导出。没有生成文件或外发数据。</p>'+button('回到报告','start')})[view](selected)
  }
  $('#back').onclick=()=>dialog.close()
  dialog.onclose=()=>{ if(returnTo?.isConnected){returnTo.focus({preventScroll:true});window.scrollTo(0,returnY)} }
  document.addEventListener('change',e=>{
    const {dataset:d,value:v,checked}=e.target
    if(d.filter){ filter[d.filter]=v; offset=0; draw(); $(`[data-filter=${d.filter}]`).focus() }
    if(d.ref!=null){ if(checked) picked.add(+d.ref); else picked.delete(+d.ref) }
    if(e.target.id==='client'){client=v;offset=0;draw();$('#client').focus()}
  })
  document.addEventListener('click',e=>{
    const target=e.target.closest('[data-act]'); if(!target) return
    const [a,v]=target.dataset.act.split(':')
    if(['detail','trace','ai','preview'].includes(a)) return open(a,data[+v])
    if(a==='start'||a==='review') return open(a==='start'?'result':'review',selected)
    if(a==='mark'||a==='stage'){
      if(a==='mark') {
        actions.set(selected,'已'+v)
        const trigger=returnTo?.dataset.act
        draw()
        returnTo=trigger ? $(`[data-act="${trigger}"]`) : null
      } else stage=+v
      paint(); $(`[data-act="${target.dataset.act}"]`).focus({preventScroll:true}); return
    }
    if(a==='page') return go(+v)
    if(a==='compare'){dialog.close();return go(4)}
    if(a==='demo') return load('异常')
    if(a==='reset') reset()
    if(a==='lock'){paused=true;filter.minutes='近 5 分钟'}
    if(a==='history'){history=v;offset=0}
    if(a==='mode') mode=v
    if(a==='search'){query=$('#query').value.trim();offset=0}
    if(a==='prev'||a==='next'){offset+=a==='prev'?-50:50;window.scrollTo(0,0)}
    draw(); $(`[data-act="${target.dataset.act}"]`)?.focus({preventScroll:true})
  })
  load('异常')
})()
