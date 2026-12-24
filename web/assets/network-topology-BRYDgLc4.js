const n=`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>网络拓扑 · Cosyee</title>
<link rel="icon" href="data:,">
<style>
*{box-sizing:border-box}
:root{
 color-scheme:light;--bg:#f7f9fd;--dot:#d8dfeb;--surface:#fff;--ink:#19253c;--muted:#5e6c83;
 --edge:#dce3ef;--hover:#f1f5fb;--blue:#326bfa;--violet:#8052ec;--green:#0aab79;--good:#087c59;
 --gray:#a2adbe;--off:#b8c3d5;--primary:#315fea;--fine:#e9edf5;--wire:#4b6ff9;
 --sky:rgba(240,246,255,.90);--cloud:rgba(248,246,255,.9);--dash:#beb3f1;--skyEdge:#bbd2ff;--cloudEdge:#d6cafa;
 --sheet:#ffffff92;--nsText:#6242c7;--natText:#235adb;--shadow:0 3px 7px #2334500a,0 8px 24px #3c467908;
 --float:0 2px 3px #1b2c5208,0 4px 12px #1b2c5209;--glint:#fff;--halo:#dce6ff;
 --ring:#7f9ff7;--menu-shadow:0 4px 20px #15265213,0 17px 60px #15265218;--glass:rgba(255,255,255,.94)
}
@media(prefers-color-scheme:dark){:root{
 color-scheme:dark;--bg:#101420;--dot:#252d43;--surface:#232c40;--ink:#f3f6ff;--muted:#b0bdd3;
 --edge:#394661;--hover:#2c3853;--blue:#69abff;--violet:#b197ff;--green:#3fd6ac;--good:#58e3b1;
 --gray:#8b9ab6;--off:#64718d;--primary:#4269ef;--fine:#39445b;--wire:#92b5ff;
 --sky:#17243bed;--cloud:#1e1d34f2;--dash:#645598;--skyEdge:#334d7c;--cloudEdge:#504479;
 --sheet:#171a2e88;--nsText:#c4b3ff;--natText:#90b9ff;--shadow:0 6px 16px #0002;
 --float:0 3px 10px #06081538;--glint:#ffffff0c;--halo:#38487a;--ring:#7287dc;--glass:#1b2335f8
}
}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
h1,h2,h3,p{margin:0}
button{border:0;appearance:none;background:none;font:inherit;color:inherit;padding:0;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:8px;white-space:nowrap;line-height:1.3;border-radius:9px;transition:transform .18s,box-shadow .18s,color .18s}
button:focus-visible{outline:3px solid #628bfc;outline-offset:3px;position:relative;z-index:6}
button:active:not(:disabled){transform:scale(.97)}
button:disabled{cursor:default;opacity:.46}
svg{display:block;flex:none;overflow:visible}
.ic{height:18px;width:18px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.ic.down{width:15px;height:15px;color:var(--muted)}
main{--bar:72px;min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;background:radial-gradient(circle,var(--dot) .82px,transparent 1px) center/20px 20px;overflow:hidden}
.topbar{background:var(--glass);height:var(--bar);border-bottom:1px solid var(--edge);display:flex;align-items:center}
.inset{margin:auto;width:min(100% - clamp(64px,8vw,160px),1450px)}
.nav,.tools,.row,.legends,.foot,.heading,.target,.stats,.ns-title,.title-row,.subline{display:flex;align-items:center}
.nav,.foot,.title-row{justify-content:space-between}
.nav{gap:14px}
.logotype{gap:9px;font-size:21px;font-weight:690;letter-spacing:-.9px}
.mark{height:34px;width:34px}
.slash{margin:0 20px;width:1px;height:19px;background:var(--edge);transform:rotate(19deg)}
h1{font-size:18px;letter-spacing:.01em;font-weight:640;white-space:nowrap}
.demo{font-size:12px;font-weight:500;padding:4px 9px;gap:5px;background:var(--hover);color:var(--muted);border-radius:7px;margin-left:13px;white-space:nowrap}
.demo .ic{width:14px;height:14px}
.tools{gap:12px}
.quiet,.action{min-height:38px;font-size:14px;font-weight:530}
.quiet{padding:0 12px;color:var(--muted)}
.action{padding:0 17px;color:white;background-color:#305fea;background-image:linear-gradient(#3968f8,#2958dd);border:1px solid #3563ef;box-shadow:0 2px 5px #315dee26,inset 0 1px #ffffff35}
.tools .ic{width:17px}
.square{height:36px;width:36px;color:var(--muted)}
.divider{height:18px;width:1px;background:var(--edge)}
.workspace{margin:auto;display:grid;gap:clamp(18px,3vh,38px);padding:clamp(20px,4vh,54px) 0 clamp(15px,3vh,44px)}
#graph{position:relative;height:clamp(602px,calc(90dvh - 130px),838px);isolation:isolate;--rowH:72px;--avatar:40px;--inner:16px;--gap:12px}
.frame,.account,.group,.node,.host,.label,.lineboard,.junction,.eyebrow{position:absolute}
.frame{border:1px solid;border-radius:22px;box-shadow:inset 0 1px var(--glint),var(--shadow)}
.native{color:var(--natText);border-color:var(--skyEdge);background:linear-gradient(110deg,var(--sky),color-mix(in srgb,var(--sky) 82%,var(--surface)))}
.proxy{color:var(--nsText);border-color:var(--cloudEdge);background:linear-gradient(110deg,var(--cloud),color-mix(in srgb,var(--cloud) 75%,var(--surface)))}
.heading{position:absolute;inset:0 0 auto;padding:0 var(--pad);height:var(--headH);gap:10px}
.heading h2{font-size:17px;color:var(--ink);font-weight:655;letter-spacing:.02em}
.heading>.ic{width:22px;height:22px;stroke-width:1.85}
.system{margin-left:3px;gap:6px;font-weight:550;color:var(--muted);font-size:12px;border-radius:7px;background:var(--sheet);box-shadow:0 0 0 1px var(--edge);padding:3px 8px}
.system svg{height:16px;width:15px}
.stats{gap:7px;font-size:13px;color:var(--muted);margin-left:auto;font-weight:480}
.stats strong{color:var(--ink);font-weight:620}
.stats .ic{height:16px;width:16px}
.group{background:var(--sheet);border-radius:16px;color:var(--nsText);border:1.5px dashed var(--dash)}
.ns-title{position:absolute;inset:0 1px auto 0;height:var(--titleH);padding:0 9px 0 var(--inner);gap:7px;font-weight:595}
.ns-title>span{font-size:14px;letter-spacing:-.1px}
.ns-title>.ic{width:17px;height:17px;stroke-width:1.9}
.assign{margin-left:auto;color:var(--muted);font-size:12px;min-height:30px;padding:0 8px;gap:5px}
.assign .ic{width:15px;height:15px}
.account,.node,.empty{background:var(--surface);border:1px solid var(--edge);border-radius:14px;box-shadow:var(--float),inset 0 1px 0 var(--glint);transition:box-shadow .18s,border-color .18s,transform .18s}
.account{display:flex;align-items:center;gap:6px;height:var(--rowH);padding-right:var(--inner);user-select:none}
.identity{flex:1;display:flex;align-items:center;justify-content:flex-start;gap:var(--gap);height:100%;min-width:0;padding-left:var(--inner);text-align:left;border-radius:13px}
.app{width:var(--avatar);height:var(--avatar);flex:none;position:relative}
.app svg{width:100%;height:100%}
.name{font-size:16px;display:flex;align-items:center;gap:6px;font-weight:625;letter-spacing:-.25px}
.address{display:block;color:var(--muted);font-size:13px;letter-spacing:.03px;margin-top:3px;font-weight:420;white-space:nowrap}
.status{display:flex;gap:6px;align-items:center;font-size:12px;white-space:nowrap;color:var(--muted);margin-right:7px;font-weight:500}
.lit .status{color:var(--good)}
.led{display:block;width:7px;height:7px;border-radius:50%;background:var(--gray);flex:none}
.lit .led{background:var(--green);box-shadow:0 0 0 3px color-mix(in srgb,var(--green) 11%,transparent)}
.control{height:32px;width:32px;border:1px solid var(--edge);color:var(--natText);border-radius:9px;background:var(--surface);box-shadow:0 1px 2px #3c46790c;position:relative}
.control .ic{width:16px;height:16px;stroke-width:1.65}
.control::before{content:"";position:absolute;inset:-6px}
.lit .control{color:var(--muted)}
.empty{position:absolute;display:flex;gap:6px;color:var(--muted);border-style:dashed;box-shadow:none}
.node{display:flex;flex-direction:column;justify-content:center;align-items:flex-start;gap:9px;text-align:left;overflow:hidden;padding:0 0 0 18px;line-height:1.2}
.place{display:flex;align-items:center;gap:8px;font-weight:620;font-size:16px;position:relative;letter-spacing:.01em}
.flag{width:25px;height:17px;overflow:hidden;border-radius:4px;box-shadow:0 0 0 1px #53618724}
.city{position:absolute;bottom:0;right:0;width:47%;height:auto;pointer-events:none;overflow:hidden}
.subline{gap:6px;color:var(--muted);font:12px/16px "SFMono-Regular",Consolas,monospace;position:relative;font-weight:500}
@media(prefers-color-scheme:dark){.city{opacity:.74}}
.lineboard{inset:0;width:100%;height:100%;z-index:2;pointer-events:none}
.lineboard .track{fill:none;stroke:var(--color);stroke-width:2.3;stroke-linecap:round}
.lineboard .inactive{--color:var(--off)!important}
.inactive .track{stroke-width:1.8}
.label,.eyebrow{color:var(--muted);font-size:12px;display:flex;align-items:center;gap:5px;transform:translate(-50%,-100%);white-space:nowrap;line-height:1.2;font-weight:500}
.eyebrow .ic{width:15px;height:15px}
.label{color:var(--natText);font-size:13px}
.label.idle{color:var(--muted)}
.host{text-align:center;display:flex;flex-direction:column;align-items:center;z-index:1;pointer-events:none}
.laptop{width:100%;height:auto;display:block;overflow:visible}
.host h2{margin:5px 0 8px;font-size:19px;font-weight:650;letter-spacing:.02em}
.host p{display:flex;align-items:center;justify-content:center;gap:6px;font-size:13px;font-weight:500;color:var(--muted)}
.host p .ic{height:16px;width:16px}
.foot{gap:16px;color:var(--muted);font-size:13px;min-height:42px}
.legends{gap:22px}
.legends>span,.foot .row{display:flex;align-items:center;gap:8px;white-space:nowrap}
.line{width:30px;display:flex;align-items:center;justify-content:center;background:currentColor;height:2px;border-radius:4px}
.line::after{content:'';width:6px;height:6px;border-radius:50%;box-shadow:0 0 0 2px var(--bg);background:currentColor}
.hint{font-size:12px}
.foot .ic{width:16px;height:16px}
.motion{height:36px;padding:0 12px;background:var(--surface);border:1px solid var(--edge);box-shadow:var(--float);font-size:13px}
.switch{width:28px;height:16px;display:flex;align-items:center;padding:2px;background:var(--gray);border-radius:14px}
.switch::before{display:block;content:"";width:12px;height:12px;background:white;border-radius:50%;box-shadow:0 1px 2px #09234f31;transition:transform .18s}
[aria-checked=true] .switch{background:var(--primary)}
[aria-checked=true] .switch::before{transform:translateX(12px)}
.jack{position:absolute;z-index:4;transform:translate(-50%,-50%);height:32px;width:32px;border-radius:50%;touch-action:none;cursor:crosshair}
.jack:active:not(:disabled){transform:translate(-50%,-50%)}
.jack:is(:hover,:focus-visible){box-shadow:inset 0 0 0 6px #8752ff13;background:#8052ec10}
@media(max-width:719px){.jack{display:none}}
.dragging{user-select:none;cursor:grabbing}
.dragging .node,.dragging .group{transition:border-color .16s,box-shadow .16s}
.dragging .targeted{border-color:var(--violet);box-shadow:0 0 0 4px #8953ed23;background:var(--surface)}
.dragging .available{border-color:var(--violet)}
.ghost{position:fixed;z-index:15;pointer-events:none;display:flex;align-items:center;gap:8px;font-size:13px;padding:9px 13px;border:1px solid var(--dash);color:var(--nsText);border-radius:10px;background:var(--surface);box-shadow:var(--menu-shadow)}
.ghost>.ic{width:15px;height:15px}
.dialog{position:fixed;inset:0;margin:auto;padding:0;max-width:calc(100% - 24px);max-height:calc(100dvh - 28px);color:var(--ink);background:var(--surface);border:1px solid var(--edge);border-radius:20px;box-shadow:var(--menu-shadow);width:488px;overflow:auto}
.dialog::backdrop{background:rgba(14,24,48,.25);backdrop-filter:blur(3px)}
.dialog.pop{margin:0;inset:auto;border-radius:15px;width:304px}
.dialog.pop::backdrop{background:#12172a05;backdrop-filter:none}
.dialog[open]{animation:appear .18s ease-out}
@keyframes appear{from{opacity:0;transform:translateY(4px)}}
.title-row{padding:18px 18px 10px 22px;gap:12px}
.title-row h2{font-size:18px;line-height:1.4}
.title-row .square{width:32px;height:32px;flex:none}
.pop .title-row{padding:9px 9px 2px 16px}
.pop h2{font-size:14px}
.choices{padding:5px 7px 8px}
.choice{display:flex;width:100%;text-align:left;padding:10px 12px;gap:12px;justify-content:flex-start;min-height:50px}
.choice[aria-pressed=true],.seg button[aria-pressed=true]{background:color-mix(in srgb,var(--blue) 9%,var(--surface));color:var(--natText)}
.choice b,.settings b{display:block;font-size:14px;font-weight:590}
.choice .ic:last-child{margin-left:auto}
.details{display:block;font-size:12px;color:var(--muted);margin-top:4px}
.settings{padding:2px 22px 18px}
.settings h3{font-size:13px;font-weight:530;margin:10px 0 5px;color:var(--muted)}
.settings hr{border:0;border-top:1px solid var(--fine);margin:14px 0 18px}
.setting{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0}
.setting .row{gap:10px}
.setting .app,.choice .app{width:33px;height:33px}
.setting .details{margin-top:1px}
.seg{display:flex;gap:2px;background:var(--hover);padding:3px;border-radius:10px}
.seg button{padding:8px 12px;min-width:55px;color:var(--muted);font-size:13px;font-weight:550}
.seg button[aria-pressed=true]{box-shadow:var(--float);background:var(--surface)}
.settings-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:14px 22px;border-top:1px solid var(--fine);font-size:12px;color:var(--muted)}
.settings-foot .action{min-height:34px}
#toast{position:fixed;bottom:22px;left:50%;transform:translateX(-50%);z-index:12;color:white;background:#1c2943;box-shadow:var(--menu-shadow);white-space:nowrap;max-width:96vw;border-radius:12px;font-size:13px}
#toast:not(:empty){padding:9px 10px 9px 16px;display:flex;align-items:center;gap:8px;animation:reveal .2s ease-out}
#toast button{color:#b7d7ff;padding:7px 10px;font-weight:600}
@keyframes reveal{from{translate:0 5px;opacity:0}}
@media(hover:hover){
 .square:hover,.choice:hover,.quiet:hover,.assign:hover,.control:hover,.motion:hover,.seg button:hover{background:var(--hover);color:var(--natText)}
 .control:hover{border-color:var(--ring)}
 .lit .control:hover{color:#db475e;background:color-mix(in srgb,#ff6072 8%,var(--surface));border-color:#f498a5}
 .action:hover{box-shadow:0 3px 10px #315dee45;filter:brightness(1.055)}
 .node:hover,.account:has(button.identity:hover),.empty:hover{box-shadow:0 3px 16px #5b4ce514,0 0 0 2px #7c58ff16;border-color:var(--violet)}
 .identity:hover .down,.node:hover .down{color:var(--violet)}
}

</style>
<style>
@media(max-width:1130px){
 .inset{width:calc(100% - 56px)}
 #graph{--avatar:35px;--inner:12px;--gap:10px}
 .place{font-size:14px;gap:6px}
 .name{font-size:15px}
 .address{font-size:12px}
 .node{padding-left:13px}
 .host h2{font-size:17px}
 .status{margin-right:4px}
}
@media(max-width:1023px){
 .inset{width:calc(100% - 36px)}
 #graph{--inner:10px;--gap:8px;--avatar:33px}
 .account .status{display:none}
 .app>.led{position:absolute;bottom:0;right:0;width:10px;height:10px;border:2px solid var(--surface);box-shadow:0 0 0 1px var(--surface)}
 .foot .hint.row{display:none}
 .heading{gap:7px}
 .heading h2{font-size:16px}
 .place{gap:5px}
 .city{width:42%}
 .legends{gap:16px}
 .ns-title{padding-right:3px;gap:6px}
 .ns-title>span{font-size:13px}
 .host p{font-size:12px}
 .control{width:30px;height:30px}
}
@media(min-width:1024px){.app>.led{display:none}}
@media(max-width:859px){
 .address{font-size:11px}
 .node .place{flex-wrap:wrap}
 .node{gap:7px;padding-left:10px}
 .node .flag{width:21px;height:14px}
 .subline{font-size:11px}
 .node .city{width:36%}
 .heading .stats{font-size:12px}
 .ns-title .assign span,.host p .ic{display:none}
 .tools{gap:6px}
 .host h2{font-size:15px}
 .account{gap:2px}
 .frame{border-radius:17px}
}
@media(max-width:719px){
 main{--bar:62px}
 .inset{width:calc(100% - 24px)}
 .workspace{padding:20px 0;gap:16px}
 .word,.slash,.tools .divider,.quiet span,.stats .ic,.hint,.stats span.extra,.ns-title .assign span{display:none}
 .action{padding:0 12px;min-height:36px;font-size:13px;gap:6px}
 .mark{width:27px;height:27px}
 .logotype{margin-right:9px}
 .nav{gap:4px}
 h1{font-size:16px}
 .demo{font-size:11px;padding:4px 6px;margin-left:7px}
 .demo svg,.system svg{display:none}
 .tools{gap:2px}
 .quiet,.square{width:34px;padding:0}
 #graph{--inner:9px;--gap:7px;--avatar:28px;height:clamp(594px,calc(100dvh - 166px),720px)}
 .control{border:0;box-shadow:none}
 .ns-title{gap:4px;padding-right:1px}
 .ns-title>span{font-size:12px}
 .ns-title>.ic{width:15px;height:15px}
 .assign{width:34px;min-height:34px;padding:0}
 .group{border-radius:13px;border-width:1px}
 .name,.place{font-size:13px;gap:3px}
 .address{font-size:11px}
 .node,.account{border-radius:10px}
 .node{gap:6px;padding:0 8px}
 .node .place{display:grid;grid-template-columns:auto 1fr;gap:6px}
 .place .flag{grid-column:1/-1}
 .node .city{width:60%}
 .subline{display:none}
 .heading h2{font-size:14px}
 .heading>.ic{height:17px;width:17px}
 .heading{gap:6px}
 .heading .stats,.system{font-size:11px}
 .system{padding:2px 5px}
 .host h2{font-size:13px;margin:3px auto}
 .host p{font-size:11px}
 .label,.eyebrow{font-size:11px}
 .legends{gap:12px}
 .legends>span{gap:5px;font-size:11px}
 .line{width:17px}
 .line::after{width:5px;height:5px}
 .motion{font-size:11px;gap:6px;padding:0 8px}
 .switch{width:24px;height:14px}
 .switch::before{height:10px;width:10px}
 [aria-checked=true] .switch::before{transform:translateX(10px)}
 .foot{gap:2px}
}
@media(max-width:540px){
 #graph{--inner:7px;--gap:5px;--avatar:26px}
 .nav{gap:2px}
 .eyebrow .ic,.wide,.place .cityName{display:none}
 .account{padding-right:3px}
 .identity{flex:1}
 .flag{border-radius:3px}
 .place{min-width:0;gap:2px}
 .node .place{display:flex;align-items:center;gap:4px}
 .node{padding:9px 6px;justify-content:flex-start}
 .node .city{width:94%}
 .node .place .flag{width:20px;height:13px;flex-basis:auto}
 .place .country{width:100%;order:3;margin-top:1px}
 .node .down{margin-left:auto}
 .ns-title{padding-left:6px}
 .host h2,.host p{width:100%;line-height:1.45}
 .eyebrow{letter-spacing:0}
 .stats{gap:3px}
 .settings{padding:0 15px 14px}
 .setting .app{height:28px;width:28px}
 .settings-foot{padding:12px 15px}
 .seg button{min-width:40px;padding:10px 8px}
 .setting .details{font-size:11px}
 .setting b{font-size:13px}
 .setting:last-child,.setting:nth-last-child(2){flex-wrap:wrap}
 .setting .row{gap:7px}
 .setting .seg.locations{margin-left:auto}
 .extra,.demo .long{display:none}
 .dialog.pop{max-height:calc(100dvh - 16px)}
 .foot .motion .wide{display:none}
}
@media(max-width:420px){
 #graph{--gap:4px;--avatar:23px}
 .assign{width:30px}
 .ns-title>.ic{display:none}
 .name .down{width:12px}
 .account .name{font-size:12px}
 .stats .ext{display:none}
 .app>.led{width:9px;height:9px}
 .host h2{font-size:12px}
 .control{width:28px}
 .node .place{font-size:12px}
 .ns-title>span{font-size:11.5px}
 .empty{font-size:11px}
 .empty .ic{width:14px}
 .tools .action{padding:0 9px}
}
@media(max-width:369px){
 .inset{width:calc(100% - 16px)}
 .tools .ic.cable,.heading .stats,.ns-title>.ic,.name .down{display:none}
 .place .down{width:12px}
 #graph{--inner:5px;--gap:3px;--avatar:21px}
 .ns-title{padding-left:4px}
 .ns-title>span{font-size:11px;letter-spacing:-.4px}
 .control{width:25px}
 .node{padding:9px 4px}
 .legends{gap:8px}
 .legends>span{font-size:10.5px}
 .line{width:13px}
 .motion{padding:0 6px}
 .setting .row{gap:5px}
 .setting .app{display:none}
 .title-row{padding-left:14px}
 .action{font-size:12px}
}
@media(min-width:720px) and (max-height:800px){
 main{--bar:64px}
 .workspace{gap:16px;padding:18px 0 16px}
 #graph{height:clamp(550px,calc(100dvh - 156px),644px)}
}
@media(min-width:541px) and (max-width:759px){
 .node .cityName{display:none}
 .node .place{display:flex;gap:5px}
 .node .flag{height:14px;width:20px}
 .node{gap:4px;padding:0 6px 16px}
 .node .city{width:62%}
 .node .subline{font-size:10.5px}
}
@media(min-width:720px) and (max-width:759px){
 .node .city{width:41%}
}
@media(max-width:540px){
 .account:not(.dense){
  display:grid;grid-template-columns:1fr auto;grid-template-rows:1fr 39px;
  padding:4px 7px 2px 8px;gap:0 3px;--avatar:26px;--gap:7px;
 }
 .account:not(.dense) .identity{grid-column:1/-1;padding-left:0;height:calc(100% - 3px);align-self:start}
 .account:not(.dense) .status{display:flex;gap:5px;margin:0;font-size:11px}
 .account:not(.dense) .app .led{display:none}
 .account:not(.dense) .control{width:27px;height:27px;background:var(--hover);border-radius:7px}
 .account:not(.dense) .control .ic{height:14px;width:14px}
 .account:not(.dense) .name .down{display:block;width:12px}
 .account .address{margin-top:1px}
 .node .place{width:100%}
 .node .city{width:min(100%,68px)}
 .host h2{margin-top:6px}
 .ns-title .assign{min-height:32px}
}
@media(max-width:359px){
 .account:not(.dense){--avatar:22px;--gap:4px;padding:3px 5px 1px 6px}
 .account:not(.dense) .status{gap:4px}
 .legends .line{width:12px}
}
@media(pointer:coarse),(max-width:719px){
 .jack{height:44px;width:44px}
 .seg button,.settings-foot .action,.choice{min-height:44px}
 .assign,.tools button,.motion,.dialog .square{position:relative}
 .assign:after,.tools button:after,.motion:after,.dialog .square:after{content:'';position:absolute;inset:50% auto auto 50%;width:max(100%,44px);height:44px;transform:translate(-50%,-50%)}
 .tools button.square,.tools button.quiet{width:44px}
 .control:before{inset:50% auto auto 50%;width:44px;height:44px;transform:translate(-50%,-50%)}
}
@media (prefers-reduced-motion:reduce){button,.dialog,#toast,.switch::before{transition:none!important;animation:none!important}}

.create,.add,.pick{font-size:12px;font-weight:580;color:var(--nsText);padding:0 9px;min-height:32px;border-radius:8px}
.create,.add:hover,.pick:hover{background:color-mix(in srgb,var(--violet) 10%,var(--surface))}
.create:hover{box-shadow:0 0 0 1px var(--violet)}
.ns-title>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.add{margin-left:auto}
.ns-title .assign{margin-left:0}
.typebox{position:absolute;z-index:1;border-radius:12px;background:var(--surface);box-shadow:0 0 0 1px var(--edge),var(--float)}
.typehead{display:flex;align-items:center;gap:7px;padding:0 5px 0 var(--inner);color:var(--ink);font-size:14px;font-weight:620;--avatar:23px}
.typehead .led{display:none}
.pick{margin-left:auto}
button.node:focus-visible,button.jack:focus-visible,button.blank:focus-visible{position:absolute}.account.member{z-index:1;border:0;border-radius:0;background:none;box-shadow:none;border-top:1px solid var(--fine);font-size:13px}
.member .identity:hover{color:var(--violet)}
.member .identity{gap:5px}
.member .control{flex:none}
.blank{display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:12px}
.dialog{overflow-wrap:anywhere}
.setting,.seg{flex-wrap:wrap;min-width:0}.seg button{white-space:normal;overflow-wrap:anywhere;max-width:100%}
.setting>span{min-width:0}
.editor label{display:flex;gap:10px;align-items:center;min-height:52px;font-size:14px;border-bottom:1px solid var(--fine)}
.editor input[type=checkbox]{accent-color:var(--violet);width:18px;height:18px;flex:none}
.editor select,.editor input[type=text]{width:100%;font:inherit;font-size:16px;background:var(--surface);color:var(--ink);border:1px solid var(--edge);border-radius:10px;padding:11px}
.editor p{font-size:14px;margin:10px 0}
#err{color:#d94660}
.choice{white-space:normal}
@media(max-width:1000px){
 .ns-title{gap:2px;padding-left:6px}
 .ns-title>.ic,.proxy .stats,.assign span{display:none}
 .add,.pick,.create{font-size:11px;padding:0 4px}
 .ns-title .assign{width:36px;padding:0}
}
@media(max-width:719px){
 .ns-title{display:grid;grid-template-columns:1fr 44px;grid-template-rows:24px 44px;align-content:center;gap:0;padding:0 2px}
 .ns-title>span{grid-column:1/-1;padding-left:4px;width:100%;line-height:24px}
 .ns-title .assign{grid-column:2;width:44px;height:44px;margin-left:auto}
 .add,.create,.pick{min-height:44px;margin:0}.add{padding:0;font-size:11px}.member .control{width:44px;height:44px}.member{padding-right:0}.member .down{display:none}.member .identity{gap:3px}.proxy .heading{gap:2px}.create{padding:0 2px}
 .proxy .system,.proxy .heading>.ic{display:none}
 .create{margin-left:auto}
 .typehead{gap:3px;--avatar:17px;padding:0 3px;font-size:11px;justify-content:space-between}
 .pick{padding:0 2px}
 .member .identity{font-size:12px}
}
@media(max-width:419px){.typehead{flex-wrap:wrap;justify-content:center;padding-top:6px;align-content:center}.pick{width:100%}}
/* Embedded in the network panel, which supplies the title and theme. */
main{--bar:52px}
.demo{margin-left:0}
.workspace{padding:14px 0;gap:12px}
.inset{width:min(100% - 32px,1450px)}
@media(max-width:540px){.inset{width:calc(100% - 16px)}}
</style>
</head>
<body>
<main>
 <header class="topbar"><div class="inset nav">
   <div class="row"><span class="demo row"><span data-icon="flask"></span><span>演示<span class="long">数据</span></span></span></div>
   <div class="tools">
    <button id="reset" class="quiet" aria-label="重置演示" title="恢复初始演示"><i data-icon="reset"></i><span>重置演示</span></button>
    <button id="manage" class="action"><i data-icon="cable"></i>接线管理</button>
   </div>
 </div></header>
 <div class="workspace inset">
   <section id="graph" aria-label="账号到本地宿主机的网络路径"></section>
   <footer class="foot">
    <div class="legends">
     <span><i class="line" style="color:var(--blue)"></i>原生直连</span>
     <span><i class="line" style="color:var(--violet)"></i>代理转发</span>
     <span><i class="line" style="color:var(--off)"></i>空闲</span>
    </div>
    <div class="hint row"><i data-icon="pointer"></i>点击账号切换 Namespace，拖动端口或点击节点改线</div>
    <button class="motion" id="motion" role="switch" aria-label="电流动效" aria-checked="true"><span>电流<span class="wide">动效</span></span><i class="switch"></i></button>
   </footer>
 </div>
</main>
<dialog class="dialog" id="dialog" aria-labelledby="dialogTitle"></dialog>
<div role="status" aria-live="polite" id="toast"></div>

<script>
'use strict';
const $=id=>document.getElementById(id);
const g=$('graph'), dialog=$('dialog');
const icons={
 terminal:'<rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="m7 9 3 3-3 3m6 0h4"/>',
 cube:'<path d="m12 2 9 5v10l-9 5-9-5V7l9-5Zm0 10L3 7m9 5 9-5m-9 5v10M7.5 4.5l9 5"/>',
 ns:'<path d="M8 3H5a2 2 0 0 0-2 2v3m0 8v3a2 2 0 0 0 2 2h3m8 0h3a2 2 0 0 0 2-2v-3m0-8V5a2 2 0 0 0-2-2h-3"/><rect x="8" y="8" width="8" height="8" rx="2"/>',
 reset:'<path d="M3 5v5h5M3.5 10A9 9 0 1 1 5 18"/>',
 down:'<path d="m6 9 6 6 6-6"/>',play:'<path fill="currentColor" d="M6.8 5.3q0-1.3 1.2-.65l11.4 6.65q1.1.65 0 1.4L8 19.4q-1.2.65-1.2-.7Z"/>',
 stop:'<rect x="5.7" y="5.7" width="12.6" height="12.6" stroke="none" fill="currentColor" rx="2.8"/>',
 moon:'<path d="M20.7 14.1A9 9 0 0 1 9.9 3.3a9 9 0 1 0 10.8 10.8Z"/>',
 sun:'<circle cx="12" cy="12" r="4"/><path d="M12 1v2m0 18v2M1 12h2m18 0h2M4 4l1.5 1.5m13 13L20 20M4 20l1.5-1.5m13-13L20 4"/>',
 cable:'<rect x="3" y="3" width="6" height="6" rx="1.5"/><rect x="15" y="15" width="6" height="6" rx="1.5"/><path d="M6 9v5a4 4 0 0 0 4 4h5m-1-12h7m-3.5-3.5v7"/>',
 wire:'<circle cx="5" cy="6" r="2.4"/><circle cx="19" cy="18" r="2.4"/><path d="M7.5 6h9.7a3 3 0 0 1 0 6H7a3 3 0 0 0 0 6h9.5"/>',
 pulse:'<path d="M2 12h5l3-9 4 18 3-9h5"/>',
 globe:'<circle cx="12" cy="12" r="9.5"/><ellipse cx="12" cy="12" rx="4" ry="9.5"/><path d="M2.5 12h19"/>',
 pointer:'<path d="m4 3 17 8-7 2.5L11 21 4 3Z"/>',
 close:'<path d="M6 6l12 12M6 18 18 6"/>',
 check:'<path d="m4 12 5 5L20 6"/>',plus:'<path d="M5 12h14m-7-7v14"/>',
 flask:'<path d="M9 3h6m-5 0v7L4 19a1.5 1.5 0 0 0 1.3 2h13.4a1.5 1.5 0 0 0 1.3-2l-6-9V3M8 14h8"/>'
};
const icon=k=>'<svg aria-hidden="true" class="ic '+k+'" viewBox="0 0 24 24">'+icons[k]+'</svg>';
document.querySelectorAll('[data-icon]').forEach(el=>{
 const svg=icon(el.dataset.icon);
 if(el.tagName==='BUTTON')el.innerHTML=svg;else el.outerHTML=svg;
});
const svg=(view,html,cl='')=>'<svg aria-hidden="true" class="'+cl+'" viewBox="'+view+'">'+html+'</svg>';
const linux=svg('0 0 32 36','<path fill="#1f2937" d="M7 14Q6 0 16 0q10 0 9 14 8 15 3 17-9 7-24 0-4-3 3-17"/><g fill="white"><ellipse cx="12.5" cy="10" rx="3" ry="4"/><ellipse cx="20" cy="10" rx="3" ry="4"/><ellipse cx="16" cy="23" rx="9" ry="11"/></g><g fill="#182438"><circle cx="13" cy="11" r="1.5"/><circle cx="19" cy="11" r="1.5"/></g><path fill="#ffb122" d="m10 14 6-3 6 3-6 4ZM5 25q4 0 9 9-15 5-13-3zM27 25q-4 0-9 9 15 5 13-3z"/>');
const appLogo=(a,id)=>{
 const inside=a.logo==='codex'?
  '<defs><linearGradient id="cod'+id+'" x1=".2" y1="0" x2=".7" y2="1"><stop stop-color="#4de0ff"/><stop offset=".54" stop-color="#1f87ff"/><stop offset="1" stop-color="#1244d2"/></linearGradient></defs><rect x="1" y="1" width="46" height="46" rx="13" fill="url(#cod'+id+')"/><g fill="none" stroke="white" stroke-width="2.95" stroke-linecap="round" stroke-linejoin="round"><path d="M14.8 34a8 8 0 0 1-1.3-15.88 11.5 11.5 0 0 1 21.75 2 7.08 7.08 0 0 1-1.65 13.89l-10.8.02"/><path d="m18 21 4 3.7-4 3.8m7.8-.1h4"/></g>':
  '<defs><linearGradient id="agy'+id+'" x1="0" y1=".7" x2="1" y2=".5"><stop stop-color="#3682ff"/><stop offset=".28" stop-color="#4764ff"/><stop offset=".56" stop-color="#9846ea"/><stop offset=".83" stop-color="#ea4995"/><stop offset="1" stop-color="#ff7656"/></linearGradient></defs><rect x="1" y="1" width="46" height="46" rx="13" fill="#101324"/><path d="M6 35c7-4 10-27 18-27 8 0 11 23 18 27-10 3-14-11-18-11S16 38 6 35" fill="url(#agy'+id+')"/><path d="M10 34c6-3 9-14 14-14 4 0 8 10 14 14-7-3-10-8-14-8s-7 5-14 8" fill="#99c2ff" opacity=".65"/>';
 return '<span class="app">'+svg('0 0 48 48',inside)+'<i class="led"></i></span>';
};

const flags={
 us:\`<rect width="30" height="20" fill="#fff"/>\${[0,1,2,3,4,5,6].map(i=>\`<rect y="\${i*3.077}" width="30" height="1.54" fill="#e14854"/>\`).join('')}
 <rect width="13" height="10.8" fill="#335499"/>\${Array.from({length:20},(_,i)=>\`<circle cx="\${1.52+i%5*2.38}" cy="\${1.6+Math.floor(i/5)*2.48}" r=".58" fill="white"/>\`).join('')}\`,
 jp:'<rect width="30" height="20" fill="white"/><circle cx="15" cy="10" r="6" fill="#e33c50"/>',
 sg:\`<rect width="30" height="20" fill="white"/><path fill="#e33c50" d="M0 0h30v10H0Z"/><circle cx="6" cy="5" r="4" fill="#fff"/><circle cx="7.7" cy="5" r="3.7" fill="#e33c50"/>\${[0,1,2,3,4].map(i=>\`<circle cx="\${9+Math.sin(i*1.2566)*2.4}" cy="\${5-Math.cos(i*1.2566)*2.4}" r=".74" fill="white"/>\`).join('')}\`
};
const flag=key=>svg('0 0 30 20',flags[key],'flag');

function illustration(key){
 const city={
 us:\`<circle cx="108" cy="38" r="21" fill="#ffdfaa"/>
 <path fill="#d9e8ff" d="M39 64q16-22 29-12 3-5 8-8 21 10 28 7l20-13 16 2v48H24Z"/>
 <path fill="#b9d4f8" d="M52 70h6V56h5v5h6V51h4v7h4V49h8v8h6v5h9v-9h8l8-4 14 4V84H52Z"/>
 <path fill="#a9d6ff" d="M0 76h140v22H0Z"/>
 <g fill="none" stroke="#ff7866" stroke-width="1.35">
 <path d="M4 74Q35 67 56 36Q79 82 99 14q13 26 32 26"/>
 <path d="M-2 77Q32 70 50 36Q71 86 91 14q12 25 47 32"/>
 \${[22,28,34,40,46,59,65,71,77,83,89,104,111,118,125].map((x,i)=>\`<path d="M\${x} \${[67,63,58,53,47,43,49,52,51,46,37,23,31,36,39][i]}V\${78-.204*x}"/>\`).join('')}
 </g>
 <path d="M1 78 130 50v5L1 81" fill="#d54c50"/>
 <path d="M1 78 130 50" stroke="#ffad7d" stroke-width="2"/>
 \${[[52,34,2,5],[94,12,3.8,8.6]].map(([x,y,w,dx])=>
 \`<path d="M\${x} \${y}v\${80-y}m\${dx} 0V\${y}" fill="none" stroke="#e95855" stroke-width="\${w}"/>
 <path d="M\${x-1} \${y}v\${80-y}m\${dx} 0V\${y}" fill="none" stroke="#ff9672" stroke-width="\${w*.48}"/>
 <path d="\${[0,1,2,3].map(i=>\`M\${x} \${y+4+i*(dx+2)}h\${dx}\`).join('')}" stroke="#e95855" stroke-width="\${w*.84}"/>
 <rect x="\${x-w}" y="78" width="\${2*w+dx}" height="3" fill="#647fb4"/>\`).join('')}
 <path fill="#849ed5" d="M80 95q22-16 29-15l6-9 19-9v38Z"/><path fill="#537bc1" d="M100 97q10-16 25-17l8-7v30Z"/>
 <path d="M37 84h37m-15 4h20m9-4h10" stroke="white" stroke-width="1.5" opacity=".9"/>\`,
 jp:\`<circle cx="91" cy="32" r="22" fill="#ffb7ab"/>
 <path d="M14 84q36-17 53-49l14-1q19 31 57 36v30H14" fill="#99afea"/>
 <path d="M13 85q41-18 54-50l9 1-17 27 6-3-9 13 14-9 11-12 36 26Z" fill="#c4d6fb"/>
 <path d="M52 55q11-14 15-20h14l14 18-12-5 1 7-8-10-5 9-1-6-6 9 2-10Z" fill="#fcfdff"/>
 <path d="M0 82q21-1 40-11 20-9 39 4 18-20 55-15v40H0" fill="#869bd8"/>
 <path d="M30 90q28-23 72-8 9-6 36-8v30H30" fill="#576eb2"/>
 <path d="M107 23v29" stroke="#774673" stroke-width="2"/><path fill="#cb5b58" d="M98 49h18v40H98z"/>
 \${[45,55,65,75].map((y,i)=>\`<g transform="translate(107 \${y}) scale(\${.77+.1*i})"><path d="M-19 4Q-5 2 0-10 6 2 19 4l-3 2h-32" fill="#574162"/><path d="M-15 6h30v3h-30" fill="#ff927c"/><path d="M-6 7h12" stroke="#fff1c4" stroke-width="2.4"/></g>\`).join('')}
 <path d="M52 94q8-12 14-9 5-8 16-5 10-8 18 9 8-8 17-9l13-5v20" fill="#ec94b2"/>
 <path fill="#ffbfd4" d="M74 96q4-9 13-7 2-8 15-4 5-13 14-10 5-14 17-10v34Z"/>\`,
 sg:\`<circle cx="77" cy="39" r="21" fill="#ffdaa1"/>
 <path d="M15 81h22V61h9v5h7v-9h6v18h10V50h10v13h17V53h15V36h7v21h12v28H15Z" fill="#c2dafa"/>
 <circle cx="106" cy="46" r="22" stroke="#93b9dc" fill="none" stroke-width="2"/>
 \${[51,69,87].map(x=>\`<path d="M\${x} 80q5-28 3-47h10l-2 47Z" fill="#639dd5"/><path d="M\${x+4} 80l3-47" stroke="#aad7f8" stroke-width="2"/>\`).join('')}
 <path fill="#4d82be" d="m39 29 72-6q-4 10-22 11l-41 2Z"/><path fill="#3c998c" d="m43 26 69-6-1 4-72 6Z"/>
 <path d="M14 84h120v15H14Z" fill="#83d2ed"/><path d="M86 89Q72 71 51 71q5 15 18 16M86 89q-3-35 9-33 6 10 1 26 9-16 25-22-1 20-26 29" fill="#f8fcff" stroke="#91b3d9" stroke-width="2"/>\`
 };
 return svg('0 0 130 94',\`<defs>
  <linearGradient id="haze-\${key}" x1="0" y1=".5" x2="1" y2=".15"><stop stop-color="white" stop-opacity="0"/><stop offset=".52" stop-color="#e1ebff" stop-opacity=".6"/><stop offset="1" stop-color="#cee2ff" stop-opacity=".8"/></linearGradient>
  <linearGradient id="fog-\${key}"><stop stop-color="var(--surface)"/><stop offset=".42" stop-color="var(--surface)" stop-opacity=".2"/><stop offset="1" stop-color="var(--surface)" stop-opacity="0"/></linearGradient>
  </defs><path fill="url(#haze-\${key})" d="M0 30C74 35 56-2 130 1v94H0Z"/>
  <path d="M46 27h21m36-12h10m5 0h10M25 43h16" stroke="white" stroke-width="3" stroke-linecap="round"/>
  \${city[key]}<path d="M0 0h130v94H0Z" fill="url(#fog-\${key})"/>\`,'city');
}

// The lid and key bed have their own projection so the hinge stays aligned.
function computer(active){
 const keys=Array.from({length:6},(_,r)=>{
  const list=r===0?Array(14).fill(11.2):r===1?[...Array(13).fill(11),14]:r===2?[15,...Array(12).fill(10.8),12.4]:r===3?[19,...Array(11).fill(10.7),20.3]:r===4?[24,...Array(10).fill(10.8),25]:[11,11,12,14,53,14,11,10,10,11];
  let x=0;
  return list.map(w=>{
    const k=\`<rect x="\${x}" y="\${r*9}" rx="1.5" width="\${w-1.3}" height="7.4"/>\`;
    x+=w;return k
  }).join('');
 }).join('');
 return svg('0 0 280 247',\`<defs>
 <linearGradient id="alloy" x1="0" y1="0" x2=".9" y2=".5"><stop stop-color="#bdcada"/><stop offset=".41" stop-color="#f5f8ff"/><stop offset="1" stop-color="#b7c2dc"/></linearGradient>
 <linearGradient id="rim"><stop stop-color="#abb8cc"/><stop offset=".035" stop-color="#ebf1ff"/><stop offset=".62" stop-color="#8391b3"/><stop offset=".66" stop-color="#c7d3e9"/><stop offset=".69" stop-color="#7586a8"/><stop offset="1" stop-color="#4f648f"/></linearGradient>
 <linearGradient id="glass" x1="0" y1="1" x2=".75" y2="0"><stop stop-color="#091388"/><stop offset=".43" stop-color="#1e62fd"/><stop offset="1" stop-color="#96eeff"/></linearGradient>
 <linearGradient id="wave" x1=".9" y1="0" x2=".18" y2=".96"><stop stop-color="#b1f4ff"/><stop offset=".33" stop-color="#5bd9ff"/><stop offset=".72" stop-color="#1454fe"/><stop offset="1" stop-color="#1629ba"/></linearGradient>
 <linearGradient id="violet" x1=".1" y1="0" x2=".92" y2="1"><stop stop-color="#c7faff"/><stop offset=".38" stop-color="#9a9bff"/><stop offset=".62" stop-color="#6545fa"/><stop offset="1" stop-color="#290896"/></linearGradient>
 <linearGradient id="curl" x1=".84" y1=".05" x2=".7" y2="1"><stop stop-color="#fde0ff"/><stop offset=".32" stop-color="#df91ff"/><stop offset=".69" stop-color="#8052fb"/><stop offset="1" stop-color="#3734df"/></linearGradient>
 <radialGradient id="ambient"><stop stop-color="var(--ring)" stop-opacity=".5"/><stop offset="1" stop-color="var(--halo)" stop-opacity="0"/></radialGradient>
 <filter id="blur" x="-30%" y="-60%" width="160%" height="250%"><feGaussianBlur stdDeviation="8"/></filter>
 <clipPath id="screen"><rect width="181" height="116" rx="5"/></clipPath>
 </defs>
 <ellipse cx="141" cy="144" rx="166" ry="127" fill="url(#ambient)"/>
 <g fill="none" stroke="var(--ring)">
 <ellipse cx="139" cy="171" rx="151" ry="67" stroke-dasharray="2 6" stroke-width="1.3" opacity=".5"/>
 <ellipse cx="139" cy="171" rx="137" ry="58" opacity=".32"/>
 <ellipse cx="139" cy="171" rx="119" ry="50" fill="var(--halo)" fill-opacity=".33" opacity=".48"/>
 </g>
 <path d="m36 179 67-31 151 31-71 42Z" fill="#233673" opacity=".4" filter="url(#blur)"/>
 <path d="M18 164v6q0 5 9 8l140 39q9 3 17-1l73-37q4-2 4-7v-5Z" fill="url(#rim)"/>
 <path d="M95 129 258 164q7 2-1 6l-75 38q-8 4-16 1L22 170q-8-3-1-7Z" fill="url(#alloy)" stroke="#edf5ff" stroke-width="1.4"/>
 <g transform="matrix(.88 .212 -.68 .324 99 135)">
 <rect width="200" height="94" rx="4" fill="none"/>
 <rect x="10" width="176" height="59" rx="4" fill="#69748c"/>
 <g transform="translate(12 3) scale(1.095 1)" fill="#222d46" stroke="#c5cde6" stroke-width=".4">\${keys}</g>
 <rect x="59" y="63" width="80" height="31" rx="3.5" stroke="#a2afca" stroke-width="1.3" fill="#cfdaed"/>
 </g>
 <path d="m78 185 33 9-4 2-26-7Z" fill="#7387a9"/>
 <path d="m217 195 10-5m5-2.6 10-5" stroke="#25334d" stroke-width="2.5" stroke-linecap="round"/>
 <path d="m257 165 15-105q1-8-6-10L106 17l-7 5 149 144Z" fill="url(#rim)"/>
 <g transform="matrix(.9 .198 -.117 .887 104 22)">
 <rect x="-5" y="-5" rx="9" width="191" height="127" fill="#162036" stroke="#65738d" stroke-width="1.35"/>
 <g clip-path="url(#screen)">
 <rect width="181" height="116" fill="url(#glass)"/>
 <path d="M-4 106C54 12 72 64 116-5H57C36 15 14 6-5 26" fill="#0641e5" opacity=".45"/>
 <path d="M-5 121C25 25 102 67 137-4H190V120" fill="url(#wave)"/>
 <path d="M0 128C31 31 92 115 184-8V126" fill="url(#violet)"/>
 <path d="M-5 113C37 48 115 107 187 16V124" fill="#1322aa" opacity=".76"/>
 <path d="M14 122C91 74 130 104 186 10V125" fill="url(#curl)"/>
 <path d="M73 118C110 95 149 96 184 49V126" fill="url(#violet)"/>
 <path d="M76-1h29v4q0 2-3 2H79q-3 0-3-3Z" fill="#162036"/>
 <rect x="40" y="104" width="101" height="10" rx="3" fill="white" opacity=".29"/>
 \${['#79ebff','#e8f5ff','#7ade72','#55dbff','#f78960','#fafaff','#d6355e','#51e3bf','#a7efff','#e5ecff','#f5a543','#649bf4'].map((c,i)=>\`<rect x="\${43+8*i}" y="105.8" width="6.7" height="6.7" rx="1.8" fill="\${c}"/>\`).join('')}
 </g></g>
 <circle cx="59" cy="182" r="1.9" fill="\${active?'#4affdb':'#8392b2'}"/>
 \`,'laptop')
}


const places={
 us:{country:'美国',city:'旧金山',code:'US-SFO-01'},
 jp:{country:'日本',city:'东京',code:'JP-TYO-01'},
 sg:{country:'新加坡',city:'',code:'SG-SIN-01'}
};
const accounts=[
 {key:'local',name:'Codex',logo:'codex',mail:'local@cosyee.dev'},
 {key:'dev',name:'Codex',logo:'codex',mail:'dev@cosyee.dev'},
 {key:'lab',name:'Codex',logo:'codex',mail:'lab@cosyee.dev'},
 {key:'studio',name:'Agy',logo:'agy',mail:'studio@cosyee.dev'}
];
for(const [key,name] of [['qa','Codex'],['ops','Codex'],['art','Agy'],['ux','Agy']])
 accounts.push({key,name,logo:name.toLowerCase(),mail:key+'@cosyee.dev'});
const engines=['Codex','Agy'];
const defaults=()=>({names:['Namespace 01','Namespace 02'],types:[['Codex'],['Agy']],
 running:accounts.map((_,i)=>[0,1,3].includes(i)),ns:accounts.map((_,i)=>[null,0,0,1][i]??null),exit:['us','jp']});
let state=defaults();
const media=matchMedia('(prefers-reduced-motion: reduce)');
let motion=!media.matches,customMotion=false;
const clamp=(min,v,max)=>Math.max(min,Math.min(max,v));
const px=v=>v+'px';
const box=(x,y,w,h)=>\`left:\${x}px;top:\${y}px;\${w==null?'':\`width:\${w}px;\`}\${h==null?'':\`height:\${h}px;\`}\`;
const members=n=>accounts.map((a,i)=>i).filter(i=>state.ns[i]===n);
const count=ids=>ids.filter(i=>state.running[i]).length;
const short=n=>'NS 0'+(n+1);
const cityName=k=>!k?'未接线':places[k].country+(places[k].city?' · '+places[k].city:'');
function account(i,x,y,w,compact,h){
 const a=accounts[i],on=state.running[i],run=(on?'停止':'启动')+' '+a.name+' '+a.mail+' 的实例';
 const content=i?\`<i class="led"></i>\${compact?a.key:a.mail}\${icon('down')}\`:\`\${appLogo(a,'a'+i)}<span><span class="name">\${a.name}\${i?icon('down'):''}</span><span class="address">\${compact?a.key:a.mail}</span></span>\`;
 return \`<div class="account \${i?"member":""} \${h<86?'dense':''} \${on?'lit':''}" data-account="\${a.key}" style="\${box(x,y,w,h)}">
 \${i?\`<button class="identity" id="move-\${i}" data-move="\${i}" aria-haspopup="dialog" aria-label="\${a.name} \${a.mail}，当前属于 \${state.names[state.ns[i]]}，切换 Namespace" title="\${a.mail} · 切换 Namespace">\${content}</button>\`:\`<div class="identity" title="\${a.mail} · 原生直连">\${content}</div>\`}
 <span class="status"><i class="led"></i>\${on?'运行中':'空闲'}</span>
 <button class="control" id="run-\${i}" data-run="\${i}" aria-pressed="\${on}" aria-label="\${run}" title="\${run}">\${icon(on?'stop':'play')}</button></div>\`
}
function node(k,x,y,w,h,owners){
 const p=places[k];
 return \`<button id="node-\${k}" class="node" data-node="\${k}" title="\${cityName(k)} · \${p.code}，点击更换代理" aria-label="\${owners.map(n=>state.names[n]).join(' 和 ')} 的代理节点 \${cityName(k)}，点击更换" aria-haspopup="dialog" style="\${box(x,y,w,h)}">
 \${illustration(k)}<span class="place">\${flag(k)}<span class="country">\${p.country}\${p.city?\`<span class="cityName"> · \${p.city}</span>\`:''}</span>\${icon('down')}</span>
 <span class="subline">\${p.code}</span></button>\`
}
function frame(native,y,w,h,head,pad,ids){
 return \`<div class="frame \${native?'native':'proxy'}" style="\${box(0,y,w,h)}--pad:\${pad}px;--headH:\${head}px">
 <div class="heading">\${icon(native?'terminal':'cube')}<h2>\${native?'原生模式':'代理模式'}</h2>\${native?'':\`<span class="system row">\${linux}Linux VM</span><button class="create" id="create">＋ 新增 Namespace</button>\`}
 <span class="stats">\${icon('pulse')}<span><strong>\${count(ids)}</strong> / \${ids.length}<span class="ext"> 运行中</span></span></span></div></div>\`
}
// Horizontal start and vertical arrival keep every branch separate until its junction.
function bend(x,y,X,Y,radius=32){
 if(y===Y)return \`M\${x} \${y}H\${X}\`;
 const s=Math.sign(Y-y),r=Math.min(X-x,Math.abs(y-Y),radius);
 return \`M\${x} \${y}H\${X-r}Q\${X} \${y} \${X} \${y+r*s}V\${Y}\`
}
const straight=(x,y,X)=>\`M\${x} \${y}H\${X}\`;
// Split the vertical trunk at taps so overlapping flows never double up.
function gather(items,x,end,center,radius,edge){
 const taps=[...new Set([...items.map(a=>a.y),center])].sort((a,b)=>a-b);
 for(const a of items){
  if(a.y===center){edge(a.id,straight(x,a.y,end),a.on);continue}
  const dir=Math.sign(center-a.y),next=taps[taps.indexOf(a.y)+dir];
  const r=Math.min(radius,end-x,Math.abs(next-a.y)/2);
  edge(a.id,bend(x,a.y,end,a.y+dir*r,r),a.on);
  const farther=items.some(b=>(a.y-b.y)*dir>0&&b.on);
  if(farther)edge(a.id+'-pass',\`M\${end} \${a.y}v\${dir*r}\`,true);
  edge(a.id+'-bus',\`M\${end} \${a.y+dir*r}V\${next}\`,a.on||farther);
 }
}
function draw(lockedWidth){
 g.style.height="";
 const W=lockedWidth||g.clientWidth,H=g.clientHeight,view=innerWidth,small=view<720,mini=view<=540,mid=view<1024;
 const fw=Math.round(W*(mini?.734:small?.736:mid?.72:.705)),hw=Math.round(W*(mini?.168:.188)),hx=W-hw;
 const jx=Math.round((fw+hx)*.5),jy=Math.round(H*.46);
 const pad=mini?9:small?14:Math.round(clamp(16,fw*.033,34));
 const head=mini?44:small?48:Math.round(clamp(50,H*.086,70));
 const titleH=small?72:Math.round(clamp(39,H*.065,50));
 const laneGap=mini?14:Math.round(clamp(16,H*.032,27));
 const nsGap=mini?12:Math.round(clamp(13,H*.024,21));
 const rowGap=mini?8:Math.round(clamp(9,H*.016,14)),innerPad=mini?8:small?10:Math.round(clamp(12,fw*.018,19));
 const padBottom=mini?12:Math.round(clamp(16,H*.035,30));
 const nativeH=Math.round(H*.239),proxyY=nativeH+laneGap;
 const room=H-proxyY-head-nsGap-padBottom;
 const rowH=Math.min(82,nativeH-head-12);
 const nativeY=Math.round(head+(nativeH-head-padBottom-rowH)/2);
 const aw=mini?Math.round(fw*.458):small?Math.round(fw*.46):Math.round(Math.min(412,fw*(mid?.437:.421)));
 const ax=pad+innerPad,ar=ax+aw;
 const nsEnd=ar+Math.round(clamp(mini?16:24,fw*(mini?.06:.079),85));
 const nodeW=Math.round(fw*(mini?.225:small?.238:.277));
 const nodeX=fw-nodeW-Math.round(fw*(mini?.073:mid?.066:.076)),nodeR=nodeX+nodeW;
 const nodeH=mini?84:Math.round(clamp(76,rowH*1.18,111));
 const bus=fw,nativeOn=state.running[0],vmOn=state.exit.some((k,n)=>k&&count(members(n))),live=nativeOn||vmOn;
 const cy=nativeY+rowH/2;
 g.style.setProperty('--rowH',px(rowH));
 g.style.setProperty('--titleH',px(titleH));
 let parts=[frame(true,0,fw,nativeH,head,pad,[0]),"",account(0,ax,nativeY,aw,mini||view<=750,rowH)];
 let paths=[],pins=[];
 function edge(id,d,active,color='violet'){
  paths.push(\`<g data-edge="\${id}" class="\${active?'active':'inactive'}" style="--color:var(--\${color})"><path class="track" d="\${d}"/></g>\`);
 }
 function port(x,y,on,color='violet',junction=false){
  const r=(mini?3.4:mid?4:5)*(junction?1.18:1),c=on?\`var(--\${color})\`:'var(--off)';
  pins.push(\`<g transform="translate(\${x} \${y})"><circle r="\${r}" fill="var(--surface)" stroke="\${c}" stroke-width="\${mini?1.45:1.9}"/>\${on?\`<circle fill="\${c}" r="\${r*.46}"/>\`:''}</g>\`)
 }
 // The native and VM paths meet exactly once outside both enclosures.
 edge('native',straight(ar,cy,fw),nativeOn,'blue');
 edge('native-host',bend(fw,cy,jx,jy),nativeOn,'blue');
 port(ar,cy,nativeOn,'blue');port(fw,cy,nativeOn,'blue');
 parts.push(\`<span class="label \${nativeOn?'':'idle'}" style="\${box((ar+fw)/2,cy-10)}">\${mini?'直连':'直接连接'}</span>\`);
 const groups=state.names.map((name,n)=>({name,n,ids:members(n),place:state.exit[n]}));
 const order=[...new Set(state.exit.filter(Boolean)),''];
 groups.sort((a,b)=>order.indexOf(a.place)-order.indexOf(b.place));
 const proxyRow=small?48:Math.round(clamp(46,H*.079,62)),cap=view<420?70:small?46:42;
 let y=proxyY+head;
 for(const z of groups){
  const {ids,n,name}=z,on=count(ids)>0,top=y+titleH;
  let cursor=top;
  const rows=[];
  for(const t of state.types[n]){
   const list=ids.filter(i=>accounts[i].name===t),height=cap+Math.max(1,list.length)*proxyRow;
   parts.push(\`<div class="typebox" style="\${box(ax,cursor,aw,height)}">
    <div class="typehead" style="height:\${cap}px">\${appLogo(accounts.find(a=>a.name===t),'type'+n+t)}\${t}
    <button class="pick" data-pick="\${t}" data-group="\${n}" id="pick-\${n}-\${t}">选择账号</button></div>
    \${list.length?'':\`<div class="blank" style="height:\${proxyRow}px">未选择账号</div>\`}</div>\`);
   list.forEach((i,j)=>rows.push([i,cursor+cap+j*proxyRow]));
   cursor+=height+rowGap;
  }
  const len=state.types[n].length?cursor-top-rowGap:64,h=titleH+len+innerPad;
  z.cy=rows.length?(rows[0][1]+rows.at(-1)[1]+proxyRow)/2:top+len/2;z.on=on;
  z.merge=ids.length>1?Math.round(ar+(nsEnd-ar)*.62):nsEnd;
  if(!small)parts.push(\`<button id="port-\${n}" class="jack" data-exit="\${n}" style="\${box(nsEnd,z.cy)}" title="拖到代理节点接线，或点击选择节点" aria-label="\${name} 的接线端口，点击选择节点"></button>\`);
  parts.push(\`<div class="group" data-ns="\${n}" style="\${box(pad,y,nsEnd-pad,h)}">
   <div class="ns-title">\${icon('ns')}<span title="\${name}">\${name}</span>\${state.types[n].length<engines.length?\`<button class="add" id="add-\${n}" data-add="\${n}">添加代理类型</button>\`:''}<button id="exit-\${n}" class="assign" data-exit="\${n}" title="更换 \${name} 的代理节点" aria-haspopup="dialog" aria-label="更换 \${name} 的代理节点">\${icon('wire')}<span>接线</span></button></div></div>\`);
  for(const [i,ay] of rows){
   const my=ay+proxyRow/2;
   parts.push(account(i,ax,ay,aw,view<900,proxyRow));

   port(ar,my,state.running[i]);
  }
  gather(rows.map(([i,ay])=>({id:'account-'+i,y:ay+proxyRow/2,on:state.running[i]})),ar,z.merge,z.cy,20,edge);
  if(!state.types[n].length)parts.push(\`<div class="blank" style="position:absolute;\${box(ax,top,aw,len)}">暂无代理类型</div>\`);
  if(!z.place)parts.push(\`<button class="blank" data-exit="\${n}" id="free-\${n}" style="position:absolute;\${box(nodeX,z.cy-24,nodeW,48)}">未接线</button>\`);
  y+=h+nsGap;
 }
 const full=Math.max(H,y-nsGap+padBottom);
 g.style.height=px(full);
 if(!lockedWidth&&g.clientWidth!==W)return draw(g.clientWidth);
 parts.unshift(frame(false,proxyY,fw,full-proxyY,head,pad,groups.flatMap(z=>z.ids)));
 const used=order.filter(Boolean),shared=used.length===1;
 const connected=groups.filter(z=>z.place);
 const centers=used.map(k=>{
  const same=connected.filter(z=>z.place===k);
  return (same[0].cy+same.at(-1).cy)/2;
 });
 const center=centers.length?(centers[0]+centers.at(-1))/2:proxyY+head;
 for(const z of groups)port(nsEnd,z.cy,z.on,'violet',!mini);
 const vmMerge=shared?bus:Math.round(nodeR+(bus-nodeR)*.64);
 const outputs=[];
 for(const k of used){
  const zs=groups.filter(z=>z.place===k),through=zs.some(z=>z.on);
  const ty=centers[used.indexOf(k)];
  const join=zs.length>1?nsEnd+(nodeX-nsEnd)*.56:nodeX;
  for(const z of zs)if(z.merge<nsEnd)edge('group-'+z.n,straight(z.merge,z.cy,nsEnd),z.on);
  gather(zs.map(z=>({id:'namespace-'+z.n,y:z.cy,on:z.on})),nsEnd,join,ty,(join-nsEnd)*.6,edge);
  if(zs.length>1){edge('shared-'+k,straight(join,ty,nodeX),through);port(join,ty,through)}
  const caption=mini?'代理':'代理节点';
  parts.push(\`<span class="eyebrow" style="\${box(nodeX+nodeW/2,ty-nodeH/2-10)}">\${icon('globe')}\${caption}</span>\`,node(k,nodeX,ty-nodeH/2,nodeW,nodeH,zs.map(z=>z.n)));
  port(nodeX,ty,through);port(nodeR,ty,through);
  outputs.push({id:'node-'+k,y:ty,on:through});
 }
 gather(outputs,nodeR,vmMerge,center,Math.min(30,(vmMerge-nodeR)*.68),edge);
 if(used.length){port(bus,center,vmOn,'violet',true);
 edge('vm-host',bend(vmMerge,center,jx,jy,Math.min(32,(jx-bus)*.81)),vmOn);
 }port(jx,jy,live,'wire',true);
 const destination=hx+hw*.058;
 edge('common',straight(jx,jy,destination),live,'wire');
 parts.push(\`<section class="host" style="\${box(hx,jy-hw*.602,hw)}" aria-label="本地宿主机，原生与代理模式共用一个出口">
 \${computer(live)}<h2>\${mini?'本地<br>宿主机':'本地宿主机'}</h2><p>\${icon('globe')}共用出口</p></section>\`);
 const defs=\`<defs><linearGradient id="trail"><stop stop-color="white" stop-opacity="0"/><stop offset="1" stop-color="white"/></linearGradient></defs>\`;
 g.innerHTML=parts.join('')+svg(\`0 0 \${W} \${full}\`,defs+paths.join('')+pins.join(''),'lineboard');
 renderMotion();
}
// Only powered edges get particles. A shared edge has one stream, independent of account count.
function renderMotion(){
 $('motion').setAttribute('aria-checked',String(motion));
 g.querySelectorAll('.flow').forEach(el=>el.remove());
 if(!motion)return;
 const root=g.querySelector('.lineboard');
 const now=root.getCurrentTime();
 const mini=innerWidth<=540;
 g.querySelectorAll('g.active .track').forEach((p,index)=>{
  const d=p.getAttribute('d'),len=p.getTotalLength(),seconds=Math.max(.62,len/(mini?69:121));
  const n=Math.max(1,Math.round(len/(mini?102:173)));
  const scale=mini?.7:1;
  for(let i=0;i<n;i++){
   const start=now-((.21+index*.371+i/n)%1)*seconds;
   const time=\`begin="\${start.toFixed(4)}s" dur="\${seconds.toFixed(4)}s" repeatCount="indefinite"\`;
   p.parentNode.insertAdjacentHTML('beforeend',\`<g class="flow" opacity="0">
    <animateMotion rotate="auto" path="\${d}" \${time}/>
    <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.14;0.88;1" \${time}/>
    <g transform="scale(\${scale})"><circle r="7.5" fill="var(--color)" opacity=".19"/><circle r="4.1" fill="var(--color)" />
    <rect x="-15" y="-.9" width="14" height="1.8" rx=".9" fill="url(#trail)"/><circle r="2.55" fill="white"/></g>
   </g>\`);
  }
 });
}


let anchorId='',previousFocus='',undoState=null,noticeTimer=null;
const freezeState=()=>JSON.parse(JSON.stringify(state));
const focus=id=>$(id)?.focus({preventScroll:true});
function notify(message,before){
 clearTimeout(noticeTimer);
 undoState=before;
 $('toast').innerHTML=\`<span>\${message}</span><button id="undo">撤销</button>\`;
 noticeTimer=setTimeout(clearNotice,4100);
}
function clearNotice(){
 clearTimeout(noticeTimer);
 $('toast').replaceChildren();
 undoState=null;
}
$('toast').onclick=e=>{
 if(e.target.closest('#undo')&&undoState){
  state=undoState;clearNotice();draw();focus('manage');
 }
};
function positionMenu(){
 const button=$(anchorId);
 if(!dialog.open||!button||!dialog.classList.contains('pop'))return;
 const a=button.getBoundingClientRect(),w=dialog.offsetWidth,h=dialog.offsetHeight;
 const x=clamp(9,a.left,innerWidth-w-9);
 const y=a.bottom+h+16<innerHeight?a.bottom+7:a.top-h-7;
 dialog.style.left=px(x);
 dialog.style.top=px(clamp(8,y,innerHeight-h-8));
}
const heading=title=>\`<div class="title-row"><h2 id="dialogTitle">\${title}</h2><button class="square" data-close aria-label="关闭" title="关闭">\${icon('close')}</button></div>\`;
function openMenu(anchor,title,html){
 clearNotice();
 previousFocus=anchorId=anchor.id;
 dialog.className='dialog pop';
 dialog.innerHTML=heading(title)+\`<div class="choices">\${html}</div>\`;
 if(!dialog.open)dialog.showModal();
 positionMenu();
 (dialog.querySelector('[aria-pressed=true]')||dialog.querySelector('.choice')).focus({preventScroll:true});
}
function closeMenu(id=previousFocus){
 dialog.close();dialog.innerHTML='';dialog.removeAttribute('style');anchorId='';
 focus(id);
}
dialog.addEventListener('cancel',e=>{e.preventDefault();closeMenu()});
dialog.addEventListener('click',e=>{
 if(e.target===dialog){
  const b=dialog.getBoundingClientRect();
  if(e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom)closeMenu();
 }
});
dialog.addEventListener('keydown',e=>{
 if(!e.key.startsWith('Arrow'))return;
 const scope=e.target.closest('.seg,.choices');
 if(!scope)return;
 e.preventDefault();
 const all=[...scope.querySelectorAll('button')],index=all.indexOf(e.target),dir=/Down|Right/.test(e.key)?1:-1;
 all[(index+dir+all.length)%all.length].focus();
});
function choose(label,desc,attrs,art,current=false){
 return \`<button class="choice" \${attrs} aria-pressed="\${current}">\${art}<span><b>\${label}</b><span class="details">\${desc}</span></span>\${current?icon('check'):''}</button>\`
}
function chooseGroup(btn,i){
 openMenu(btn,'切换 Namespace',state.names.map((label,n)=>choose(label,cityName(state.exit[n])+' · '+members(n).length+' 个账号',\`data-assign="\${i}" data-to="\${n}"\`,icon('ns'),state.ns[i]===n)).join(''))
}
function chooseProxy(btn,n){
 openMenu(btn,state.names[n]+' 的代理节点',['',...Object.keys(places)].map(k=>choose(cityName(k),
 state.names.filter((_,i)=>i!==n&&k&&state.exit[i]===k).join('、')||places[k]?.code||'暂不连接',
 \`data-link="\${n}" data-to="\${k}"\`,k?flag(k):icon('wire'),state.exit[n]===k)).join(''));
}
function editor(btn,title,body,ok,save){
 clearNotice();previousFocus=btn.id;anchorId='';
 dialog.removeAttribute('style');dialog.className='dialog';
 dialog.innerHTML=heading(title)+\`<form id="edit"><div class="settings editor">\${body}<div role="alert" id="err"></div></div>
 <div class="settings-foot"><button type="button" class="quiet" data-close>取消</button><button class="action" type="submit">\${ok}</button></div></form>\`;
 dialog.showModal();
 $('edit').onsubmit=e=>{e.preventDefault();save()};
 $('edit').querySelector('input,select,button').focus();
}
function commit(change,msg,id){
 const before=freezeState();change();draw();closeMenu(id);notify(msg,before);
 $(id)?.scrollIntoView({block:'nearest'});
}
function createGroup(btn){
 editor(btn,'新增 Namespace',\`<h3>名称</h3><input type="text" id="nsName" maxlength="32" aria-label="名称" placeholder="输入名称">
 <h3>代理节点</h3><select id="location" aria-label="代理节点"><option value="">暂不连接</option>\${Object.keys(places).map(k=>\`<option value="\${k}">\${cityName(k)}</option>\`).join('')}</select>\`,'创建',()=>{
  const name=$('nsName').value.trim(),n=state.names.length;
  const escaped=name.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
  if(!name||state.names.some(v=>v.toLowerCase()===escaped.toLowerCase())){
   $('err').textContent=name?'名称已存在':'请输入名称';return;
  }
  commit(()=>{state.names.push(escaped);state.types.push([]);state.exit.push($('location').value)},'已创建 '+escaped,'add-'+n);
 });
}
function bind(i,n){
 const t=accounts[i].name;
 if(!state.types[n].includes(t))state.types[n].push(t);
 state.ns[i]=n;
}
function approve(ids,n){
 const moves=ids.filter(i=>state.ns[i]!=null&&state.ns[i]!==n);
 if(!moves.length)return true;
 const decode=x=>{const e=document.createElement('span');e.innerHTML=x;return e.textContent};
 return confirm('确认移入 '+decode(state.names[n])+'？\\n'+moves.map(i=>accounts[i].mail+' · 来自 '+decode(state.names[state.ns[i]])).join('\\n'));
}
function picker(btn,n,t){
 const ids=accounts.map((a,i)=>i&&a.name===t?i:0).filter(Boolean);
 editor(btn,'选择账号 · '+t,\`<p>\${state.names[n]}</p>\`+ids.map(i=>{
  const old=state.ns[i];
  return \`<label><input type="checkbox" value="\${i}" \${old===n?'checked':''}><span>\${accounts[i].mail}<span class="details">\${old==null?'未绑定':old===n?'当前组':'来自 '+state.names[old]}</span></span></label>\`
 }).join(''),'保存',()=>{
  const selected=[...dialog.querySelectorAll('input:checked')].map(c=>+c.value);
  if(!approve(selected,n))return;
  commit(()=>{
   for(const i of ids){
    if(selected.includes(i))bind(i,n);
    else if(state.ns[i]===n){state.ns[i]=null;state.running[i]=false}
   }
  },'已更新 '+t+' 账号',btn.id);
 });
}
function manage(id){
 const segment=(current,value,name,attrs)=>\`<button id="\${idFor(attrs,value)}" \${attrs} data-to="\${value}" aria-pressed="\${current===value}">\${name}</button>\`;
 function idFor(attr,v){return attr.replace(/[^a-z0-9]/g,'')+'-'+v}
 const entries=accounts.map((a,i)=>!i?'':\`<div class="setting">
   <span class="row">\${appLogo(a,'panel'+i)}<span><b>\${a.name}</b><span class="details">\${a.mail}</span></span></span>
   <div class="seg" role="group" aria-label="\${a.mail} 的 Namespace">\${state.names.map((label,n)=>segment(state.ns[i],n,label,\`data-assign="\${i}"\`)).join('')}</div></div>\`).join('');
 const exits=state.names.map((label,n)=>\`<div class="setting">
   <span><b>\${label}</b><span class="details">\${places[state.exit[n]]?.code||'未接线'} · \${members(n).length} 个账号</span></span>
   <div class="seg locations" role="group" aria-label="\${label} 的代理出口">\${['',...Object.keys(places)].map(k=>segment(state.exit[n],k,places[k]?.country||'无',\`data-link="\${n}"\`)).join('')}</div></div>\`).join('');
 dialog.className='dialog';dialog.removeAttribute('style');
 dialog.innerHTML=heading('接线管理')+\`<div class="settings"><h3>账号归属</h3>\${entries}<hr><h3>代理节点</h3>\${exits}</div>
 <div class="settings-foot"><span>仅用于演示，修改即时生效</span><button class="action" data-close>完成</button></div>\`;
 if(!dialog.open){
  clearNotice();previousFocus='manage';dialog.showModal();
 }
 if(id)focus(id);
}
dialog.addEventListener('click',e=>{
 const b=e.target.closest('button');
 if(!b)return;
 const d=b.dataset;
 if(b.hasAttribute('data-close')){closeMenu();return}
 if(d.engine){
  const n=+d.group,t=d.engine;
  if(!state.types[n].includes(t))commit(()=>state.types[n].push(t),'已添加 '+t,'pick-'+n+'-'+t);
  return;
 }
 if(d.select!==undefined){chooseProxy($(anchorId),+d.select);return}
 const pop=dialog.classList.contains('pop');
 if(b.getAttribute('aria-pressed')==='true'){if(pop)closeMenu();return}
 const before=freezeState();
 let msg,returnId;
 if(d.assign!==undefined){
  const i=+d.assign,n=+d.to;
  if(!approve([i],n))return;bind(i,n);returnId='move-'+i;
  msg=accounts[i].key+' 已移入 '+state.names[n];
 }else if(d.link!==undefined){
  const n=+d.link,k=d.to;
  state.exit[n]=k;returnId='exit-'+n;
  msg=state.names[n]+(k?' 已连接'+places[k].country+'节点':' 已断开');
 }else return;
 draw();
 if(pop){closeMenu(returnId);notify(msg,before)}
 else manage(b.id);
});
g.addEventListener('click',e=>{
 const b=e.target.closest('button');if(!b)return;
 const d=b.dataset;
 if(b.id==='create')return createGroup(b);
 if(d.add!==undefined){
  const n=+d.add;
  return openMenu(b,'添加代理类型',engines.filter(t=>!state.types[n].includes(t)).map(t=>choose(t,'',\`data-engine="\${t}" data-group="\${n}"\`,appLogo(accounts.find(a=>a.name===t),'menu'+t))).join(''));
 }
 if(d.pick)return picker(b,+d.group,d.pick);
 if(d.run!==undefined){
  const i=+d.run;state.running[i]=!state.running[i];
  draw();focus(b.id);clearNotice();
 }else if(d.move!==undefined)chooseGroup(b,+d.move);
 else if(d.exit!==undefined)chooseProxy(b,+d.exit);

 else if(d.node){
  const owners=state.names.map((_,i)=>i).filter(n=>state.exit[n]===d.node);
  if(owners.length===1)chooseProxy(b,owners[0]);
  else openMenu(b,'选择要改线的 Namespace',owners.map(n=>choose(state.names[n],members(n).length+' 个账号 · '+places[d.node].code,\`data-select="\${n}"\`,icon('ns'))).join(''));
 }
});
$('manage').onclick=()=>manage();
$('motion').onclick=()=>{customMotion=true;motion=!motion;renderMotion()};
media.addEventListener('change',()=>{if(!customMotion){motion=!media.matches;renderMotion()}});
$('reset').onclick=()=>{
 const old=freezeState();state=defaults();draw();notify('已恢复初始接线和运行状态',old);
};

// Click and drag use the same model. A preview leaves the active path intact.
let drag=null,dragFrame=0;
function finishDrag(commit=false){
 if(!drag)return;
 const d=drag;
 drag=null;
 cancelAnimationFrame(dragFrame);
 document.body.classList.remove('dragging');
 d.targets.forEach(el=>el.classList.remove('targeted','available'));
 d.ghost?.remove();d.wire?.remove();
 if(d.source.hasPointerCapture(d.pointer))d.source.releasePointerCapture(d.pointer);
 if(!d.started)return;
 if(!commit||!d.over)return;
 const before=freezeState();
 if(d.kind==='account'){
  const n=+d.over.dataset.ns;
  if(!approve([d.i],n))return;bind(d.i,n);
  notify(accounts[d.i].key+' 已移入 '+state.names[n],before);
 }else{
  const k=d.over.dataset.node;
  state.exit[d.i]=k;
  notify(short(d.i)+' 已连接'+places[k].country+'节点',before);
 }
 draw();focus(d.source.id);
}
function previewDrag(){
 const d=drag;
 if(!d||!d.started)return;
 const {clientX:x,clientY:y}=d.event;
 d.over=null;
 d.targets.forEach(target=>{
  const b=target.getBoundingClientRect();
  const hit=x>=b.left-4&&x<=b.right+4&&y>=b.top-4&&y<=b.bottom+4;
  if(hit)d.over=target;
  target.classList.toggle('targeted',hit);
 });
 if(d.ghost){
  d.ghost.style.left=px(Math.min(innerWidth-d.ghost.offsetWidth-10,x+14));
  d.ghost.style.top=px(Math.min(innerHeight-48,y+12));return;
 }
 const end=(d.over||d.targets[0]).getBoundingClientRect();
 const x0=d.sx,y0=d.sy,x1=d.over?end.left:clamp(x0+2,x,end.left);
 const y1=d.over?(end.top+end.bottom)/2:clamp(d.top,y,d.bottom);
 const dx=(x1-x0)*.6;
 d.wire.setAttribute('d',\`M\${x0-d.left} \${y0-d.top}C\${x0-d.left+dx} \${y0-d.top} \${x1-d.left-dx} \${y1-d.top} \${x1-d.left} \${y1-d.top}\`);
}
let suppressClick=false;
window.addEventListener('pointerdown',()=>{suppressClick=false},true);
g.addEventListener('click',e=>{
 if(suppressClick&&e.detail){e.stopImmediatePropagation();e.preventDefault();suppressClick=false}
},true);
g.addEventListener('pointerdown',e=>{
 if(drag||e.button!==0||!e.isPrimary)return;
 const source=e.target.closest('.jack,button.identity');
 if(!source||e.pointerType==='touch'&&!source.matches('.jack'))return;
 const wire=source.matches('.jack'),i=+(wire?source.dataset.exit:source.dataset.move);
 const targets=wire?[...g.querySelectorAll('.node')].filter(el=>el.dataset.node!==state.exit[i]):[...g.querySelectorAll('.group')].filter(el=>+el.dataset.ns!==state.ns[i]);
 if(!targets.length)return;
 const b=source.getBoundingClientRect(),r=g.getBoundingClientRect();
 drag={source,pointer:e.pointerId,kind:wire?'wire':'account',targets,i,x:e.clientX,y:e.clientY,sx:b.left+b.width/2,sy:b.top+b.height/2,top:r.top,bottom:r.bottom,left:r.left};
});
window.addEventListener('pointermove',e=>{
 const d=drag;
 if(!d||e.pointerId!==d.pointer)return;
 if(!d.started){
  if(Math.hypot(e.clientX-d.x,e.clientY-d.y)<6)return;
  if(!(e.buttons&1)||!d.source.isConnected){finishDrag();return}
  d.started=true;suppressClick=true;
  d.source.setPointerCapture(d.pointer);
  clearNotice();document.body.classList.add('dragging');
  d.targets.forEach(t=>t.classList.add('available'));
  if(d.kind==='account'){
   d.ghost=document.createElement('div');
   d.ghost.className='ghost';d.ghost.innerHTML=icon('ns')+accounts[d.i].mail;
   document.body.append(d.ghost);
  }else{
   d.wire=document.createElementNS('http://www.w3.org/2000/svg','path');
   d.wire.style.cssText='stroke:var(--violet);fill:none;stroke-width:2.8;stroke-dasharray:5 5;stroke-linecap:round';
   g.querySelector('.lineboard').append(d.wire);
  }
 }
 d.event=e;cancelAnimationFrame(dragFrame);dragFrame=requestAnimationFrame(previewDrag);
});
window.addEventListener('pointerup',e=>{
 if(drag&&e.pointerId===drag.pointer){drag.event=e;previewDrag();finishDrag(true)}
});
window.addEventListener('keydown',e=>{if(e.key==='Escape')finishDrag()});
for(const type of ['blur','pointercancel','resize','scroll'])window.addEventListener(type,()=>finishDrag(),{passive:true});

let tick;
function reflow(){
 cancelAnimationFrame(tick);
 tick=requestAnimationFrame(()=>{
  const id=g.contains(document.activeElement)?document.activeElement.id:'';
  draw();
  if(id)focus(id);
  positionMenu();
 });
}
window.addEventListener('resize',reflow);
window.addEventListener('scroll',positionMenu,{passive:true});
draw();

<\/script>
</body>
</html>
`;export{n as default};
