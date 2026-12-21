(() => {
  'use strict'
  const metrics = { ack: '发送受理', text: '首个正文', switch: '会话切换', gap: '流停顿', queue: '排队等待', cancel: '取消反馈' }
  const services = ['Runtime', 'Driver', 'Storage', 'Mailbox', 'Delegate', 'Host', 'Usage', 'Web', 'CLI', 'Tool']
  const levels = ['正常', '关注', '警告', '严重', '紧急']
  const states = ['实测', '估算', '推导', '未知', '不支持', '未授权', '失败', '离线', '过期']
  const num = n => Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? n : undefined
  const id = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined
  function project(rows) {
    if (!Array.isArray(rows) || rows.length > 512) throw new RangeError('需要至多 512 项的数组')
    const result = []
    for (const r of rows) {
      if (!r || typeof r.metric !== 'string' || !Object.hasOwn(metrics, r.metric) || !services.includes(r.service) || id(r.at) == null || r.at > 8640000000000000) continue
      const status = r.status === undefined ? '实测' : states.includes(r.status) ? r.status : '未知'
      const item = { metric: r.metric, service: r.service, at: r.at, status, node: id(r.node), session: id(r.session), task: id(r.task), operation: id(r.operation) }
      if (states.indexOf(status) < 3) {
        for (const key of ['p50','p95','p99','baseline','after','error','cpu','rss']) item[key] = num(r[key])
        for (const key of ['n','afterN','affected','backlog','version','nextVersion']) item[key] = id(r[key])
        item.matched = r.matched === true
        item.level = levels.includes(r.level) ? r.level : '未知'
        item.recovered = r.recovered === true
        item.client = ['Web','桌面','移动'].includes(r.client) ? r.client : '未知'
      }
      result.push(item)
    }
    return result.sort((a,b) => levels.indexOf(b.level) - levels.indexOf(a.level) || b.at - a.at)
  }
  function compare(r) {
    if (!r.matched || !(r.n >= 100 && r.afterN >= 100) || num(r.p95) == null || num(r.after) == null) return '证据不足'
    return r.after < r.p95 ? '改善' : r.after === r.p95 ? '无改善' : '退化'
  }
  globalThis.HealthData = Object.freeze({ metrics: Object.freeze(metrics), project, compare })
})()
