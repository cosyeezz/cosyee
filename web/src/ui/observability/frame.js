(() => {
  'use strict'
  const run = document.querySelector('#run')
  const send = document.querySelector('#send')
  const text = document.querySelector('#text')
  const state = document.querySelector('#state')
  const results = document.querySelector('#results')
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const stream = [
    { kind:'thinking', text:'跳过思考' },
    { kind:'tool', child:{ kind:'text_delta', text:'跳过工具内容' } },
    { kind:'text_delta', text:'  ' },
    { kind:'text_delta', text:'首个非空正文' },
    { kind:'text_delta', text:'后续正文' }
  ]
  let running=false, interrupted=false, sample, delayed=false
  document.addEventListener('visibilitychange',()=>{ if (running && document.hidden) interrupted=true })
  function visible() {
    const rect=text.getBoundingClientRect()
    return !document.hidden && rect.top>=0 && rect.bottom<=innerHeight && rect.width>0 && rect.height>0 && text.checkVisibility()
  }
  async function measure(start, extraFrame) {
    const first=stream.findIndex(chunk=>chunk.kind==='text_delta' && chunk.text.trim())
    const event=performance.now()-start
    if (extraFrame) await frame()
    text.textContent=stream[first].text
    const commit=performance.now()-start
    // In both arms this runs inside an animation frame. The next callback is a paint proxy only.
    await frame()
    const estimate=performance.now()-start
    if (interrupted || !visible() || first!==3 || text.textContent!==stream[3].text) throw new Error('样本不可用')
    return {event,commit,estimate}
  }
  send.onclick=e=>{
    if (running && !e.isTrusted) sample=measure(performance.now(),delayed)
    else if (!running) run.click()
  }
  const percentile=(values,p)=>values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*p)-1]
  const distribution=values=>[.5,.95,.99,1].map(p=>percentile(values,p).toFixed(2)).join(' / ')
  run.onclick=async()=>{
    if (running) return
    if (document.hidden) { state.textContent='当前页面在后台，请在可见时重试'; return }
    running=true; interrupted=false; run.disabled=true; results.replaceChildren()
    const pairs=[]
    try {
      for (let round=0;round<=5;round++) {
        state.textContent=round?`第 ${round} / 5 轮`:'预热中'
        for (let i=0;i<(round?20:5);i++) {
          const pair=[]
          const order=Math.random()<.5?[0,1]:[1,0]
          for (const arm of order) {
            delayed=arm===1
            text.textContent='等待首个非空正文'
            await frame()
            if (interrupted || !visible()) throw new Error('不可见')
            send.click()
            pair[arm]=await sample
          }
          if (round) pairs.push(pair)
        }
      }
      const rows=['即时提交','人为延迟一帧'].map((label,arm)=>{
        const times=pairs.map(pair=>pair[arm])
        return `<h2>${label} · n=${times.length}</h2>`+['首正文事件','DOM 提交','可见帧估算'].map((title,i)=>`<p>${title}：${distribution(times.map(t=>t[['event','commit','estimate'][i]]))}</p>`).join('')
      })
      results.innerHTML='<p>单位 ms · p50 / p95 / p99 / 最大值 · 预热 5 对不计入</p>'+rows.join('')+`<p>配对差（延迟 − 即时）估算：${distribution(pairs.map(([a,b])=>b.estimate-a.estimate))}</p>`
      state.textContent='完成 · 合成估算'
    } catch {
      state.textContent='正文不可见或切到后台，已丢弃本轮，请回到页首重试'
    } finally { running=false; run.disabled=false }
  }
})()
