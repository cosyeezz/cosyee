// node web/scripts/manage-browser.cjs <playwright-core 路径> <预览 URL> <输出目录> [smoke]
const { chromium } = require(process.argv[2]);
const fs = require('node:fs');
const root = process.argv[3], dir = process.argv[4], smoke = process.argv[5] === 'smoke';
fs.mkdirSync(dir, { recursive: true });
const matrix = [], errors = [];
const cases = [
  // 页签、入口、路径、退出后保留的层、应恢复的焦点
  ['accounts','别名',['.cz-am-more','模型与别名','刷新模型','编辑别名'],'#cz-mg-accounts','.cz-am-more'],
  ['vm','虚拟机',['.cz-mc-split__list .cz-mc-item'],'list','.cz-mc-item[aria-current]'],
  ['models','提供方',['.cz-mc-split__list .cz-mc-item'],'list','.cz-mc-item[aria-current]'],
  ['accounts','账号类型',[],'list','.cz-mc-item[aria-current]'],
  ['accounts','备注',['.cz-am-more','备注'],'[role=menu]','[aria-haspopup=menu]'],
  ['accounts','并发',['.cz-am-more','并发上限'],'[role=menu]','[aria-haspopup=menu]'],
  ['vm','停止',['[aria-label=更多操作]','停止'],'.vm-detail','[aria-label=更多操作]'],
  ['vm','删除',['[aria-label=更多操作]','删除'],'.vm-detail','[aria-label=更多操作]'],
  ['accounts','重复',['[aria-label=账号维护]','清理账号','清理重复账号'],'.ui-dialog','清理重复账号'],
  ['accounts','清理',['[aria-label=账号维护]','清理账号'],'#cz-mg-accounts','[aria-label=账号维护]'],
  ['accounts','新增',['新增账号'],'#cz-mg-accounts','新增账号'],
  ['accounts','重新登录',['重新登录'],'form','重新登录'],
  ['nodes','添加节点',['添加节点'],'form','添加节点'],
  ['nodes','改名',['[aria-label*=法兰克福]','改名'],'form','[aria-label*=法兰克福]'],
  ['nodes','删除节点',['[aria-label*=法兰克福]','删除'],'.cz-lines','[aria-label*=法兰克福]'],
  ['nodes','删除订阅',['[aria-label=删除订阅]'],'.cz-lines','[aria-label=删除订阅]'],
  ['accounts','强制删除',['.cz-am-more','强制删除'],'#cz-mg-accounts','.cz-am-more'],
  ['vm','新建',['新建虚拟机'],'form','新建虚拟机'],
  ['models','修改地址',['[aria-label=修改地址和密钥]'],'form','[aria-label=修改地址和密钥]'],
  ['models','映射',['修改映射'],'form','修改映射'],
  ['models','目录',['模型与别名'],'.models-page','模型与别名'],
  ['models','添加提供方',['添加提供方'],'menu','添加提供方'],
  ['accounts','账号菜单',['.cz-am-more'],'menu','.cz-am-more'],
  ['accounts','维护菜单',['[aria-label=账号维护]'],'menu','[aria-label=账号维护]'],
  ['vm','虚拟机菜单',['[aria-label=更多操作]'],'menu','[aria-label=更多操作]'],
  ['nodes','节点菜单',['[aria-label*=法兰克福]'],'menu','[aria-label*=法兰克福]'],
  ...['引擎','位置','线路'].map(x=>['accounts',x,['新增账号',...(x==='线路'?['[aria-label=位置]','开发环境']:[]),`.ui-dialog [aria-label=${x==='引擎'?'账号类型':x}]`],'.ui-dialog',`.ui-dialog [aria-label=${x==='引擎'?'账号类型':x}]`]),
];
(async()=>{
 const browser=await chromium.launch({channel:'chrome'});
 try {
 const p=await browser.newPage(); p.setDefaultTimeout(1400);
 p.on('pageerror',e=>errors.push(e.message));p.on('console',m=>{if(m.type()==='error')errors.push(m.text())});
 await p.route('**/*',r=>r.request().url().startsWith(new URL(root).origin+'/')&&!r.request().url().includes('/api/')?r.continue():r.abort());
 const loc=s=>/^[.#[\]]/.test(s)?p.locator(s).first():p.getByText(s,{exact:true}).filter({visible:true}).first();
 const wait=ms=>p.waitForTimeout(ms), rect=()=>p.evaluate(()=>{const r=document.querySelector('[aria-label="管理"]')?.getBoundingClientRect();return r&&[r.x,r.y,r.width,r.height].join(',')});
 const check=(ok,msg)=>{if(!ok)throw Error(msg)};
 for(const width of smoke?[680]:[680,1280])for(const theme of smoke?['light']:['light','dark']){
 await p.setViewportSize({width,height:800});
 const go=async(tab,scene='default')=>{await p.goto(`${root}&closable=1&chrome=0&theme=${theme}&tab=${tab}&scene=${scene}`);await loc('.cz-mc').waitFor({timeout:6000});await wait(280)};
 for(const [tab,name,path,parent,focus] of cases)for(const mode of smoke?['outside']:['Escape','outside','X']){
 if(mode==='X'&&['menu','[role=menu]'].includes(parent)||mode==='X'&&['引擎','位置','线路'].includes(name))continue;
 const row={width,theme,name,mode};matrix.push(row);
 try{
 await go(tab);row.before=await rect();
 const click=async s=>{await loc(s).click();await wait(110);check(await rect()===row.before,'打开时外框变化')};
 if(width===680&&['vm','models'].includes(tab)&&parent!=='list'&&!['新建','添加提供方'].includes(name))await click('.cz-mc-split__list .cz-mc-item');
 for(const s of path)await click(s);
 await wait(170);
 if(name==='别名')check(await loc('[aria-label=模型别名]').isVisible(),'别名未打开');
 const layers=()=>p.locator('.ui-dialog,[role=menu],[role=listbox]').evaluateAll(es=>es.map(e=>e.ariaLabel||e.innerText.split('\n')[0]));
 row.open=await layers();if(parent!=='list'&&name!=='别名')check(row.open.length>0,'未打开');
 if(mode==='Escape')await p.keyboard.press('Escape');else if(mode==='outside')await p.mouse.click(4,4);else await p.locator('[aria-label=关闭]').last().click();
 await wait(490);row.after=await rect()||'closed';row.left=await layers();
 row.focus=await p.evaluate(()=>{const e=document.activeElement;return [e.tagName,e.ariaLabel||e.innerText?.slice(0,25),e.className].join(':')});
 if(parent==='list'&&width===1280){check(row.after==='closed','顶层未关闭');continue}
 check(row.after===row.before,'外框变化');
 const kept=parent==='form'&&mode==='outside';
 check(row.left.length===Math.max(0,row.open.length-(kept?0:1)),'层数不符');
 if(kept)check(await p.evaluate(()=>document.querySelector('.ui-dialog')?.contains(document.activeElement)),'表单失焦');
 else {if(!['form','menu'].includes(parent))check(await loc(parent==='list'?'.cz-mc-split__list':parent).isVisible(),'未回上层');
 check(await loc(focus).evaluate(e=>e===document.activeElement||e.closest('button')===document.activeElement||e.matches('[aria-haspopup=menu]')&&document.activeElement.matches('[aria-haspopup=menu]')),'焦点不符')}
 }catch(e){row.error=e.message.split('\n')[0];console.log(name,mode,row.error,row.focus)}
 fs.writeFileSync(`${dir}/matrix.json`,JSON.stringify({matrix,errors},null,2));
 }
 for(const tab of ['accounts','usage','empty','lines']){
 const row={width,theme,name:tab};matrix.push(row);
 try{await go(tab==='lines'?'nodes':tab==='empty'?'accounts':tab,tab==='empty'?'empty':'default');
 if(tab==='accounts'){
 check(await loc('.cz-am-actions').locator('button').count()===2,'按钮数量');
 check(await p.locator('.cz-am-plan').evaluateAll(es=>es.length&&es.every(e=>getComputedStyle(e).whiteSpace==='nowrap'&&e.scrollWidth<=e.clientWidth)),'套餐换行');
 await loc('.cz-am-more').click();check(await loc('[role=menuitemcheckbox]').isVisible(),'未显示开关');}
 if(tab==='empty')check(await loc('还没有账号').isVisible(),'无空态');
 if(tab==='usage')check(await p.locator('.cz-uov__stat-v').evaluateAll(es=>es.some(e=>e.innerText.includes('$'))&&es.every(e=>e.scrollWidth<=e.clientWidth)),'金额截断');
 if(tab==='lines'){
 await loc('添加节点').click();await loc('.ui-dialog textarea').fill('trojan://demo@example.test:443#demo');await loc('添加').click();await loc('东京 · 新节点').waitFor();
 await loc('#cz-mc-tab-accounts').click();await loc('新增账号').click();await loc('[aria-label=位置]').click();await loc('开发环境').click();await loc('[aria-label=线路]').click();await loc('东京 · 新节点').waitFor();}
 }catch(e){row.error=e.message.split('\n')[0];console.log(tab,row.error)}
 await p.screenshot({path:`${dir}/${tab}-${theme}-${width}.png`});}
 }
 }finally{await browser.close();fs.writeFileSync(`${dir}/matrix.json`,JSON.stringify({matrix,errors},null,2))}
 console.log(matrix.length,'cases',matrix.filter(r=>r.error).length,'failed',errors.length,'errors');if(errors.length||matrix.some(r=>r.error))process.exitCode=1;
})();
