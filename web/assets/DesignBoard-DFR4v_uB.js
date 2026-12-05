const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/loaded-Y7QGLXJS-CtFvJkYL.js","assets/index-Bbm2FTCN.js","assets/index-DO7PQTqk.js","assets/index-CZKvtSqN.css","assets/index-C2t3r5nL.js","assets/index-Vcq4gwWv.js","assets/__vite-browser-external-DqcgxhX7.js","assets/__vite-browser-external-qcl4L7U2.css","assets/loaded-PDPQMHYR-B2qgSQ2g.js","assets/loaded-GLSVWQPW-DwwUa03F.js","assets/full-YKRCOKOB-Te0_trmM.js","assets/Render-H3USS5FU-C1t58Qzh.js","assets/chunk-ZOLLDKZQ-BcxSjzZB.js","assets/Editor-4RMHJRBF-EIrwk_XT.js"])))=>i.map(i=>d[i]);
import{dx as Np,cZ as tn,r as v,j as u,e4 as Hm,e5 as qm,e6 as Wm,e7 as Vm,b9 as gr,Z as an,aa as Zm,a4 as In,a5 as Gi,a9 as Bp,a8 as zn,ab as Um,a3 as Xr,I as Ge,a6 as tr,e8 as Gm,e9 as Ym,ea as Km,eb as Xm,ec as Jm,ed as Qm,ee as e_,ef as t_,d as rr,eg as r_,eh as n_,ei as o_,ej as i_,ek as Pu,el as Qa,bq as Mu,br as Du,bp as Tu,a7 as gn}from"./index-DO7PQTqk.js";import{d as a_,s as Ou}from"./__vite-browser-external-DqcgxhX7.js";var s_=Object.create,Bl=Object.defineProperty,l_=Object.defineProperties,c_=Object.getOwnPropertyDescriptor,u_=Object.getOwnPropertyDescriptors,$l=Object.getOwnPropertyNames,la=Object.getOwnPropertySymbols,d_=Object.getPrototypeOf,Hl=Object.prototype.hasOwnProperty,$p=Object.prototype.propertyIsEnumerable,Lu=(e,t,r)=>t in e?Bl(e,t,{enumerable:!0,configurable:!0,writable:!0,value:r}):e[t]=r,D=(e,t)=>{for(var r in t||(t={}))Hl.call(t,r)&&Lu(e,r,t[r]);if(la)for(var r of la(t))$p.call(t,r)&&Lu(e,r,t[r]);return e},B=(e,t)=>l_(e,u_(t)),Nt=(e,t)=>{var r={};for(var n in e)Hl.call(e,n)&&t.indexOf(n)<0&&(r[n]=e[n]);if(e!=null&&la)for(var n of la(e))t.indexOf(n)<0&&$p.call(e,n)&&(r[n]=e[n]);return r},p_=(e,t)=>function(){return e&&(t=(0,e[$l(e)[0]])(e=0)),t},f_=(e,t)=>function(){return t||(0,e[$l(e)[0]])((t={exports:{}}).exports,t),t.exports},h_=(e,t,r,n)=>{if(t&&typeof t=="object"||typeof t=="function")for(let o of $l(t))!Hl.call(e,o)&&o!==r&&Bl(e,o,{get:()=>t[o],enumerable:!(n=c_(t,o))||n.enumerable});return e},v_=(e,t,r)=>(r=e!=null?s_(d_(e)):{},h_(!e||!e.__esModule?Bl(r,"default",{value:e,enumerable:!0}):r,e)),Oe=(e,t,r)=>new Promise((n,o)=>{var i=l=>{try{s(r.next(l))}catch(c){o(c)}},a=l=>{try{s(r.throw(l))}catch(c){o(c)}},s=l=>l.done?n(l.value):Promise.resolve(l.value).then(i,a);s((r=r.apply(e,t)).next())}),z=p_({"../tsup-config/react-import.js"(){}});z();var Hp={RichTextEditor:"_RichTextEditor_5wzos_1","RichTextEditor--editor":"_RichTextEditor--editor_5wzos_50","RichTextEditor--disabled":"_RichTextEditor--disabled_5wzos_123","RichTextEditor--isActive":"_RichTextEditor--isActive_5wzos_159","RichTextEditor-menu":"_RichTextEditor-menu_5wzos_165"},es,Ru;function g_(){if(Ru)return es;Ru=1,es=r,r.flatten=r,r.unflatten=n;function e(o){return o&&o.constructor&&typeof o.constructor.isBuffer=="function"&&o.constructor.isBuffer(o)}function t(o){return o}function r(o,i){i=i||{};const a=i.delimiter||".",s=i.maxDepth,l=i.transformKey||t,c={};function d(p,f,g){g=g||1,Object.keys(p).forEach(function(h){const _=p[h],y=i.safe&&Array.isArray(_),S=Object.prototype.toString.call(_),I=e(_),m=S==="[object Object]"||S==="[object Array]",b=f?f+a+l(h):l(h);if(!y&&!I&&m&&Object.keys(_).length&&(!i.maxDepth||g<s))return d(_,b,g+1);c[b]=_})}return d(o),c}function n(o,i){i=i||{};const a=i.delimiter||".",s=i.overwrite||!1,l=i.transformKey||t,c={};if(e(o)||Object.prototype.toString.call(o)!=="[object Object]")return o;function p(h){const _=Number(h);return isNaN(_)||h.indexOf(".")!==-1||i.object?h:_}function f(h,_,y){return Object.keys(y).reduce(function(S,I){return S[h+a+I]=y[I],S},_)}function g(h){const _=Object.prototype.toString.call(h),y=_==="[object Array]",S=_==="[object Object]";if(h){if(y)return!h.length;if(S)return!Object.keys(h).length}else return!0}return o=Object.keys(o).reduce(function(h,_){const y=Object.prototype.toString.call(o[_]);return!(y==="[object Object]"||y==="[object Array]")||g(o[_])?(h[_]=o[_],h):f(_,h,r(o[_],i))},{}),Object.keys(o).forEach(function(h){const _=h.split(a).map(l);let y=p(_.shift()),S=p(_[0]),I=c;for(;S!==void 0;){if(y==="__proto__")return;const m=Object.prototype.toString.call(I[y]),b=m==="[object Object]"||m==="[object Array]";if(!s&&!b&&typeof I[y]<"u")return;(s&&!b||!s&&I[y]==null)&&(I[y]=typeof S=="number"&&!i.object?[]:{}),I=I[y],_.length>0&&(y=p(_.shift()),S=p(_[0]))}I[y]=n(o[h],i)}),c}return es}var m_=g_();const __=Np(m_);z();z();z();var qp=(e,t)=>Object.keys(t).reduce((r,n)=>t[n].type==="slot"?D({[n]:[]},r):r,e),ql=e=>!!e&&typeof e.then=="function",Fu=e=>e.reduce((t,r)=>D(D({},t),r),{}),Os=e=>e.some(ql),Wp=({value:e,fields:t,mappers:r,propKey:n="",propPath:o="",id:i="",config:a,recurseSlots:s=!1})=>{var l,c,d,p;const f=(l=t[n])==null?void 0:l.type,g=r[f];if(g&&f==="slot"){const h=e||[],_=s?h.map(y=>{if(!a.components[y.type])throw new Error(`Could not find component config for ${y.type}`);return sn(y,r,a,s)}):h;return Os(_)?Promise.all(_):g({value:_,parentId:i,propName:o,field:t[n],propPath:o})}else if(g&&t[n])return g({value:e,parentId:i,propName:n,field:t[n],propPath:o});if(e&&typeof e=="object")if(Array.isArray(e)){const h=((c=t[n])==null?void 0:c.type)==="array"?t[n].arrayFields:null;if(!h)return e;const _=e.map((y,S)=>!y||typeof y!="object"||Array.isArray(y)||"$$typeof"in y?y:Ls({value:y,fields:h,mappers:r,getPropPath:I=>`${o}[${S}].${I}`,ownedFields:!1,id:i,config:a,recurseSlots:s}));return Os(_)?Promise.all(_):_}else{if("$$typeof"in e)return e;{const h=((d=t[n])==null?void 0:d.type)==="object"?t[n].objectFields:t;return Ls({value:e,fields:h,mappers:r,id:i,getPropPath:_=>`${o}.${_}`,config:a,recurseSlots:s,ownedFields:((p=t[n])==null?void 0:p.type)==="object"})}}return e},Ls=({value:e,fields:t,mappers:r,id:n,getPropPath:o,config:i,recurseSlots:a,ownedFields:s,keysToWalk:l})=>{const c=l??Object.keys(e);if(!l&&s)for(const p in t){const f=t[p].type;f!=="slot"&&r[f]&&!(p in e)&&c.push(p)}const d=c.map(p=>{const f={value:e[p],fields:t,mappers:r,propKey:p,propPath:o(p),id:n,config:i,recurseSlots:a},g=Wp(f);return ql(g)?g.then(h=>({[p]:h})):{[p]:g}},{});return Os(d)?Promise.all(d).then(Fu):Fu(d)};function sn(e,t,r,n=!1,o=!0,i){var a,s,l,c,d;const p="type"in e?e.type:"root",f=p==="root"?r.root:(a=r.components)==null?void 0:a[p],g=Ls({value:o?qp((s=e.props)!=null?s:{},(l=f==null?void 0:f.fields)!=null?l:{}):e.props,fields:(c=f==null?void 0:f.fields)!=null?c:{},mappers:t,id:e.props&&(d=e.props.id)!=null?d:"root",getPropPath:h=>h,config:r,recurseSlots:n,ownedFields:!0,keysToWalk:i});return ql(g)?g.then(h=>B(D({},e),{props:h})):B(D({},e),{props:g})}function Vp(e,t,r){var n,o;const i=c=>sn(c,{slot:({value:d,parentId:p,propName:f})=>{var g;const h=d;return(g=r(h,{parentId:p,propName:f}))!=null?g:h}},t,!0);if("props"in e)return i(e);const a=e,s=(n=a.zones)!=null?n:{},l=a.content.map(i);return{root:i(a.root),content:(o=r(l,{parentId:"root",propName:"default-zone"}))!=null?o:l,zones:Object.keys(s).reduce((c,d)=>B(D({},c),{[d]:s[d].map(i)}),{})}}z();var nn="root",Rs="default-zone",st=`${nn}:${Rs}`;z();z();var b_=(e,t)=>sn(e,{slot:()=>null},t),{flatten:y_,unflatten:x_}=__,k_=e=>e!=null&&Object.prototype.toString.call(e)==="[object Object]",Zp="__puck_[]",Up="__puck_{}";function w_(e={}){const t={};for(const r in e){if(!Object.prototype.hasOwnProperty.call(e,r))continue;const n=e[r];Array.isArray(n)&&n.length===0?t[r]=Zp:k_(n)&&Object.keys(n).length===0?t[r]=Up:t[r]=n}return t}function S_(e={}){const t={};for(const r in e){if(!Object.prototype.hasOwnProperty.call(e,r))continue;const n=e[r];n===Zp?t[r]=[]:n===Up?t[r]={}:t[r]=n}return t}var I_=(e,t)=>B(D({},e),{props:w_(y_(b_(e,t).props))}),Gp=e=>{const t=x_(S_(e.props));return B(D({},e),{props:t})};z();var Yn=e=>"type"in e?e:B(D({},e),{props:B(D({},e.props),{id:"root"}),type:"root"});z();z();z();var z_=e=>e?e&&e.indexOf(":")>-1?e.split(":"):[st,e]:[];function E_(e,t,r,n=[]){Object.entries(t.zones||{}).forEach(([o,i])=>{const[a]=z_(o);a===e.props.id&&r(n,o,i)})}function zt(e,t,r=o=>o,n=o=>o){var o;let i={};const a={},s={},l=(m,b,E,x,A)=>{var w;const[j]=b.split(":"),k=((w=r(E,b,x))!=null?w:E)||[],[P,M]=b.split(":"),R=`${A||j}:${M}`,$=k.map((N,F)=>d(N,[...m,R],F));return a[R]={contentIds:$.map(N=>N.props.id),type:x},[R,$]},c=(m,b,E)=>{E_(m,e.data,(x,A,w)=>{const[j,k]=l(x,A,w,"dropzone",b);i[j]=k},E)},d=(m,b,E)=>{const x=n(m,b,E);if(!x)return m;const A=x.props.id,w=B(D({},sn(x,{slot:({value:$,parentId:N,propPath:F})=>{const H=$,q=`${N}:${F}`,[G,Z]=l(b,q,H,"slot",N);return Z}},t).props),{id:A});c(m,A,b);const j=B(D({},x),{props:w}),k=b[b.length-1],[P,M]=k?k.split(":"):[null,""];s[A]={data:j,flatData:I_(j,t),path:b,parentId:P,zone:M};const R=B(D({},j),{props:D({},j.props)});return w.id==="root"&&(delete R.type,delete R.props.id),R},p=e.data.zones||{},[f,g]=l([],st,e.data.content,"root"),h=g,_=Object.keys(i);Object.keys(p||{}).forEach(m=>{const[b]=m.split(":");if(_.includes(m))return;const[E,x]=l([st],m,p[m],"dropzone",b);i[m]=x},i);let y=Yn({props:D({},(o=e.data.root.props)!=null?o:e.data.root)});e.data.root.readOnly&&(y.readOnly=e.data.root.readOnly);const S=d(y,[],-1),I=D(D({},e.data.root),S);return B(D({},e),{data:{root:I,content:h,zones:D(D({},e.data.zones),i)},indexes:{nodes:D(D({},e.indexes.nodes),s),zones:D(D({},e.indexes.zones),a)}})}z();var Yp=(e,t)=>{if(t===st)return e;const r=B(D({},e),{zones:e.zones?D({},e.zones):{}});return r.zones[t]=r.zones[t]||[],r};z();z();var C_=(e,t,r)=>{if(typeof t.state=="object"){const n=D(D({},e),t.state);return t.state.indexes?n:(console.warn("`set` is expensive and may cause unnecessary re-renders. Consider using a more atomic action instead."),zt(n,r.config))}return D(D({},e),t.state(e))};z();z();var Vo=(e,t,r)=>{const n=Array.from(e||[]);return n.splice(t,0,r),n};z();z();z();var j_=new Uint8Array(16);function A_(){return crypto.getRandomValues(j_)}z();var et=[];for(let e=0;e<256;++e)et.push((e+256).toString(16).slice(1));function P_(e,t=0){return(et[e[t+0]]+et[e[t+1]]+et[e[t+2]]+et[e[t+3]]+"-"+et[e[t+4]]+et[e[t+5]]+"-"+et[e[t+6]]+et[e[t+7]]+"-"+et[e[t+8]]+et[e[t+9]]+"-"+et[e[t+10]]+et[e[t+11]]+et[e[t+12]]+et[e[t+13]]+et[e[t+14]]+et[e[t+15]]).toLowerCase()}function M_(e,t,r){return!t&&!e&&crypto.randomUUID?crypto.randomUUID():D_(e,t,r)}function D_(e,t,r){var n,o,i;e=e||{};const a=(i=(o=e.random)!=null?o:(n=e.rng)==null?void 0:n.call(e))!=null?i:A_();if(a.length<16)throw new Error("Random bytes length must be >= 16");if(a[6]=a[6]&15|64,a[8]=a[8]&63|128,t){if(r=r||0,r<0||r+16>t.length)throw new RangeError(`UUID byte range ${r}:${r+15} is out of buffer bounds`);for(let s=0;s<16;++s)t[r+s]=a[s];return t}return P_(a)}var Nu=M_,kt=e=>e?`${e}-${Nu()}`:Nu();z();var Zo=(e,t)=>{const[r]=e.split(":"),n=t.indexes.nodes[r];return((n==null?void 0:n.path)||[]).map(o=>o.split(":")[0])};z();var Wl=(e,t,r=!1)=>{const n=kt(e.type);return Vp(B(D({},e),{props:r?B(D({},e.props),{id:n}):D({},e.props)}),t,o=>o.map(i=>{const a=kt(i.type);return B(D({},i),{props:r?B(D({},i.props),{id:a}):D({id:a},i.props)})}))};function Kp(e,t,r){const n=t.id||kt(t.componentType),o=Wl({type:t.componentType,props:B(D({},r.config.components[t.componentType].defaultProps||{}),{id:n})},r.config),[i]=t.destinationZone.split(":"),a=Zo(t.destinationZone,e);return zt(e,r.config,(s,l)=>l===t.destinationZone?Vo(s||[],t.destinationIndex,o):s,(s,l)=>s.props.id===n||s.props.id===i||a.includes(s.props.id)||l.includes(t.destinationZone)?s:null)}z();var T_=(e,t,r)=>{const[n]=t.destinationZone.split(":"),o=Zo(t.destinationZone,e),i=e.indexes.zones[t.destinationZone].contentIds[t.destinationIndex];if(i!==t.data.props.id)throw new Error(`Can't change the id during a replace action. Please us "remove" and "insert" to define a new node.`);const s=[],l=Vp(t.data,r.config,(d,p)=>(s.push(`${p.parentId}:${p.propName}`),d.map(f=>{const g=kt(f.type);return B(D({},f),{props:D({id:g},f.props)})}))),c=B(D({},e),{ui:D(D({},e.ui),t.ui)});return Object.keys(e.indexes.zones).forEach(d=>{d.split(":")[0]===i&&(s.includes(d)||delete c.indexes.zones[d])}),zt(c,r.config,(d,p)=>{const f=[...d];return p===t.destinationZone&&(f[t.destinationIndex]=l),f},(d,p)=>{const f=p.map(g=>g.split(":")[0]);return d.props.id===l.props.id?l:d.props.id===n||o.indexOf(d.props.id)>-1||f.indexOf(l.props.id)>-1?d:null})};z();var O_=(e,t,r)=>zt(e,r.config,n=>n,n=>n.props.id==="root"?B(D({},n),{props:D(D({},n.props),t.root.props),readOnly:t.root.readOnly}):n);z();z();function ut(e,t){var r,n;const o=(r=t.indexes.zones)==null?void 0:r[e.zone||st];return o?(n=t.indexes.nodes[o.contentIds[e.index]])==null?void 0:n.data:void 0}function L_(e,t,r){const n=ut({index:t.sourceIndex,zone:t.sourceZone},e),o=Zo(t.sourceZone,e),i=B(D({},n),{props:B(D({},n.props),{id:kt(n.type)})}),a=zt(e,r.config,(s,l)=>l===t.sourceZone?Vo(s,t.sourceIndex+1,n):s,(s,l,c)=>{const d=l[l.length-1];if(l.map(g=>g.split(":")[0]).indexOf(i.props.id)>-1)return B(D({},s),{props:B(D({},s.props),{id:kt(s.type)})});if(d===t.sourceZone&&c===t.sourceIndex+1)return i;const[f]=t.sourceZone.split(":");return f===s.props.id||o.indexOf(s.props.id)>-1?s:null});return B(D({},a),{ui:B(D({},a.ui),{itemSelector:{index:t.sourceIndex+1,zone:t.sourceZone}})})}z();z();z();var Fs=(e,t)=>{const r=Array.from(e);return r.splice(t,1),r},Xp=(e,t,r)=>{if(t.sourceZone===t.destinationZone&&t.sourceIndex===t.destinationIndex)return e;const n=ut({zone:t.sourceZone,index:t.sourceIndex},e);if(!n)return e;const o=Zo(t.sourceZone,e),i=Zo(t.destinationZone,e);return zt(e,r.config,(a,s)=>s===t.sourceZone&&s===t.destinationZone?Vo(Fs(a,t.sourceIndex),t.destinationIndex,n):s===t.sourceZone?Fs(a,t.sourceIndex):s===t.destinationZone?Vo(a,t.destinationIndex,n):a,(a,s)=>{const[l]=t.sourceZone.split(":"),[c]=t.destinationZone.split(":"),d=a.props.id;return l===d||c===d||n.props.id===d||o.indexOf(d)>-1||i.indexOf(d)>-1||s.includes(t.destinationZone)?a:null})},R_=(e,t,r)=>Xp(e,{sourceIndex:t.sourceIndex,sourceZone:t.destinationZone,destinationIndex:t.destinationIndex,destinationZone:t.destinationZone},r);z();var F_=(e,t,r)=>{const n=ut({index:t.index,zone:t.zone},e),o=new Set([n.props.id]);Object.entries(e.indexes.nodes).forEach(([s,l])=>{l.path.map(d=>d.split(":")[0]).includes(n.props.id)&&o.add(s)});const i=zt(e,r.config,(s,l)=>l===t.zone?Fs(s,t.index):s);Object.keys(i.data.zones||{}).forEach(s=>{const l=s.split(":")[0];o.has(l)&&i.data.zones&&delete i.data.zones[s]}),Object.keys(i.indexes.zones).forEach(s=>{const l=s.split(":")[0];o.has(l)&&delete i.indexes.zones[s]});const a=D({},i.ui.itemExpanded);return o.forEach(s=>{delete i.indexes.nodes[s],delete a[s]}),i.ui=B(D({},i.ui),{itemExpanded:a}),i};z();var Yi={};function N_(e,t){return Yi[t.zone]?B(D({},e),{data:B(D({},e.data),{zones:B(D({},e.data.zones),{[t.zone]:Yi[t.zone]})}),indexes:B(D({},e.indexes),{zones:B(D({},e.indexes.zones),{[t.zone]:B(D({},e.indexes.zones[t.zone]),{contentIds:Yi[t.zone].map(r=>r.props.id),type:"dropzone"})})})}):B(D({},e),{data:Yp(e.data,t.zone)})}function B_(e,t){const r=D({},e.data.zones||{}),n=D({},e.indexes.zones||{});return r[t.zone]&&(Yi[t.zone]=r[t.zone],delete r[t.zone]),delete n[t.zone],B(D({},e),{data:B(D({},e.data),{zones:r}),indexes:B(D({},e.indexes),{zones:n})})}z();var $_=(e,t,r)=>typeof t.data=="object"?(console.warn("`setData` is expensive and may cause unnecessary re-renders. Consider using a more atomic action instead."),zt(B(D({},e),{data:D(D({},e.data),t.data)}),r.config)):zt(B(D({},e),{data:D(D({},e.data),t.data(e.data))}),r.config);z();var H_=(e,t)=>{var r,n;const o=t.itemSelector;if(!o)return t;const i=ut(o,e);if(!i)return t;const s=((n=(r=e.indexes.nodes[i.props.id])==null?void 0:r.path)!=null?n:[]).map(c=>c.split(":")[0]).filter(c=>{var d,p;return c&&c!==nn&&!((d=e.ui.itemExpanded)!=null&&d[c])&&!((p=t.itemExpanded)!=null&&p[c])});if(s.length===0)return t;const l=D(D({},e.ui.itemExpanded),t.itemExpanded);return s.forEach(c=>{l[c]=!0}),B(D({},t),{itemExpanded:l})},q_=(e,t)=>{const r=typeof t.ui=="object"?t.ui:t.ui(e.ui);return B(D({},e),{ui:D(D({},e.ui),H_(e,r))})};z();var Uo=e=>{const{data:t,ui:r}=e;return{data:t,ui:r}};z();function W_(e,t,r){return(n,o)=>{const i=e(n,o),a=!["registerZone","unregisterZone","setData","setUi","set"].includes(o.type);return(typeof o.recordHistory<"u"?o.recordHistory:a)&&t&&t(i),r==null||r(o,Uo(i),Uo(n)),i}}function Bu({record:e,onAction:t,appStore:r}){return W_((n,o)=>o.type==="set"?C_(n,o,r):o.type==="insert"?Kp(n,o,r):o.type==="replace"?T_(n,o,r):o.type==="replaceRoot"?O_(n,o,r):o.type==="duplicate"?L_(n,o,r):o.type==="reorder"?R_(n,o,r):o.type==="move"?Xp(n,o,r):o.type==="remove"?F_(n,o,r):o.type==="registerZone"?N_(n,o):o.type==="unregisterZone"?B_(n,o):o.type==="setData"?$_(n,o,r):o.type==="setUi"?q_(n,o):n,e,t)}var V_=Object.getOwnPropertyNames,Z_=Object.getOwnPropertySymbols,U_=Object.prototype.hasOwnProperty;function $u(e,t){return function(n,o,i){return e(n,o,i)&&t(n,o,i)}}function zi(e){return function(r,n,o){if(!r||!n||typeof r!="object"||typeof n!="object")return e(r,n,o);var i=o.cache,a=i.get(r),s=i.get(n);if(a&&s)return a===n&&s===r;i.set(r,n),i.set(n,r);var l=e(r,n,o);return i.delete(r),i.delete(n),l}}function Hu(e){return V_(e).concat(Z_(e))}var G_=Object.hasOwn||(function(e,t){return U_.call(e,t)});function ln(e,t){return e===t||!e&&!t&&e!==e&&t!==t}var Y_="__v",K_="__o",X_="_owner",qu=Object.getOwnPropertyDescriptor,Wu=Object.keys;function J_(e,t,r){var n=e.length;if(t.length!==n)return!1;for(;n-- >0;)if(!r.equals(e[n],t[n],n,n,e,t,r))return!1;return!0}function Q_(e,t){return ln(e.getTime(),t.getTime())}function eb(e,t){return e.name===t.name&&e.message===t.message&&e.cause===t.cause&&e.stack===t.stack}function tb(e,t){return e===t}function Vu(e,t,r){var n=e.size;if(n!==t.size)return!1;if(!n)return!0;for(var o=new Array(n),i=e.entries(),a,s,l=0;(a=i.next())&&!a.done;){for(var c=t.entries(),d=!1,p=0;(s=c.next())&&!s.done;){if(o[p]){p++;continue}var f=a.value,g=s.value;if(r.equals(f[0],g[0],l,p,e,t,r)&&r.equals(f[1],g[1],f[0],g[0],e,t,r)){d=o[p]=!0;break}p++}if(!d)return!1;l++}return!0}var rb=ln;function nb(e,t,r){var n=Wu(e),o=n.length;if(Wu(t).length!==o)return!1;for(;o-- >0;)if(!Jp(e,t,r,n[o]))return!1;return!0}function fo(e,t,r){var n=Hu(e),o=n.length;if(Hu(t).length!==o)return!1;for(var i,a,s;o-- >0;)if(i=n[o],!Jp(e,t,r,i)||(a=qu(e,i),s=qu(t,i),(a||s)&&(!a||!s||a.configurable!==s.configurable||a.enumerable!==s.enumerable||a.writable!==s.writable)))return!1;return!0}function ob(e,t){return ln(e.valueOf(),t.valueOf())}function ib(e,t){return e.source===t.source&&e.flags===t.flags}function Zu(e,t,r){var n=e.size;if(n!==t.size)return!1;if(!n)return!0;for(var o=new Array(n),i=e.values(),a,s;(a=i.next())&&!a.done;){for(var l=t.values(),c=!1,d=0;(s=l.next())&&!s.done;){if(!o[d]&&r.equals(a.value,s.value,a.value,s.value,e,t,r)){c=o[d]=!0;break}d++}if(!c)return!1}return!0}function ab(e,t){var r=e.length;if(t.length!==r)return!1;for(;r-- >0;)if(e[r]!==t[r])return!1;return!0}function sb(e,t){return e.hostname===t.hostname&&e.pathname===t.pathname&&e.protocol===t.protocol&&e.port===t.port&&e.hash===t.hash&&e.username===t.username&&e.password===t.password}function Jp(e,t,r,n){return(n===X_||n===K_||n===Y_)&&(e.$$typeof||t.$$typeof)?!0:G_(t,n)&&r.equals(e[n],t[n],n,n,e,t,r)}var lb="[object Arguments]",cb="[object Boolean]",ub="[object Date]",db="[object Error]",pb="[object Map]",fb="[object Number]",hb="[object Object]",vb="[object RegExp]",gb="[object Set]",mb="[object String]",_b="[object URL]",bb=Array.isArray,Uu=typeof ArrayBuffer=="function"&&ArrayBuffer.isView?ArrayBuffer.isView:null,Gu=Object.assign,yb=Object.prototype.toString.call.bind(Object.prototype.toString);function xb(e){var t=e.areArraysEqual,r=e.areDatesEqual,n=e.areErrorsEqual,o=e.areFunctionsEqual,i=e.areMapsEqual,a=e.areNumbersEqual,s=e.areObjectsEqual,l=e.arePrimitiveWrappersEqual,c=e.areRegExpsEqual,d=e.areSetsEqual,p=e.areTypedArraysEqual,f=e.areUrlsEqual;return function(h,_,y){if(h===_)return!0;if(h==null||_==null)return!1;var S=typeof h;if(S!==typeof _)return!1;if(S!=="object")return S==="number"?a(h,_,y):S==="function"?o(h,_,y):!1;var I=h.constructor;if(I!==_.constructor)return!1;if(I===Object)return s(h,_,y);if(bb(h))return t(h,_,y);if(Uu!=null&&Uu(h))return p(h,_,y);if(I===Date)return r(h,_,y);if(I===RegExp)return c(h,_,y);if(I===Map)return i(h,_,y);if(I===Set)return d(h,_,y);var m=yb(h);return m===ub?r(h,_,y):m===vb?c(h,_,y):m===pb?i(h,_,y):m===gb?d(h,_,y):m===hb?typeof h.then!="function"&&typeof _.then!="function"&&s(h,_,y):m===_b?f(h,_,y):m===db?n(h,_,y):m===lb?s(h,_,y):m===cb||m===fb||m===mb?l(h,_,y):!1}}function kb(e){var t=e.circular,r=e.createCustomConfig,n=e.strict,o={areArraysEqual:n?fo:J_,areDatesEqual:Q_,areErrorsEqual:eb,areFunctionsEqual:tb,areMapsEqual:n?$u(Vu,fo):Vu,areNumbersEqual:rb,areObjectsEqual:n?fo:nb,arePrimitiveWrappersEqual:ob,areRegExpsEqual:ib,areSetsEqual:n?$u(Zu,fo):Zu,areTypedArraysEqual:n?fo:ab,areUrlsEqual:sb};if(r&&(o=Gu({},o,r(o))),t){var i=zi(o.areArraysEqual),a=zi(o.areMapsEqual),s=zi(o.areObjectsEqual),l=zi(o.areSetsEqual);o=Gu({},o,{areArraysEqual:i,areMapsEqual:a,areObjectsEqual:s,areSetsEqual:l})}return o}function wb(e){return function(t,r,n,o,i,a,s){return e(t,r,s)}}function Sb(e){var t=e.circular,r=e.comparator,n=e.createState,o=e.equals,i=e.strict;if(n)return function(l,c){var d=n(),p=d.cache,f=p===void 0?t?new WeakMap:void 0:p,g=d.meta;return r(l,c,{cache:f,equals:o,meta:g,strict:i})};if(t)return function(l,c){return r(l,c,{cache:new WeakMap,equals:o,meta:void 0,strict:i})};var a={cache:void 0,equals:o,meta:void 0,strict:i};return function(l,c){return r(l,c,a)}}var Go=Fr();Fr({strict:!0});Fr({circular:!0});Fr({circular:!0,strict:!0});Fr({createInternalComparator:function(){return ln}});Fr({strict:!0,createInternalComparator:function(){return ln}});Fr({circular:!0,createInternalComparator:function(){return ln}});Fr({circular:!0,createInternalComparator:function(){return ln},strict:!0});function Fr(e){e===void 0&&(e={});var t=e.circular,r=t===void 0?!1:t,n=e.createInternalComparator,o=e.createState,i=e.strict,a=i===void 0?!1:i,s=kb(e),l=xb(s),c=n?n(l):wb(l);return Sb({circular:r,comparator:l,createState:o,equals:c,strict:a})}z();var Yo=[{width:360,height:"auto",icon:"Smartphone",label:"Small"},{width:768,height:"auto",icon:"Tablet",label:"Medium"},{width:1280,height:"auto",icon:"Monitor",label:"Large"},{width:"100%",height:"auto",icon:"FullWidth",label:"Full-width"}];z();z();var Vl=(e,t)=>e?Object.keys(e.props||{}).reduce((r,n)=>{const o=(e==null?void 0:e.props)||{},i=(t==null?void 0:t.props)||{};return B(D({},r),{[n]:!Go(i[n],o[n])})},{}):{},Ib={lastChange:{}},Qp=(e,t,...r)=>Oe(null,[e,t,...r],function*(n,o,i={},a,s,l="replace",c=null,d={props:{}},p=Ib,f){const g="type"in n&&n.type!=="root"?o.components[n.type]:o.root,h=D({},n),_=(g==null?void 0:g.resolveData)&&n.props,y="id"in n.props?n.props.id:"root";if(_){const{item:m=null,resolved:b={},parentId:E=null}=p.lastChange[y]||{},A=!(E===null)&&(c==null?void 0:c.props.id)!==E,w=n&&!Go(n,m);if(l==="move"&&!A||l!=="move"&&l!=="force"&&!w)return{node:b,didChange:!1};const k=Vl(n,m);a&&a(n);const{props:P,readOnly:M={}}=yield g.resolveData(n,{changed:k,lastData:m,metadata:D(D({},i),g.metadata),trigger:l,parent:c,root:d});h.props=D(D({},n.props),P),Object.keys(M).length&&(h.readOnly=M)}const S=Yn(h);let I=yield sn(h,{slot:m=>Oe(null,[m],function*({value:b}){const E=b;return yield Promise.all(E.map(x=>Oe(null,null,function*(){return f?f(x,S):(yield Qp(x,o,i,a,s,l,S,d,p)).node})))})},o);return _&&s&&s(h),p.lastChange[y]={item:n,resolved:I,parentId:c==null?void 0:c.props.id},{node:I,didChange:!Go(n,I)}});z();var Ns={data:{content:[],root:{},zones:{}},ui:{leftSideBarVisible:!0,rightSideBarVisible:!0,arrayState:{},itemSelector:null,componentList:{},isDragging:!1,itemExpanded:{},previewMode:"edit",viewports:{current:{width:Yo[0].width,height:Yo[0].height||"auto"},options:[],controlsVisible:!0},expandedFieldGroups:{},field:{focus:null},plugin:{current:null}},indexes:{nodes:{},zones:{}}},zb=f_({"../../node_modules/.pnpm/classnames@2.5.1/node_modules/classnames/index.js"(e,t){z(),(function(){var r={}.hasOwnProperty;function n(){for(var a="",s=0;s<arguments.length;s++){var l=arguments[s];l&&(a=i(a,o(l)))}return a}function o(a){if(typeof a=="string"||typeof a=="number")return a;if(typeof a!="object")return"";if(Array.isArray(a))return n.apply(null,a);if(a.toString!==Object.prototype.toString&&!a.toString.toString().includes("[native code]"))return a.toString();var s="";for(var l in a)r.call(a,l)&&a[l]&&(s=i(s,l));return s}function i(a,s){return s?a?a+" "+s:a+s:a}typeof t<"u"&&t.exports?(n.default=n,t.exports=n):typeof define=="function"&&typeof define.amd=="object"&&define.amd?define("classnames",[],function(){return n}):window.classNames=n})()}});z();var Eb=v_(zb()),Cb=(e,t,r={baseClass:""})=>(n={})=>{if(typeof n=="string"){const o=n;return t[`${e}-${o}`]&&r.baseClass+t[`${e}-${o}`]||""}else if(typeof n=="object"){const o=n,i={};for(let s in o)i[t[`${e}--${s}`]]=o[s];const a=t[e];return r.baseClass+(0,Eb.default)(D({[a]:!!a},i))}else return r.baseClass+t[e]||""},re=Cb;/*! Bundled license information:

classnames/index.js:
  (*!
  	Copyright (c) 2018 Jed Watson.
  	Licensed under the MIT License (MIT), see
  	http://jedwatson.github.io/classnames
  *)
*/const Yu=e=>{let t;const r=new Set,n=(c,d)=>{const p=typeof c=="function"?c(t):c;if(!Object.is(p,t)){const f=t;t=d??(typeof p!="object"||p===null)?p:Object.assign({},t,p),r.forEach(g=>g(t,f))}},o=()=>t,s={setState:n,getState:o,getInitialState:()=>l,subscribe:c=>(r.add(c),()=>r.delete(c))},l=t=e(n,o,s);return s},Nr=(e=>e?Yu(e):Yu),jb=e=>e;function ci(e,t=jb){const r=tn.useSyncExternalStore(e.subscribe,tn.useCallback(()=>t(e.getState()),[e,t]),()=>t(e.getInitialState()));return tn.useDebugValue(r),r}const Ku=e=>{const t=Nr(e),r=n=>ci(t,n);return Object.assign(r,t),r},ef=(e=>e?Ku(e):Ku),Ab=e=>(t,r,n)=>{const o=n.subscribe;return n.subscribe=((a,s,l)=>{let c=a;if(s){const d=(l==null?void 0:l.equalityFn)||Object.is;let p=a(n.getState());c=f=>{const g=a(f);if(!d(p,g)){const h=p;s(p=g,h)}},l!=null&&l.fireImmediately&&s(p,p)}return o(c)}),e(t,r,n)},Zl=Ab;z();z();z();var Pb=e=>e.replace(/([a-z0-9])([A-Z])/g,"$1-$2").toLowerCase(),tf=(...e)=>e.filter((t,r,n)=>!!t&&t.trim()!==""&&n.indexOf(t)===r).join(" ").trim();z();z();var Mb={xmlns:"http://www.w3.org/2000/svg",width:24,height:24,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:2,strokeLinecap:"round",strokeLinejoin:"round"},Db=v.forwardRef((e,t)=>{var r=e,{color:n="currentColor",size:o=24,strokeWidth:i=2,absoluteStrokeWidth:a,className:s="",children:l,iconNode:c}=r,d=Nt(r,["color","size","strokeWidth","absoluteStrokeWidth","className","children","iconNode"]);return v.createElement("svg",D(B(D({ref:t},Mb),{width:o,height:o,stroke:n,strokeWidth:a?Number(i)*24/Number(o):i,className:tf("lucide",s)}),d),[...c.map(([p,f])=>v.createElement(p,f)),...Array.isArray(l)?l:[l]])}),ie=(e,t)=>{const r=v.forwardRef((n,o)=>{var i=n,{className:a}=i,s=Nt(i,["className"]);return v.createElement(Db,D({ref:o,iconNode:t,className:tf(`lucide-${Pb(e)}`,a)},s))});return r.displayName=`${e}`,r},Ul=ie("AlignLeft",[["path",{d:"M15 12H3",key:"6jk70r"}],["path",{d:"M17 18H3",key:"1amg6g"}],["path",{d:"M21 6H3",key:"1jwq7v"}]]);z();var Tb=ie("Heading",[["path",{d:"M6 12h12",key:"8npq4p"}],["path",{d:"M6 20V4",key:"1w1bmo"}],["path",{d:"M18 20V4",key:"o2hl4u"}]]);z();var Ma=ie("List",[["path",{d:"M3 12h.01",key:"nlz23k"}],["path",{d:"M3 18h.01",key:"1tta3j"}],["path",{d:"M3 6h.01",key:"1rqtza"}],["path",{d:"M8 12h13",key:"1za7za"}],["path",{d:"M8 18h13",key:"1lx6n3"}],["path",{d:"M8 6h13",key:"ik3vkj"}]]);z();z();var rf=ie("AlignCenter",[["path",{d:"M17 12H7",key:"16if0g"}],["path",{d:"M19 18H5",key:"18s9l3"}],["path",{d:"M21 6H3",key:"1jwq7v"}]]);z();var nf=ie("AlignJustify",[["path",{d:"M3 12h18",key:"1i2n21"}],["path",{d:"M3 18h18",key:"1h113x"}],["path",{d:"M3 6h18",key:"d0wm0j"}]]);z();var of=ie("AlignRight",[["path",{d:"M21 12H9",key:"dn1m92"}],["path",{d:"M21 18H7",key:"1ygte8"}],["path",{d:"M21 6H3",key:"1jwq7v"}]]);z();var Ob=ie("Bold",[["path",{d:"M6 12h9a4 4 0 0 1 0 8H7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h7a4 4 0 0 1 0 8",key:"mg9rjx"}]]);z();var Bn=ie("ChevronDown",[["path",{d:"m6 9 6 6 6-6",key:"qrunsl"}]]);z();var af=ie("ChevronRight",[["path",{d:"m9 18 6-6-6-6",key:"mthhwq"}]]);z();var sf=ie("ChevronUp",[["path",{d:"m18 15-6-6-6 6",key:"153udz"}]]);z();var Lb=ie("ChevronsDownUp",[["path",{d:"m7 20 5-5 5 5",key:"13a0gw"}],["path",{d:"m7 4 5 5 5-5",key:"1kwcof"}]]);z();var Rb=ie("CircleCheckBig",[["path",{d:"M21.801 10A10 10 0 1 1 17 3.335",key:"yps3ct"}],["path",{d:"m9 11 3 3L22 4",key:"1pflzl"}]]);z();var Fb=ie("Code",[["polyline",{points:"16 18 22 12 16 6",key:"z7tu5w"}],["polyline",{points:"8 6 2 12 8 18",key:"1eg1df"}]]);z();var Gl=ie("Copy",[["rect",{width:"14",height:"14",x:"8",y:"8",rx:"2",ry:"2",key:"17jyea"}],["path",{d:"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",key:"zix9uf"}]]);z();var Nb=ie("CornerLeftUp",[["polyline",{points:"14 9 9 4 4 9",key:"m9oyvo"}],["path",{d:"M20 20h-7a4 4 0 0 1-4-4V4",key:"1blwi3"}]]);z();var Bb=ie("EllipsisVertical",[["circle",{cx:"12",cy:"12",r:"1",key:"41hilf"}],["circle",{cx:"12",cy:"5",r:"1",key:"gxeob9"}],["circle",{cx:"12",cy:"19",r:"1",key:"lyex9k"}]]);z();var $b=ie("Expand",[["path",{d:"m21 21-6-6m6 6v-4.8m0 4.8h-4.8",key:"1c15vz"}],["path",{d:"M3 16.2V21m0 0h4.8M3 21l6-6",key:"1fsnz2"}],["path",{d:"M21 7.8V3m0 0h-4.8M21 3l-6 6",key:"hawz9i"}],["path",{d:"M3 7.8V3m0 0h4.8M3 3l6 6",key:"u9ee12"}]]);z();var Xu=ie("Globe",[["circle",{cx:"12",cy:"12",r:"10",key:"1mglay"}],["path",{d:"M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20",key:"13o1zl"}],["path",{d:"M2 12h20",key:"9i4pu4"}]]);z();var Hb=ie("GripVertical",[["circle",{cx:"9",cy:"12",r:"1",key:"1vctgf"}],["circle",{cx:"9",cy:"5",r:"1",key:"hp0tcf"}],["circle",{cx:"9",cy:"19",r:"1",key:"fkjjf6"}],["circle",{cx:"15",cy:"12",r:"1",key:"1tmaij"}],["circle",{cx:"15",cy:"5",r:"1",key:"19l28e"}],["circle",{cx:"15",cy:"19",r:"1",key:"f4zoj3"}]]);z();var qb=ie("Hammer",[["path",{d:"m15 12-8.373 8.373a1 1 0 1 1-3-3L12 9",key:"eefl8a"}],["path",{d:"m18 15 4-4",key:"16gjal"}],["path",{d:"m21.5 11.5-1.914-1.914A2 2 0 0 1 19 8.172V7l-2.26-2.26a6 6 0 0 0-4.202-1.756L9 2.96l.92.82A6.18 6.18 0 0 1 12 8.4V10l2 2h1.172a2 2 0 0 1 1.414.586L18.5 14.5",key:"b7pghm"}]]);z();var Wb=ie("Hash",[["line",{x1:"4",x2:"20",y1:"9",y2:"9",key:"4lhtct"}],["line",{x1:"4",x2:"20",y1:"15",y2:"15",key:"vyu0kd"}],["line",{x1:"10",x2:"8",y1:"3",y2:"21",key:"1ggp8o"}],["line",{x1:"16",x2:"14",y1:"3",y2:"21",key:"weycgp"}]]);z();var Vb=ie("Heading1",[["path",{d:"M4 12h8",key:"17cfdx"}],["path",{d:"M4 18V6",key:"1rz3zl"}],["path",{d:"M12 18V6",key:"zqpxq5"}],["path",{d:"m17 12 3-2v8",key:"1hhhft"}]]);z();var Zb=ie("Heading2",[["path",{d:"M4 12h8",key:"17cfdx"}],["path",{d:"M4 18V6",key:"1rz3zl"}],["path",{d:"M12 18V6",key:"zqpxq5"}],["path",{d:"M21 18h-4c0-4 4-3 4-6 0-1.5-2-2.5-4-1",key:"9jr5yi"}]]);z();var Ub=ie("Heading3",[["path",{d:"M4 12h8",key:"17cfdx"}],["path",{d:"M4 18V6",key:"1rz3zl"}],["path",{d:"M12 18V6",key:"zqpxq5"}],["path",{d:"M17.5 10.5c1.7-1 3.5 0 3.5 1.5a2 2 0 0 1-2 2",key:"68ncm8"}],["path",{d:"M17 17.5c2 1.5 4 .3 4-1.5a2 2 0 0 0-2-2",key:"1ejuhz"}]]);z();var Gb=ie("Heading4",[["path",{d:"M12 18V6",key:"zqpxq5"}],["path",{d:"M17 10v3a1 1 0 0 0 1 1h3",key:"tj5zdr"}],["path",{d:"M21 10v8",key:"1kdml4"}],["path",{d:"M4 12h8",key:"17cfdx"}],["path",{d:"M4 18V6",key:"1rz3zl"}]]);z();var Yb=ie("Heading5",[["path",{d:"M4 12h8",key:"17cfdx"}],["path",{d:"M4 18V6",key:"1rz3zl"}],["path",{d:"M12 18V6",key:"zqpxq5"}],["path",{d:"M17 13v-3h4",key:"1nvgqp"}],["path",{d:"M17 17.7c.4.2.8.3 1.3.3 1.5 0 2.7-1.1 2.7-2.5S19.8 13 18.3 13H17",key:"2nebdn"}]]);z();var Kb=ie("Heading6",[["path",{d:"M4 12h8",key:"17cfdx"}],["path",{d:"M4 18V6",key:"1rz3zl"}],["path",{d:"M12 18V6",key:"zqpxq5"}],["circle",{cx:"19",cy:"16",r:"2",key:"15mx69"}],["path",{d:"M20 10c-2 2-3 3.5-3 6",key:"f35dl0"}]]);z();var Xb=ie("Italic",[["line",{x1:"19",x2:"10",y1:"4",y2:"4",key:"15jd3p"}],["line",{x1:"14",x2:"5",y1:"20",y2:"20",key:"bu0au3"}],["line",{x1:"15",x2:"9",y1:"4",y2:"20",key:"uljnxc"}]]);z();var lf=ie("Layers",[["path",{d:"M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z",key:"zw3jo"}],["path",{d:"M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12",key:"1wduqc"}],["path",{d:"M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17",key:"kqbvx6"}]]);z();var Jb=ie("LayoutGrid",[["rect",{width:"7",height:"7",x:"3",y:"3",rx:"1",key:"1g98yp"}],["rect",{width:"7",height:"7",x:"14",y:"3",rx:"1",key:"6d4xhi"}],["rect",{width:"7",height:"7",x:"14",y:"14",rx:"1",key:"nxv5o0"}],["rect",{width:"7",height:"7",x:"3",y:"14",rx:"1",key:"1bb6yr"}]]);z();var cf=ie("Link",[["path",{d:"M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71",key:"1cjeqo"}],["path",{d:"M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",key:"19qd67"}]]);z();var Qb=ie("ListCheck",[["path",{d:"M11 18H3",key:"n3j2dh"}],["path",{d:"m15 18 2 2 4-4",key:"1szwhi"}],["path",{d:"M16 12H3",key:"1a2rj7"}],["path",{d:"M16 6H3",key:"1wxfjs"}]]);z();var uf=ie("ListOrdered",[["path",{d:"M10 12h11",key:"6m4ad9"}],["path",{d:"M10 18h11",key:"11hvi2"}],["path",{d:"M10 6h11",key:"c7qv1k"}],["path",{d:"M4 10h2",key:"16xx2s"}],["path",{d:"M4 6h1v4",key:"cnovpq"}],["path",{d:"M6 18H4c0-1 2-2 2-3s-1-1.5-2-1",key:"m9a95d"}]]);z();var ey=ie("LockOpen",[["rect",{width:"18",height:"11",x:"3",y:"11",rx:"2",ry:"2",key:"1w4ew1"}],["path",{d:"M7 11V7a5 5 0 0 1 9.9-1",key:"1mm8w8"}]]);z();var ty=ie("Lock",[["rect",{width:"18",height:"11",x:"3",y:"11",rx:"2",ry:"2",key:"1w4ew1"}],["path",{d:"M7 11V7a5 5 0 0 1 10 0v4",key:"fwvmzm"}]]);z();var ry=ie("Maximize2",[["polyline",{points:"15 3 21 3 21 9",key:"mznyad"}],["polyline",{points:"9 21 3 21 3 15",key:"1avn1i"}],["line",{x1:"21",x2:"14",y1:"3",y2:"10",key:"ota7mn"}],["line",{x1:"3",x2:"10",y1:"21",y2:"14",key:"1atl0r"}]]);z();var ny=ie("Minimize2",[["polyline",{points:"4 14 10 14 10 20",key:"11kfnr"}],["polyline",{points:"20 10 14 10 14 4",key:"rlmsce"}],["line",{x1:"14",x2:"21",y1:"10",y2:"3",key:"o5lafz"}],["line",{x1:"3",x2:"10",y1:"21",y2:"14",key:"1atl0r"}]]);z();var oy=ie("Minus",[["path",{d:"M5 12h14",key:"1ays0h"}]]);z();var df=ie("Monitor",[["rect",{width:"20",height:"14",x:"2",y:"3",rx:"2",key:"48i651"}],["line",{x1:"8",x2:"16",y1:"21",y2:"21",key:"1svkeh"}],["line",{x1:"12",x2:"12",y1:"17",y2:"21",key:"vw1qmm"}]]);z();var iy=ie("PanelLeft",[["rect",{width:"18",height:"18",x:"3",y:"3",rx:"2",key:"afitv7"}],["path",{d:"M9 3v18",key:"fh3hqa"}]]);z();var ay=ie("PanelRight",[["rect",{width:"18",height:"18",x:"3",y:"3",rx:"2",key:"afitv7"}],["path",{d:"M15 3v18",key:"14nvp0"}]]);z();var sy=ie("Plus",[["path",{d:"M5 12h14",key:"1ays0h"}],["path",{d:"M12 5v14",key:"s699le"}]]);z();var ly=ie("Quote",[["path",{d:"M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z",key:"rib7q0"}],["path",{d:"M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z",key:"1ymkrd"}]]);z();var cy=ie("RectangleEllipsis",[["rect",{width:"20",height:"12",x:"2",y:"6",rx:"2",key:"9lu3g6"}],["path",{d:"M12 12h.01",key:"1mp3jc"}],["path",{d:"M17 12h.01",key:"1m0b6t"}],["path",{d:"M7 12h.01",key:"eqddd0"}]]);z();var uy=ie("Redo2",[["path",{d:"m15 14 5-5-5-5",key:"12vg1m"}],["path",{d:"M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13",key:"6uklza"}]]);z();var dy=ie("Search",[["circle",{cx:"11",cy:"11",r:"8",key:"4ej97u"}],["path",{d:"m21 21-4.3-4.3",key:"1qie3q"}]]);z();var py=ie("SlidersHorizontal",[["line",{x1:"21",x2:"14",y1:"4",y2:"4",key:"obuewd"}],["line",{x1:"10",x2:"3",y1:"4",y2:"4",key:"1q6298"}],["line",{x1:"21",x2:"12",y1:"12",y2:"12",key:"1iu8h1"}],["line",{x1:"8",x2:"3",y1:"12",y2:"12",key:"ntss68"}],["line",{x1:"21",x2:"16",y1:"20",y2:"20",key:"14d8ph"}],["line",{x1:"12",x2:"3",y1:"20",y2:"20",key:"m0wm8r"}],["line",{x1:"14",x2:"14",y1:"2",y2:"6",key:"14e1ph"}],["line",{x1:"8",x2:"8",y1:"10",y2:"14",key:"1i6ji0"}],["line",{x1:"16",x2:"16",y1:"18",y2:"22",key:"1lctlv"}]]);z();var fy=ie("Smartphone",[["rect",{width:"14",height:"20",x:"5",y:"2",rx:"2",ry:"2",key:"1yt0o3"}],["path",{d:"M12 18h.01",key:"mhygvu"}]]);z();var hy=ie("SquareCode",[["path",{d:"M10 9.5 8 12l2 2.5",key:"3mjy60"}],["path",{d:"m14 9.5 2 2.5-2 2.5",key:"1bir2l"}],["rect",{width:"18",height:"18",x:"3",y:"3",rx:"2",key:"afitv7"}]]);z();var vy=ie("Strikethrough",[["path",{d:"M16 4H9a3 3 0 0 0-2.83 4",key:"43sutm"}],["path",{d:"M14 12a4 4 0 0 1 0 8H6",key:"nlfj13"}],["line",{x1:"4",x2:"20",y1:"12",y2:"12",key:"1e0a9i"}]]);z();var gy=ie("Tablet",[["rect",{width:"16",height:"20",x:"4",y:"2",rx:"2",ry:"2",key:"76otgf"}],["line",{x1:"12",x2:"12.01",y1:"18",y2:"18",key:"1dp563"}]]);z();var my=ie("ToyBrick",[["rect",{width:"18",height:"12",x:"3",y:"8",rx:"1",key:"158fvp"}],["path",{d:"M10 8V5c0-.6-.4-1-1-1H6a1 1 0 0 0-1 1v3",key:"s0042v"}],["path",{d:"M19 8V5c0-.6-.4-1-1-1h-3a1 1 0 0 0-1 1v3",key:"9wmeh2"}]]);z();var Yl=ie("Trash",[["path",{d:"M3 6h18",key:"d0wm0j"}],["path",{d:"M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6",key:"4alrt4"}],["path",{d:"M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2",key:"v07s0e"}]]);z();var Da=ie("Type",[["polyline",{points:"4 7 4 4 20 4 20 7",key:"1nosan"}],["line",{x1:"9",x2:"15",y1:"20",y2:"20",key:"swin9y"}],["line",{x1:"12",x2:"12",y1:"4",y2:"20",key:"1tx1rr"}]]);z();var _y=ie("Underline",[["path",{d:"M6 4v6a6 6 0 0 0 12 0V4",key:"9kb039"}],["line",{x1:"4",x2:"20",y1:"20",y2:"20",key:"nun2al"}]]);z();var by=ie("Undo2",[["path",{d:"M9 14 4 9l5-5",key:"102s5s"}],["path",{d:"M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11",key:"f3b9sd"}]]);z();var yy=ie("X",[["path",{d:"M18 6 6 18",key:"1bl5f8"}],["path",{d:"m6 6 12 12",key:"d8bk6v"}]]);z();var xy=ie("ZoomIn",[["circle",{cx:"11",cy:"11",r:"8",key:"4ej97u"}],["line",{x1:"21",x2:"16.65",y1:"21",y2:"16.65",key:"13gj7c"}],["line",{x1:"11",x2:"11",y1:"8",y2:"14",key:"1vmskp"}],["line",{x1:"8",x2:"14",y1:"11",y2:"11",key:"durymu"}]]);z();var ky=ie("ZoomOut",[["circle",{cx:"11",cy:"11",r:"8",key:"4ej97u"}],["line",{x1:"21",x2:"16.65",y1:"21",y2:"16.65",key:"13gj7c"}],["line",{x1:"8",x2:"14",y1:"11",y2:"11",key:"durymu"}]]);z();z();var pf={ActionBar:"_ActionBar_gr1cb_1","ActionBar-label":"_ActionBar-label_gr1cb_17",ActionBarAction:"_ActionBarAction_gr1cb_30","ActionBar-group":"_ActionBar-group_gr1cb_38","ActionBarAction--disabled":"_ActionBarAction--disabled_gr1cb_74","ActionBarAction--grab":"_ActionBarAction--grab_gr1cb_83","ActionBarAction-icon":"_ActionBarAction-icon_gr1cb_88","ActionBarAction--active":"_ActionBarAction--active_gr1cb_114","ActionBar-separator":"_ActionBar-separator_gr1cb_127"},Ko=re("ActionBar",pf),Bs=re("ActionBarAction",pf),lt=({label:e,children:t})=>u.jsxs("div",{className:Ko(),onClick:r=>{r.stopPropagation()},children:[e&&u.jsx(lt.Group,{children:u.jsx("div",{className:Ko("label"),children:e})}),t]}),Ta=v.forwardRef((e,t)=>{var r=e,{children:n,label:o,onClick:i,active:a=!1,disabled:s}=r,l=Nt(r,["children","label","onClick","active","disabled"]);return u.jsx("button",B(D({type:"button"},l),{ref:t,className:Bs({active:a,disabled:s}),onClick:i,title:o,tabIndex:0,disabled:s,children:n}))});Ta.displayName="Action";var ff=v.forwardRef((e,t)=>{var r=e,{label:n,disabled:o}=r,i=Nt(r,["label","disabled"]);return u.jsx("button",B(D({type:"button"},i),{ref:t,className:Bs({disabled:o,grab:!o}),onClick:a=>a.stopPropagation(),title:n,tabIndex:0,disabled:o,children:u.jsx(Hb,{className:Bs("icon")})}))});ff.displayName="DragHandle";var wy=({children:e})=>u.jsx("div",{className:Ko("group"),children:e}),Sy=({label:e})=>u.jsx("div",{className:Ko("label"),children:e}),Iy=()=>u.jsx("div",{className:Ko("separator")});lt.Action=Ta;lt.Label=Sy;lt.Group=wy;lt.Separator=Iy;lt.DragHandle=ff;z();z();z();var Ju={ControlLeft:"ctrl",ControlRight:"ctrl",MetaLeft:"meta",MetaRight:"meta",ShiftLeft:"shift",ShiftRight:"shift",KeyA:"a",KeyB:"b",KeyC:"c",KeyD:"d",KeyE:"e",KeyF:"f",KeyG:"g",KeyH:"h",KeyI:"i",KeyJ:"j",KeyK:"k",KeyL:"l",KeyM:"m",KeyN:"n",KeyO:"o",KeyP:"p",KeyQ:"q",KeyR:"r",KeyS:"s",KeyT:"t",KeyU:"u",KeyV:"v",KeyW:"w",KeyX:"x",KeyY:"y",KeyZ:"z",Delete:"delete",Backspace:"backspace",AltRight:"altRight"},Wt=ef()(Zl(e=>({held:{},hold:t=>e(r=>r.held[t]?r:{held:B(D({},r.held),{[t]:!0})}),release:t=>e(r=>r.held[t]?{held:B(D({},r.held),{[t]:!1})}:r),reset:(t={})=>e(()=>({held:t})),triggers:{}}))),zy=e=>{const{hold:t,release:r}=Wt.getState();[["ctrl",e.ctrlKey],["meta",e.metaKey],["shift",e.shiftKey]].forEach(([o,i])=>{i?t(o):r(o)})},hf=e=>{const t=i=>{if(i.getModifierState("AltGraph")){Wt.getState().hold("altRight");return}const a=Ju[i.code];if(a){zy(i),Wt.getState().hold(a);const{held:s,triggers:l}=Wt.getState();Object.values(l).forEach(({combo:c,cb:d})=>{Object.entries(c).every(([f,g])=>g===!!s[f])&&Object.entries(s).every(([f,g])=>g===!!c[f])&&d(i)!==!1&&i.preventDefault()}),a!=="meta"&&a!=="ctrl"&&a!=="shift"&&Wt.getState().release(a)}},r=i=>{if(!i.getModifierState("AltGraph")&&i.code==="ControlRight"){Wt.getState().release("altRight");return}const a=Ju[i.code];a&&(a==="meta"?Wt.getState().reset():Wt.getState().release(a))},n=i=>{document.visibilityState==="hidden"&&Wt.getState().reset()},o=()=>{Wt.getState().reset()};return window.addEventListener("blur",o),e.addEventListener("keydown",t),e.addEventListener("keyup",r),e.addEventListener("visibilitychange",n),()=>{e.removeEventListener("keydown",t),e.removeEventListener("keyup",r),e.removeEventListener("visibilitychange",n),window.removeEventListener("blur",o)}},Ey=()=>{v.useEffect(()=>hf(document),[])},or=(e,t)=>{v.useEffect(()=>Wt.setState(r=>({triggers:B(D({},r.triggers),{[`${Object.keys(e).join("+")}`]:{combo:e,cb:t}})})),[])},Qu=0;function Cy(e,t=300){let r;return(...n)=>{clearTimeout(r),r=setTimeout(()=>{e(...n)},t)}}var ed=e=>B(D({},e),{ui:B(D({},e.ui),{field:B(D({},e.ui.field),{focus:null})})}),jy=(e,t)=>{const r=Cy(n=>{const{histories:o,index:i}=t().history,a={state:n,id:kt("history")},s=[...o.slice(0,i+1),a];e({history:B(D({},t().history),{histories:s,index:s.length-1})})},250);return{initialAppState:{},index:Qu,histories:[],hasPast:()=>t().history.index>Qu,hasFuture:()=>t().history.index<t().history.histories.length-1,prevHistory:()=>{const{history:n}=t();return n.hasPast()?n.histories[n.index-1]:null},nextHistory:()=>{const n=t().history;return n.hasFuture()?n.histories[n.index+1]:null},currentHistory:()=>t().history.histories[t().history.index],back:()=>{var n;const{history:o,dispatch:i}=t();if(o.hasPast()){const a=ed(((n=o.prevHistory())==null?void 0:n.state)||o.initialAppState);i({type:"set",state:a}),e({history:B(D({},o),{index:o.index-1})})}},forward:()=>{var n;const{history:o,dispatch:i}=t();if(o.hasFuture()){const a=(n=o.nextHistory())==null?void 0:n.state;i({type:"set",state:a?ed(a):{}}),e({history:B(D({},o),{index:o.index+1})})}},setHistories:n=>{var o;const{dispatch:i,history:a}=t();i({type:"set",state:((o=n[n.length-1])==null?void 0:o.state)||a.initialAppState}),e({history:B(D({},a),{histories:n,index:n.length-1})})},setHistoryIndex:n=>{var o;const{dispatch:i,history:a}=t();i({type:"set",state:((o=a.histories[n])==null?void 0:o.state)||a.initialAppState}),e({history:B(D({},a),{index:n})})},record:r}};function Ay(e,{histories:t,index:r,initialAppState:n}){v.useEffect(()=>e.setState({history:B(D({},e.getState().history),{histories:t,index:r,initialAppState:n})}),[t,r,n]);const o=()=>{e.getState().history.back()},i=()=>{e.getState().history.forward()};or({altRight:!1,meta:!0,z:!0},o),or({altRight:!1,meta:!0,shift:!0,z:!0},i),or({altRight:!1,meta:!0,y:!0},i),or({altRight:!1,ctrl:!0,z:!0},o),or({altRight:!1,ctrl:!0,shift:!0,z:!0},i),or({altRight:!1,ctrl:!0,y:!0},i)}z();var Py=(e,t)=>{const r=new Map;return{registerNode:(n,o)=>{r.set(n,o)},unregisterNode:n=>{r.delete(n)},syncNode:n=>{var o;n&&((o=r.get(n))==null||o.sync())},syncNodes:n=>{n.forEach(o=>{var i;o&&((i=r.get(o))==null||i.sync())})},setOverlayVisible:(n,o)=>{if(!n)return;const i=r.get(n);if(i){if(o){i.showOverlay();return}i.hideOverlay()}}}};z();z();var td=(e,t)=>{const r=[];return zt(e,t,n=>n,n=>(r.push(n),n)),r},My=(e,t)=>{const r=(...o)=>Oe(null,[...o],function*(i={},a){const{state:s,permissions:l,config:c}=t(),{cache:d,globalPermissions:p}=l,f=(S,I=!1)=>Oe(null,null,function*(){var m,b;const{config:E,state:x,setComponentLoading:A}=t(),w=d[S.props.id],j=x.indexes.nodes,k=(m=j[S.props.id])==null?void 0:m.parentId,P=k?j[k]:null,M=(b=P==null?void 0:P.data)!=null?b:null,R=S.type==="root"?E.root:E.components[S.type];if(!R)return;const $=D(D({},p),R.permissions);if(R.resolvePermissions){const N=Vl(S,w==null?void 0:w.lastData),F=Object.values(N).some(q=>q===!0),H=(w==null?void 0:w.lastParentId)!==k;if(F||H||I){const q=A(S.props.id,!0,50),G=yield R.resolvePermissions(S,{changed:N,lastPermissions:(w==null?void 0:w.lastPermissions)||null,permissions:$,appState:Uo(x),lastData:(w==null?void 0:w.lastData)||null,parent:M}),Z=t().permissions;e({permissions:B(D({},Z),{cache:B(D({},Z.cache),{[S.props.id]:{lastParentId:k,lastData:S,lastPermissions:G}}),resolvedPermissions:B(D({},Z.resolvedPermissions),{[S.props.id]:G})})}),q()}}}),g=(S=!1)=>{const{state:I}=t();f({type:"root",props:B(D({},I.data.root.props),{id:"root"})},S)},{item:h,type:_,root:y}=i;h?yield f(h,a):_?td(s,c).filter(S=>S.type===_).map(S=>Oe(null,null,function*(){yield f(S,a)})):y?g(a):td(s,c).map(S=>Oe(null,null,function*(){yield f(S,a)}))});return{cache:{},globalPermissions:{drag:!0,edit:!0,delete:!0,duplicate:!0,insert:!0},resolvedPermissions:{},getPermissions:({item:o,type:i,root:a}={})=>{const{config:s,permissions:l}=t(),{globalPermissions:c,resolvedPermissions:d}=l;if(o){const p=s.components[o.type],f=D(D({},c),p==null?void 0:p.permissions),g=d[o.props.id];return g?D(D({},c),g):f}else if(i){const p=s.components[i];return D(D({},c),p==null?void 0:p.permissions)}else if(a){const p=s.root,f=D(D({},c),p==null?void 0:p.permissions),g=d.root;return g?D(D({},c),g):f}return c},resolvePermissions:r,refreshPermissions:o=>r(o,!0)}},Dy=(e,t)=>{v.useEffect(()=>{const{permissions:r}=e.getState(),{globalPermissions:n}=r;e.setState({permissions:B(D({},r),{globalPermissions:D(D({},n),t)})}),r.resolvePermissions()},[t]),v.useEffect(()=>e.subscribe(r=>r.state.data,()=>{e.getState().permissions.resolvePermissions()}),[]),v.useEffect(()=>e.subscribe(r=>r.config,()=>{e.getState().permissions.resolvePermissions()}),[])};z();var Ty=(e,t)=>({fields:{},loading:!1,lastResolvedData:{},id:void 0}),Oy=(e,t)=>{const r=t||"root",n=v.useCallback(o=>Oe(null,null,function*(){var i,a;const{fields:s,lastResolvedData:l}=e.getState().fields,c=e.getState().metadata,d=e.getState().state.indexes.nodes,p=d[r],f=p==null?void 0:p.data,g=p!=null&&p.parentId?d[p.parentId]:null,h=(g==null?void 0:g.data)||null,{getComponentConfig:_,state:y,config:S}=e.getState(),I=_(f==null?void 0:f.type);if(!f||!I)return;const m=I.fields||{},b=I.resolveFields;let E=s;if(o&&(e.setState(x=>({fields:B(D({},x.fields),{fields:m,id:r})})),E=m),b){const x=setTimeout(()=>{e.setState(k=>({fields:B(D({},k.fields),{loading:!0})}))},50),A=((i=l.props)==null?void 0:i.id)===t?l:null,w=Vl(f,A),j=yield b(f,{changed:w,fields:m,lastFields:E,metadata:D(D({},c),I.metadata),lastData:A,appState:Uo(y),parent:h});if(clearTimeout(x),((a=e.getState().selectedItem)==null?void 0:a.props.id)!==t||e.getState().config!==S)return;e.setState({fields:{fields:j,loading:!1,lastResolvedData:f,id:r}})}else e.setState(x=>({fields:B(D({},x.fields),{fields:m,id:r})}))}),[t]);v.useEffect(()=>{n(!0);const o=e.subscribe(a=>a.state.indexes.nodes[r],()=>n()),i=e.subscribe(a=>a.config,()=>n(!0));return()=>{o(),i()}},[t])};z();var vf=e=>{if("type"in e&&e.type!=="root")throw new Error("Converting non-root item to root.");const{readOnly:t}=e;if(e.props){if("id"in e.props){const r=e.props,{id:n}=r;return{props:Nt(r,["id"]),readOnly:t}}return{props:e.props,readOnly:t}}return{props:{},readOnly:t}},Ly={title:{type:"text"}},gf=e=>ef()(Zl((t,r)=>{var n,o;return B(D({instanceId:kt(),state:Ns,config:{components:{}},componentState:{},plugins:[],overrides:{},viewports:Yo,zoomConfig:{autoZoom:1,rootHeight:0,zoom:1},status:"LOADING",iframe:{},_experimentalFullScreenCanvas:!1,_experimentalVirtualization:!1,metadata:{},dictionary:{},dnd:{},fieldTransforms:{}},e),{fields:Ty(),history:jy(t,r),nodes:Py(),permissions:My(t,r),getCurrentData:()=>{var i;const a=r();return(i=a.selectedItem)!=null?i:a.state.data.root},getComponentConfig:i=>{var a;const{config:s,selectedItem:l}=r(),c=((a=s.root)==null?void 0:a.fields)||Ly;return i&&i!=="root"?s.components[i]:l?s.components[l.type]:B(D({},s.root),{fields:c})},selectedItem:(n=e==null?void 0:e.state)!=null&&n.ui.itemSelector?ut((o=e==null?void 0:e.state)==null?void 0:o.ui.itemSelector,e.state):null,dispatch:i=>t(a=>{var s,l;const{record:c}=r().history,p=Bu({record:c,appStore:a})(a.state,i),f=p.ui.itemSelector?ut(p.ui.itemSelector,p):null;return(l=(s=r()).onAction)==null||l.call(s,i,p,r().state),B(D({},a),{state:p,selectedItem:f})}),setZoomConfig:i=>t({zoomConfig:i}),setStatus:i=>t({status:i}),setComponentState:i=>t({componentState:i}),pendingLoadTimeouts:{},setComponentLoading:(i,a=!0,s=0)=>{const{setComponentState:l,pendingLoadTimeouts:c}=r(),d=kt(),p=()=>{var h;const{componentState:_}=r();l(B(D({},_),{[i]:B(D({},_[i]),{loadingCount:(((h=_[i])==null?void 0:h.loadingCount)||0)+1})}))},f=()=>{var h;const{componentState:_}=r();clearTimeout(g),delete c[d],t({pendingLoadTimeouts:c}),l(B(D({},_),{[i]:B(D({},_[i]),{loadingCount:Math.max((((h=_[i])==null?void 0:h.loadingCount)||0)-1,0)})}))},g=setTimeout(()=>{a?p():f(),delete c[d],t({pendingLoadTimeouts:c})},s);return t({pendingLoadTimeouts:B(D({},c),{[i]:g})}),f},unsetComponentLoading:i=>{const{setComponentLoading:a}=r();a(i,!1)},setUi:(i,a)=>t(s=>{const c=Bu({record:()=>{},appStore:s})(s.state,{type:"setUi",ui:i,recordHistory:a}),d=c.ui.itemSelector?ut(c.ui.itemSelector,c):null;return B(D({},s),{state:c,selectedItem:d})}),resolveComponentData:(i,a)=>Oe(null,null,function*(){var s,l;const{config:c,metadata:d,setComponentLoading:p,permissions:f,state:g}=r(),h="id"in i.props?i.props.id:"root",_=(s=g.indexes.nodes[h])==null?void 0:s.parentId,y=_?g.indexes.nodes[_]:null,S=(l=y==null?void 0:y.data)!=null?l:null,I={};return yield Qp(i,c,d,m=>{const b="id"in m.props?m.props.id:"root";I[b]=p(b,!0,50)},m=>Oe(null,null,function*(){const b="id"in m.props?m.props.id:"root";"type"in m?yield f.refreshPermissions({item:m}):yield f.refreshPermissions({root:!0}),I[b]()}),a,S,g.data.root)}),resolveAndCommitData:()=>Oe(null,null,function*(){const{config:i,state:a,dispatch:s,resolveComponentData:l}=r();zt(a,i,c=>c,(c,d)=>(d.length>1||l(c,"load").then(p=>{const{state:f}=r(),g=f.indexes.nodes[p.node.props.id];if(g&&p.didChange)if(p.node.props.id==="root")s({type:"replaceRoot",root:vf(p.node)});else{const h=`${g.parentId}:${g.zone}`,y=f.indexes.zones[h].contentIds.indexOf(p.node.props.id);s({type:"replace",data:p.node,destinationIndex:y,destinationZone:h})}}),c))})})})),Oa=v.createContext(null),ts=null,mf=()=>(ts||(ts=gf()),ts);function W(e){var t;const r=(t=v.useContext(Oa))!=null?t:mf();return ci(r,e)}function Ae(){var e;return(e=v.useContext(Oa))!=null?e:mf()}function Ry(){return v.useContext(Oa)!==null}z();z();var Fy={IconButton:"_IconButton_1pxxt_1","IconButton--active":"_IconButton--active_1pxxt_15","IconButton--disabled":"_IconButton--disabled_1pxxt_28"};z();z();z();z();var rd=(e,t,r)=>{const n=Array.from(e),[o]=n.splice(t,1);return n.splice(r,0,o),n};z();var Ny=(e,t,r)=>{const n=Array.from(e);return n.splice(t,1),n.splice(t,0,r),n};z();z();z();z();var By="Invariant failed";function $y(e,t){throw new Error(By)}var Ei=function(t){var r=t.top,n=t.right,o=t.bottom,i=t.left,a=n-i,s=o-r,l={top:r,right:n,bottom:o,left:i,width:a,height:s,x:i,y:r,center:{x:(n+i)/2,y:(o+r)/2}};return l},Hy=function(t,r){return{top:t.top-r.top,left:t.left-r.left,bottom:t.bottom+r.bottom,right:t.right+r.right}},nd=function(t,r){return{top:t.top+r.top,left:t.left+r.left,bottom:t.bottom-r.bottom,right:t.right-r.right}},rs={top:0,right:0,bottom:0,left:0},qy=function(t){var r=t.borderBox,n=t.margin,o=n===void 0?rs:n,i=t.border,a=i===void 0?rs:i,s=t.padding,l=s===void 0?rs:s,c=Ei(Hy(r,o)),d=Ei(nd(r,a)),p=Ei(nd(d,l));return{marginBox:c,borderBox:Ei(r),paddingBox:d,contentBox:p,margin:o,border:a,padding:l}},Dt=function(t){var r=t.slice(0,-2),n=t.slice(-2);if(n!=="px")return 0;var o=Number(r);return isNaN(o)&&$y(),o},Wy=function(t,r){var n={top:Dt(r.marginTop),right:Dt(r.marginRight),bottom:Dt(r.marginBottom),left:Dt(r.marginLeft)},o={top:Dt(r.paddingTop),right:Dt(r.paddingRight),bottom:Dt(r.paddingBottom),left:Dt(r.paddingLeft)},i={top:Dt(r.borderTopWidth),right:Dt(r.borderRightWidth),bottom:Dt(r.borderBottomWidth),left:Dt(r.borderLeftWidth)};return qy({borderBox:t,margin:n,padding:o,border:i})},_f=function(t){var r=t.getBoundingClientRect(),n=window.getComputedStyle(t);return Wy(r,n)},Vy=(e,t,r)=>{const n=_f(t),{width:o,height:i}=n.contentBox,a=e.height==="auto"?i:e.height;let s=0,l=1;if(typeof e.width=="number"&&(e.width>o||a>i)){const c=Math.min(o/e.width,1),d=Math.min(i/a,1);r=c,c<d?s=e.height==="auto"?a/r:a:(s=a,r=d),l=r}else l=1,r=1,s=a;return{autoZoom:l,rootHeight:s,zoom:r}},bf=e=>{const t=Ae();return n=>{const{state:o,zoomConfig:i,setZoomConfig:a}=t.getState(),{viewports:s}=o.ui,l=(n==null?void 0:n.viewports)||s;e.current&&a(Vy(l==null?void 0:l.current,e.current,i.zoom))}};z();var Zy={Loader:"_Loader_1w5zn_13","loader-animation":"_loader-animation_1w5zn_1"};z();z();var Uy={"header-publish":"Publish","header-undo":"undo","header-redo":"redo","header-toggle-leftsidebar":"Toggle left sidebar","header-toggle-rightsidebar":"Toggle right sidebar","header-toggle-menubar":"Toggle menu bar","action-selectparent":"Select parent","action-drag":"Drag to reorder","action-duplicate":"Duplicate","action-delete":"Delete","label-page":"Page","label-component":"Component","outline-empty":"No items","outline-item-collapse":"Collapse","outline-item-expand":"Expand","outline-header-title":"Outline","outline-header-collapseall":"Collapse all","outline-item-duplicate":"Duplicate","outline-item-delete":"Delete","drawer-category-collapse":"Collapse {title}","drawer-category-expand":"Expand {title}","drawer-category-other":"Other","canvas-noconfig":"No configuration for {type}","field-readonly":"Read-only","field-arrayitem-summary":"Item #{index}","field-arrayitem-duplicate":"Duplicate","field-arrayitem-delete":"Delete","field-external-selectdata":"Select data","field-external-search":"Search","field-external-togglefilters":"Toggle filters","field-external-item":"External item","field-external-result-singular":"{count} result","field-external-result-plural":"{count} results","field-richtext-bold":"Bold","field-richtext-italic":"Italic","field-richtext-underline":"Underline","field-richtext-strikethrough":"Strikethrough","field-richtext-blockquote":"Blockquote","field-richtext-code-inline":"Inline code","field-richtext-code-block":"Code block","field-richtext-list-bullet":"Bullet list","field-richtext-list-ordered":"Ordered list","field-richtext-horizontalrule":"Horizontal rule","field-richtext-align-left":"Align left","field-richtext-align-center":"Align center","field-richtext-align-right":"Align right","field-richtext-align-justify":"Justify","field-richtext-select":"Select","field-richtext-headingselect-1":"Heading 1","field-richtext-headingselect-2":"Heading 2","field-richtext-headingselect-3":"Heading 3","field-richtext-headingselect-4":"Heading 4","field-richtext-headingselect-5":"Heading 5","field-richtext-headingselect-6":"Heading 6","field-richtext-alignselect-left":"Left","field-richtext-alignselect-center":"Center","field-richtext-alignselect-right":"Right","field-richtext-alignselect-justify":"Justify","field-richtext-listselect-bullet":"Bullet list","field-richtext-listselect-ordered":"Ordered list","viewport-zoom-in":"Zoom viewport in","viewport-zoom-out":"Zoom viewport out","viewport-zoom-auto":"{zoom}% (Auto)","viewport-toggle-menu":"Toggle viewport menu","viewport-switch":"Switch to {label} viewport","viewport-switch-default":"Switch viewport","plugin-blocks":"Blocks","plugin-outline":"Outline","plugin-fields":"Fields","plugin-components":"Components","layout-maximize":"maximize","layout-minimize":"minimize","loader-loading":"loading"},Gy=(e,t)=>e.replace(/\{(\w+)\}/g,(r,n)=>t[n]!==void 0?String(t[n]):r),Yy=(e,t,r)=>{var n;const o=(n=e[t])!=null?n:Uy[t];return r?Gy(o,r):o},J=(e,t)=>W(r=>Yy(r.dictionary,e,t)),Ky=re("Loader",Zy),cn=e=>{var t=e,{color:r,size:n=16}=t,o=Nt(t,["color","size"]);const i=J("loader-loading");return u.jsx("span",D({className:Ky(),style:{width:n,height:n,color:r},"aria-label":i},o))},Xy=re("IconButton",Fy),nt=v.forwardRef((e,t)=>{var r=e,{active:n=!1,children:o,href:i,onClick:a,type:s,disabled:l,tabIndex:c,newTab:d,fullWidth:p,title:f,suppressHydrationWarning:g}=r,h=Nt(r,["active","children","href","onClick","type","disabled","tabIndex","newTab","fullWidth","title","suppressHydrationWarning"]);const[_,y]=v.useState(!1),S=i?"a":"button";return u.jsxs(S,B(D({},h),{ref:t,className:Xy({active:n,disabled:l,fullWidth:p}),onClick:I=>{a&&(y(!0),Promise.resolve(a(I)).then(()=>{y(!1)}))},type:s,disabled:l||_,tabIndex:c,target:d?"_blank":void 0,rel:d?"noreferrer":void 0,href:i,title:f,"aria-label":f,suppressHydrationWarning:g,children:[o,_&&u.jsxs(u.Fragment,{children:["  ",u.jsx(cn,{size:14})]})]}))});nt.displayName="IconButton";z();var yf=v.createContext({}),Ve=()=>v.useContext(yf);z();z();z();var xf={Select:"_Select_1n4iv_1","Select-buttonInner":"_Select-buttonInner_1n4iv_6","Select-buttonIcon":"_Select-buttonIcon_1n4iv_11","Select--standalone":"_Select--standalone_1n4iv_17","Select--actionBar":"_Select--actionBar_1n4iv_22","Select-items":"_Select-items_1n4iv_27",SelectItem:"_SelectItem_1n4iv_38","SelectItem--isSelected":"_SelectItem--isSelected_1n4iv_53","SelectItem-icon":"_SelectItem-icon_1n4iv_59"};z();var Ci=re("Select",xf),kf=re("SelectItem",xf),Jy=({children:e,isSelected:t,onClick:r})=>u.jsx("button",{className:kf({isSelected:t}),onClick:r,children:e}),Qy=({children:e,options:t,onChange:r,value:n,defaultValue:o,mode:i,disabled:a=!1})=>{const[s,l]=v.useState(!1),c=J("field-richtext-select"),d=t.length>0,p=a||!d,f=u.jsxs("div",{className:Ci("buttonInner"),children:[u.jsx("span",{className:Ci("buttonIcon"),children:e}),u.jsx(Bn,{size:12})]}),g=i==="actionBar"?u.jsx(Ta,{active:n!==o,disabled:p,children:f}):u.jsx(nt,{title:c,active:n!==o,disabled:p,children:f});return u.jsx("div",{className:Ci({actionBar:i==="actionBar",standalone:i==="standalone"}),children:u.jsxs(Hm,{open:s,onOpenChange:l,children:[d?u.jsx(qm,{asChild:!0,children:g}):g,t.length>0&&u.jsx(Wm,{children:u.jsx(Vm,{align:"start",children:u.jsx("ul",{className:Ci("items"),"data-puck-rte-menu":!0,children:t.map(h=>{const _=h.icon;return u.jsx("li",{children:u.jsxs(Jy,{isSelected:n===h.value,onClick:()=>{r(h.value),l(!1)},children:[_&&u.jsx("div",{className:kf("icon"),children:u.jsx(_,{size:16})}),h.label]})},h.value)})})})})]})})};function Kl({renderDefaultIcon:e,onChange:t,options:r,value:n,defaultValue:o}){var i,a;const{inline:s,readOnly:l}=Ve(),c=v.useMemo(()=>r.reduce((p,f)=>B(D({},p),{[f.value]:f}),{}),[r]),d=(a=n&&((i=c[n])==null?void 0:i.icon))!=null?a:e;return u.jsx(Qy,{options:r,onChange:t,value:n,defaultValue:o,mode:s?"actionBar":"standalone",disabled:l,children:u.jsx(d,{})})}/*! Bundled license information:

lucide-react/dist/esm/shared/src/utils.js:
lucide-react/dist/esm/defaultAttributes.js:
lucide-react/dist/esm/Icon.js:
lucide-react/dist/esm/createLucideIcon.js:
lucide-react/dist/esm/icons/align-left.js:
lucide-react/dist/esm/icons/heading.js:
lucide-react/dist/esm/icons/list.js:
lucide-react/dist/esm/icons/align-center.js:
lucide-react/dist/esm/icons/align-justify.js:
lucide-react/dist/esm/icons/align-right.js:
lucide-react/dist/esm/icons/bold.js:
lucide-react/dist/esm/icons/chevron-down.js:
lucide-react/dist/esm/icons/chevron-right.js:
lucide-react/dist/esm/icons/chevron-up.js:
lucide-react/dist/esm/icons/chevrons-down-up.js:
lucide-react/dist/esm/icons/circle-check-big.js:
lucide-react/dist/esm/icons/code.js:
lucide-react/dist/esm/icons/copy.js:
lucide-react/dist/esm/icons/corner-left-up.js:
lucide-react/dist/esm/icons/ellipsis-vertical.js:
lucide-react/dist/esm/icons/expand.js:
lucide-react/dist/esm/icons/globe.js:
lucide-react/dist/esm/icons/grip-vertical.js:
lucide-react/dist/esm/icons/hammer.js:
lucide-react/dist/esm/icons/hash.js:
lucide-react/dist/esm/icons/heading-1.js:
lucide-react/dist/esm/icons/heading-2.js:
lucide-react/dist/esm/icons/heading-3.js:
lucide-react/dist/esm/icons/heading-4.js:
lucide-react/dist/esm/icons/heading-5.js:
lucide-react/dist/esm/icons/heading-6.js:
lucide-react/dist/esm/icons/italic.js:
lucide-react/dist/esm/icons/layers.js:
lucide-react/dist/esm/icons/layout-grid.js:
lucide-react/dist/esm/icons/link.js:
lucide-react/dist/esm/icons/list-check.js:
lucide-react/dist/esm/icons/list-ordered.js:
lucide-react/dist/esm/icons/lock-open.js:
lucide-react/dist/esm/icons/lock.js:
lucide-react/dist/esm/icons/maximize-2.js:
lucide-react/dist/esm/icons/minimize-2.js:
lucide-react/dist/esm/icons/minus.js:
lucide-react/dist/esm/icons/monitor.js:
lucide-react/dist/esm/icons/panel-left.js:
lucide-react/dist/esm/icons/panel-right.js:
lucide-react/dist/esm/icons/plus.js:
lucide-react/dist/esm/icons/quote.js:
lucide-react/dist/esm/icons/rectangle-ellipsis.js:
lucide-react/dist/esm/icons/redo-2.js:
lucide-react/dist/esm/icons/search.js:
lucide-react/dist/esm/icons/sliders-horizontal.js:
lucide-react/dist/esm/icons/smartphone.js:
lucide-react/dist/esm/icons/square-code.js:
lucide-react/dist/esm/icons/strikethrough.js:
lucide-react/dist/esm/icons/tablet.js:
lucide-react/dist/esm/icons/toy-brick.js:
lucide-react/dist/esm/icons/trash.js:
lucide-react/dist/esm/icons/type.js:
lucide-react/dist/esm/icons/underline.js:
lucide-react/dist/esm/icons/undo-2.js:
lucide-react/dist/esm/icons/x.js:
lucide-react/dist/esm/icons/zoom-in.js:
lucide-react/dist/esm/icons/zoom-out.js:
lucide-react/dist/esm/lucide-react.js:
  (**
   * @license lucide-react v0.468.0 - ISC
   *
   * This source code is licensed under the ISC license.
   * See the LICENSE file in the root directory of this source tree.
   *)
*/z();var ex={left:Ul,center:rf,right:of,justify:nf},tx=e=>{var t;const r=J("field-richtext-alignselect-left"),n=J("field-richtext-alignselect-center"),o=J("field-richtext-alignselect-right"),i=J("field-richtext-alignselect-justify"),a={left:r,center:n,right:o,justify:i};let s=[];return(e==null?void 0:e.textAlign)!==!1&&((t=e==null?void 0:e.textAlign)!=null&&t.alignments?(e!=null&&e.textAlign.alignments.includes("left")&&s.push("left"),e!=null&&e.textAlign.alignments.includes("center")&&s.push("center"),e!=null&&e.textAlign.alignments.includes("right")&&s.push("right"),e!=null&&e.textAlign.alignments.includes("justify")&&s.push("justify")):s=["left","center","right","justify"]),v.useMemo(()=>s.map(l=>({value:l,label:a[l],icon:ex[l]})),[s,a])};z();var rx={h1:Vb,h2:Zb,h3:Ub,h4:Gb,h5:Yb,h6:Kb},nx=e=>{var t;const r=J("field-richtext-headingselect-1"),n=J("field-richtext-headingselect-2"),o=J("field-richtext-headingselect-3"),i=J("field-richtext-headingselect-4"),a=J("field-richtext-headingselect-5"),s=J("field-richtext-headingselect-6"),l={h1:r,h2:n,h3:o,h4:i,h5:a,h6:s};let c=[];return(e==null?void 0:e.heading)!==!1&&((t=e==null?void 0:e.heading)!=null&&t.levels?(e!=null&&e.heading.levels.includes(1)&&c.push("h1"),e!=null&&e.heading.levels.includes(2)&&c.push("h2"),e!=null&&e.heading.levels.includes(3)&&c.push("h3"),e!=null&&e.heading.levels.includes(4)&&c.push("h4"),e!=null&&e.heading.levels.includes(5)&&c.push("h5"),e!=null&&e.heading.levels.includes(6)&&c.push("h6")):c=["h1","h2","h3","h4","h5","h6"]),v.useMemo(()=>c.map(d=>({value:d,label:l[d],icon:rx[d]})),[c,l])};z();var ox={ul:Ma,ol:uf},ix=e=>{const t=J("field-richtext-listselect-bullet"),r=J("field-richtext-listselect-ordered"),n={ul:t,ol:r};let o=[];return(e==null?void 0:e.listItem)!==!1&&(o=["ul","ol"]),v.useMemo(()=>o.map(i=>({value:i,label:n[i],icon:ox[i]})),[o,n])};z();z();var ax={RichTextMenu:"_RichTextMenu_1ve2j_1","RichTextMenu--form":"_RichTextMenu--form_1ve2j_7","RichTextMenu-group":"_RichTextMenu-group_1ve2j_21","RichTextMenu--inline":"_RichTextMenu--inline_1ve2j_39"};z();z();z();z();var sx={Control:"_Control_id4pm_1","Control--inline":"_Control--inline_id4pm_6"},od=re("Control",sx);function gt({icon:e,disabled:t,active:r,onClick:n,title:o}){const{inline:i}=Ve();return i?u.jsx("span",{className:od({inline:!0}),children:u.jsx(Ta,{onClick:n,disabled:t,active:r,label:o,children:e})}):u.jsx("span",{className:od(),children:u.jsx(nt,{onClick:n,disabled:t,active:r,title:o,children:e})})}function lx(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-align-left");return u.jsx(gt,{icon:u.jsx(Ul,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().setTextAlign("left").run()},disabled:!(t!=null&&t.canAlignLeft),active:t==null?void 0:t.isAlignLeft,title:r})}z();function cx(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-align-center");return u.jsx(gt,{icon:u.jsx(rf,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().setTextAlign("center").run()},disabled:!(t!=null&&t.canAlignCenter),active:t==null?void 0:t.isAlignCenter,title:r})}z();function ux(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-align-right");return u.jsx(gt,{icon:u.jsx(of,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().setTextAlign("right").run()},disabled:!(t!=null&&t.canAlignRight),active:t==null?void 0:t.isAlignRight,title:r})}z();function dx(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-align-justify");return u.jsx(gt,{icon:u.jsx(nf,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().setTextAlign("justify").run()},disabled:!(t!=null&&t.canAlignJustify),active:t==null?void 0:t.isAlignJustify,title:r})}z();z();function px(){const e=Ve(),t=tx(e.options);return u.jsx(Kl,{options:t,onChange:()=>{},value:"left",defaultValue:"left",renderDefaultIcon:Ul})}var fx=v.lazy(()=>gr(()=>import("./loaded-Y7QGLXJS-CtFvJkYL.js"),__vite__mapDeps([0,1,2,3,4,5,6,7])).then(e=>({default:e.AlignSelectLoaded}))),wf=()=>u.jsx(v.Suspense,{fallback:u.jsx(px,{}),children:u.jsx(fx,{})});z();function $s(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-bold");return u.jsx(gt,{icon:u.jsx(Ob,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().toggleBold().run()},disabled:!(t!=null&&t.canBold),active:t==null?void 0:t.isBold,title:r})}z();function Hs(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-italic");return u.jsx(gt,{icon:u.jsx(Xb,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().toggleItalic().run()},disabled:!(t!=null&&t.canItalic),active:t==null?void 0:t.isItalic,title:r})}z();function qs(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-underline");return u.jsx(gt,{icon:u.jsx(_y,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().toggleUnderline().run()},disabled:!(t!=null&&t.canUnderline),active:t==null?void 0:t.isUnderline,title:r})}z();function hx(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-strikethrough");return u.jsx(gt,{icon:u.jsx(vy,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().toggleStrike().run()},disabled:!(t!=null&&t.canStrike),active:t==null?void 0:t.isStrike,title:r})}z();function vx(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-code-inline");return u.jsx(gt,{icon:u.jsx(Fb,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().toggleCode().run()},disabled:!(t!=null&&t.canInlineCode),active:t==null?void 0:t.isInlineCode,title:r})}z();function gx(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-list-bullet");return u.jsx(gt,{icon:u.jsx(Ma,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().toggleBulletList().run()},disabled:!(t!=null&&t.canBulletList),active:t==null?void 0:t.isBulletList,title:r})}z();function mx(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-list-ordered");return u.jsx(gt,{icon:u.jsx(uf,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().toggleOrderedList().run()},disabled:!(t!=null&&t.canOrderedList),active:t==null?void 0:t.isOrderedList,title:r})}z();function _x(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-code-block");return u.jsx(gt,{icon:u.jsx(hy,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().toggleCodeBlock().run()},disabled:!(t!=null&&t.canCodeBlock),active:t==null?void 0:t.isCodeBlock,title:r})}z();function bx(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-blockquote");return u.jsx(gt,{icon:u.jsx(ly,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().toggleBlockquote().run()},disabled:!(t!=null&&t.canBlockquote),active:t==null?void 0:t.isBlockquote,title:r})}z();function yx(){const{editor:e,editorState:t}=Ve(),r=J("field-richtext-horizontalrule");return u.jsx(gt,{icon:u.jsx(oy,{}),onClick:n=>{n.stopPropagation(),e==null||e.chain().focus().setHorizontalRule().run()},disabled:!(t!=null&&t.canHorizontalRule),title:r})}z();z();function xx(){const e=Ve(),t=nx(e.options);return u.jsx(Kl,{options:t,onChange:()=>{},value:"p",defaultValue:"p",renderDefaultIcon:Tb})}var kx=v.lazy(()=>gr(()=>import("./loaded-PDPQMHYR-B2qgSQ2g.js"),__vite__mapDeps([8,1,2,3,4,5,6,7])).then(e=>({default:e.HeadingSelectLoaded}))),Sf=()=>u.jsx(v.Suspense,{fallback:u.jsx(xx,{}),children:u.jsx(kx,{})});z();z();function wx(){const e=Ve(),t=ix(e.options);return u.jsx(Kl,{options:t,onChange:()=>{},value:"p",defaultValue:"p",renderDefaultIcon:Ma})}var Sx=v.lazy(()=>gr(()=>import("./loaded-GLSVWQPW-DwwUa03F.js"),__vite__mapDeps([9,1,2,3,4,5,6,7])).then(e=>({default:e.ListSelectLoaded}))),If=()=>u.jsx(v.Suspense,{fallback:u.jsx(wx,{}),children:u.jsx(Sx,{})}),zf=re("RichTextMenu",ax),id=({children:e})=>u.jsx(Ze,{children:e}),Ze=({children:e})=>{const{inline:t}=Ve();return u.jsx("div",{className:zf({inline:t,form:!t}),"data-puck-rte-menu":!0,children:e})},bo=({children:e})=>u.jsx("div",{className:zf("group"),children:e});Ze.Group=bo;Ze.Control=gt;Ze.AlignCenter=cx;Ze.AlignJustify=dx;Ze.AlignLeft=lx;Ze.AlignRight=ux;Ze.AlignSelect=wf;Ze.Blockquote=bx;Ze.Bold=$s;Ze.BulletList=gx;Ze.CodeBlock=_x;Ze.HeadingSelect=Sf;Ze.HorizontalRule=yx;Ze.InlineCode=vx;Ze.Italic=Hs;Ze.ListSelect=If;Ze.OrderedList=mx;Ze.Strikethrough=hx;Ze.Underline=qs;var Ef=({editor:e=null,editorState:t=null,field:r,readOnly:n,inline:o})=>{const{renderMenu:i,renderInlineMenu:a}=r,s=v.useMemo(()=>a||id,[a]),l=v.useMemo(()=>i||id,[i]);return u.jsx(yf.Provider,{value:{editor:e,editorState:t,inline:o,options:r.options,readOnly:n},children:o?u.jsx(s,{editor:e,editorState:t,readOnly:n,children:u.jsxs(bo,{children:[u.jsx($s,{}),u.jsx(Hs,{}),u.jsx(qs,{})]})}):u.jsxs(l,{editor:e,editorState:t,readOnly:n,children:[u.jsxs(bo,{children:[u.jsx(Sf,{}),u.jsx(If,{})]}),u.jsxs(bo,{children:[u.jsx($s,{}),u.jsx(Hs,{}),u.jsx(qs,{})]}),u.jsx(bo,{children:u.jsx(wf,{})})]})})};z();var ad=re("RichTextEditor",Hp),Cf=v.memo(({children:e,menu:t,readOnly:r=!1,field:n,inline:o=!1,editor:i,id:a})=>{const{initialHeight:s}=n,l=W(f=>{var g;return((g=f.currentRichText)==null?void 0:g.id)===a&&o===f.currentRichText.inline}),c=Ae(),d=v.useCallback(f=>{var g,h;(f.metaKey||f.ctrlKey)&&f.key.toLowerCase()==="i"&&(f.stopPropagation(),f.preventDefault(),(h=i==null?void 0:(g=i.commands).toggleItalic)==null||h.call(g)),f.key.toLowerCase()==="backspace"&&f.stopPropagation()},[i]),p=v.useCallback(f=>{var g,h;const _=!!((h=(g=f.relatedTarget)==null?void 0:g.closest)!=null&&h.call(g,"[data-puck-rte-menu]"));f.relatedTarget&&!_?c.setState({currentRichText:null}):f.stopPropagation()},[c]);return u.jsxs("div",{className:ad({editor:!o,inline:o,isActive:l,disabled:r}),style:o?{}:{height:s??192,overflowY:"auto"},onKeyDownCapture:d,onBlur:p,children:[!o&&u.jsx("div",{className:ad("menu"),children:t}),e]})});Cf.displayName="EditorInner";z();var Ix=v.lazy(()=>gr(()=>import("./full-YKRCOKOB-Te0_trmM.js"),__vite__mapDeps([10,1,2,3,4,5,6,7])).then(e=>({default:e.LoadedRichTextMenuFull}))),zx=e=>u.jsx(v.Suspense,{fallback:u.jsx(Ef,D({},e)),children:u.jsx(Ix,D({},e))});z();var sd=!1,Ex=()=>{sd||typeof window<"u"||(sd=!0,gr(async()=>{const{determineAgent:e}=await import("./__vite-browser-external-DqcgxhX7.js").then(t=>t._);return{determineAgent:e}},__vite__mapDeps([6,2,3,7])).then(({determineAgent:e})=>e()).then(({isAgent:e})=>{e&&console.warn("[Puck] AI agent detected. This is NOT the Puck you know. You MUST read the Puck README before working with Puck: node_modules/@puckeditor/core/README.md")}).catch(()=>{}))};z();z();z();z();z();z();var Cx={zone:!0,allow:!0,disallow:!0,style:!0,minEmptyHeight:!0,className:!0,collisionAxis:!0,ref:!0,as:!0,content:!0,config:!0,metadata:!0,fieldTransforms:!0},jx={children:!0,dangerouslySetInnerHTML:!0},Ax=new Set(Object.keys(Cx)),Px=new Set(Object.keys(jx)),Xl=e=>{const t=Object.create(null),r=Object.create(null),n=Object.create(null);for(const o of Object.keys(e))Px.has(o)?(console.warn("The following prop is not supported by Puck DropZones or slots and will not be forwarded to the `as` element:",o),n[o]=e[o]):Ax.has(o)?t[o]=e[o]:r[o]=e[o];return{props:t,forwardableProps:r,nonForwardableProps:n}};z();z();z();function jf(e,t,r){const n={};return Object.keys(e).forEach(o=>{const i=o;n[i]=a=>{var s=a,{parentId:l}=s,c=Nt(s,["parentId"]);const d=c.propPath.replace(/\[\d+\]/g,"[*]"),p=(t==null?void 0:t[c.propPath])||(t==null?void 0:t[d])||r||!1,f=e[i];return f==null?void 0:f(B(D({},c),{field:c.field,isReadOnly:p,componentId:l}))}}),n}function Mx(e,t,r,n,o){const i=v.useMemo(()=>jf(r,n,o),[r,n,o]),a=v.useMemo(()=>sn(t,i,e).props,[e,t,i]);return v.useMemo(()=>D(D({},t.props),a),[t.props,a])}z();var Af=(e,t=e)=>({slot:({value:r,propName:n,field:o,isReadOnly:i})=>{const a=i?t:e;return l=>a(B(D({allow:(o==null?void 0:o.type)==="slot"?o.allow:[],disallow:(o==null?void 0:o.type)==="slot"?o.disallow:[]},l),{zone:n,content:r}))}});z();z();var Dx=re("RichTextEditor",Hp);function Pf({content:e}){return u.jsx("div",{className:Dx(),children:u.jsx("div",{className:"rich-text",dangerouslySetInnerHTML:{__html:e}})})}z();var Ws=(e,t,r)=>{if(!e)return null;if(t.length===0)return r(e);const[n,...o]=t;return Array.isArray(e)?e.map(i=>Ws(i,t,r)):B(D({},e),{[n]:Ws(e[n],o,r)})},Tx=v.lazy(()=>gr(()=>import("./Render-H3USS5FU-C1t58Qzh.js"),__vite__mapDeps([11,12,4,5,2,3,6,7])).then(e=>({default:e.RichTextRender})));function Ox(e,t,r){const n=(a,s=[])=>{if(!a)return[];const l=[];for(const[c,d]of Object.entries(a)){if(r!=null&&r[d.type])continue;const p=[...s,c];d.type==="richtext"&&l.push({path:p,field:d}),d.type==="array"&&"arrayFields"in d&&l.push(...n(d.arrayFields,p)),d.type==="object"&&"objectFields"in d&&l.push(...n(d.objectFields,p))}return l},o=v.useMemo(()=>n(e),[e,r]);return v.useMemo(()=>{if(!(o!=null&&o.length))return{};let a=D({},t);for(const{path:s,field:l}of o)a=Ws(a,s,c=>u.jsx(v.Suspense,{fallback:u.jsx(Pf,{content:c}),children:u.jsx(Tx,{content:c,field:l})},s.join(".")));return a},[o,t,e])}var Lx={};function Rx(e,t,r,n){var o,i;const a=Mx(e,t,D(D({},Af(r)),n),void 0,!0),l=!("type"in t)||t.type==="root"?(o=e.root)==null?void 0:o.fields:((i=e.components[t.type])==null?void 0:i.fields)||Lx,c=Ox(l,a,n);return D(D({},a),c)}var Jl=Rx;z();var Ql=e=>u.jsx(Mf,D({},e)),Fx=({config:e,item:t,metadata:r,fieldTransforms:n})=>{const o=e.components[t.type],i=Jl(e,t,a=>u.jsx(Ql,B(D({},a),{config:e,metadata:r,fieldTransforms:n})),n);return u.jsx(o.render,B(D({},i),{puck:B(D({},i.puck),{metadata:r||{}})}))},Mf=v.forwardRef(function(t,r){const{props:{className:n,style:o,content:i,config:a,metadata:s,as:l,fieldTransforms:c},forwardableProps:d}=Xl(t),p=l??"div";return u.jsx(p,B(D({},d),{className:n,style:o,ref:r,children:i.map(f=>a.components[f.type]?u.jsx(Fx,{config:a,item:f,metadata:s,fieldTransforms:c},f.props.id):null)}))});const ld=e=>Symbol.iterator in e,cd=e=>"entries"in e,ud=(e,t)=>{const r=e instanceof Map?e:new Map(e.entries()),n=t instanceof Map?t:new Map(t.entries());if(r.size!==n.size)return!1;for(const[o,i]of r)if(!n.has(o)||!Object.is(i,n.get(o)))return!1;return!0},Nx=(e,t)=>{const r=e[Symbol.iterator](),n=t[Symbol.iterator]();let o=r.next(),i=n.next();for(;!o.done&&!i.done;){if(!Object.is(o.value,i.value))return!1;o=r.next(),i=n.next()}return!!o.done&&!!i.done};function Bx(e,t){return Object.is(e,t)?!0:typeof e!="object"||e===null||typeof t!="object"||t===null||Object.getPrototypeOf(e)!==Object.getPrototypeOf(t)?!1:ld(e)&&ld(t)?cd(e)&&cd(t)?ud(e,t):Nx(e,t):ud({entries:()=>Object.entries(e)},{entries:()=>Object.entries(t)})}function Je(e){const t=tn.useRef(void 0);return r=>{const n=e(r);return Bx(t.current,n)?t.current:t.current=n}}var $x=Symbol.for("preact-signals");function La(){if(fr>1)fr--;else{var e,t=!1;for((function(){var o=ua;for(ua=void 0;o!==void 0;){var i=o.S;if(i.v===o.v)for(var a=i.t;a!==void 0;a=a.x)a.i===o.i&&(a.i=i.i);o=o.o}})();Fo!==void 0;){var r=Fo;for(Fo=void 0,ca++;r!==void 0;){var n=r.u;if(r.u=void 0,r.f&=-3,!(8&r.f)&&Tf(r))try{r.c()}catch(o){t||(e=o,t=!0)}r=n}}if(ca=0,fr--,t)throw e}}function Be(e){if(fr>0)return e();Vs=++Hx,fr++;try{return e()}finally{La()}}var Ro,Le=void 0;function we(e){var t=Le,r=Ro;Le=void 0,Ro=void 0;try{return e()}finally{Le=t,Ro=r}}var Fo=void 0,fr=0,ca=0,Hx=0,Vs=0,ua=void 0,da=0;function Df(e){if(Le!==void 0){var t=e.n;if(t===void 0||t.t!==Le)return t={i:0,S:e,p:Le.s,n:void 0,t:Le,e:void 0,x:void 0,r:t},Le.s!==void 0&&(Le.s.n=t),Le.s=t,e.n=t,32&Le.f&&e.S(t),t;if(t.i===-1)return t.i=0,t.n!==void 0&&(t.n.p=t.p,t.p!==void 0&&(t.p.n=t.n),t.p=Le.s,t.n=void 0,Le.s.n=t,Le.s=t),t}}function mt(e,t){this.v=e,this.i=0,this.n=void 0,this.t=void 0,this.l=0,this.W=t==null?void 0:t.watched,this.Z=t==null?void 0:t.unwatched,this.name=t==null?void 0:t.name}mt.prototype.brand=$x;mt.prototype.h=function(){return!0};mt.prototype.S=function(e){var t=this,r=this.t;r!==e&&e.e===void 0&&(e.x=r,this.t=e,r!==void 0?r.e=e:we(function(){var n;(n=t.W)==null||n.call(t)}))};mt.prototype.U=function(e){var t=this;if(this.t!==void 0){var r=e.e,n=e.x;r!==void 0&&(r.x=n,e.e=void 0),n!==void 0&&(n.e=r,e.x=void 0),e===this.t&&(this.t=n,n===void 0&&we(function(){var o;(o=t.Z)==null||o.call(t)}))}};mt.prototype.subscribe=function(e){var t=this;return wt(function(){var r=t.value;we(function(){return e(r)})},{name:"sub"})};mt.prototype.valueOf=function(){return this.value};mt.prototype.toString=function(){return this.value+""};mt.prototype.toJSON=function(){return this.value};mt.prototype.peek=function(){var e=this;return we(function(){return e.value})};Object.defineProperty(mt.prototype,"value",{get:function(){var e=Df(this);return e!==void 0&&(e.i=this.i),this.v},set:function(e){if(e!==this.v){if(ca>100)throw new Error("Cycle detected");(function(r){fr!==0&&ca===0&&r.l!==Vs&&(r.l=Vs,ua={S:r,v:r.v,i:r.i,o:ua})})(this),this.v=e,this.i++,da++,fr++;try{for(var t=this.t;t!==void 0;t=t.x)t.t.N()}finally{La()}}}});function Kn(e,t){return new mt(e,t)}function Tf(e){for(var t=e.s;t!==void 0;t=t.n)if(t.S.i!==t.i||!t.S.h()||t.S.i!==t.i)return!0;return!1}function Of(e){for(var t=e.s;t!==void 0;t=t.n){var r=t.S.n;if(r!==void 0&&(t.r=r),t.S.n=t,t.i=-1,t.n===void 0){e.s=t;break}}}function Lf(e){for(var t=e.s,r=void 0;t!==void 0;){var n=t.p;t.i===-1?(t.S.U(t),n!==void 0&&(n.n=t.n),t.n!==void 0&&(t.n.p=n)):r=t,t.S.n=t.r,t.r!==void 0&&(t.r=void 0),t=n}e.s=r}function un(e,t){mt.call(this,void 0,t),this.x=e,this.s=void 0,this.g=da-1,this.f=4}un.prototype=new mt;un.prototype.h=function(){if(this.f&=-3,1&this.f)return!1;if((36&this.f)==32||(this.f&=-5,this.g===da))return!0;if(this.g=da,this.f|=1,this.i>0&&!Tf(this))return this.f&=-2,!0;var e=Le;try{Of(this),Le=this;var t=this.x();(16&this.f||this.v!==t||this.i===0)&&(this.v=t,this.f&=-17,this.i++)}catch(r){this.v=r,this.f|=16,this.i++}return Le=e,Lf(this),this.f&=-2,!0};un.prototype.S=function(e){if(this.t===void 0){this.f|=36;for(var t=this.s;t!==void 0;t=t.n)t.S.S(t)}mt.prototype.S.call(this,e)};un.prototype.U=function(e){if(this.t!==void 0&&(mt.prototype.U.call(this,e),this.t===void 0)){this.f&=-33;for(var t=this.s;t!==void 0;t=t.n)t.S.U(t)}};un.prototype.N=function(){if(!(2&this.f)){this.f|=6;for(var e=this.t;e!==void 0;e=e.x)e.t.N()}};Object.defineProperty(un.prototype,"value",{get:function(){if(1&this.f)throw new Error("Cycle detected");var e=Df(this);if(this.h(),e!==void 0&&(e.i=this.i),16&this.f)throw this.v;return this.v}});function dd(e,t){return new un(e,t)}function Rf(e){var t=e.j;if(e.j=void 0,typeof t=="function"){fr++;var r=Le;Le=void 0;try{t()}catch(n){throw e.f&=-2,e.f|=8,ec(e),n}finally{Le=r,La()}}}function ec(e){for(var t=e.s;t!==void 0;t=t.n)t.S.U(t);e.x=void 0,e.s=void 0,Rf(e)}function qx(e){if(Le!==this)throw new Error("Out-of-order effect");Lf(this),Le=e,this.f&=-2;try{8&this.f&&ec(this)}finally{La()}}function Xn(e,t){this.x=e,this.j=void 0,this.s=void 0,this.u=void 0,this.f=32,this.name=t==null?void 0:t.name,Ro&&Ro.push(this)}Xn.prototype.c=function(){var e=this.S();try{if(8&this.f||this.x===void 0)return;var t=this.x();typeof t=="function"&&(this.j=t)}finally{e()}};Xn.prototype.S=function(){if(1&this.f)throw new Error("Cycle detected");this.f|=1,this.f&=-9,Rf(this),Of(this),fr++;var e=Le;return Le=this,qx.bind(this,e)};Xn.prototype.N=function(){2&this.f||(this.f|=2,this.u=Fo,Fo=this)};Xn.prototype.d=function(){this.f|=8,1&this.f||ec(this)};Xn.prototype.dispose=function(){this.d()};function wt(e,t){var r=new Xn(e,t);try{r.c()}catch(o){throw r.d(),o}var n=r.d.bind(r);return n[Symbol.dispose]=n,n}var Wx=Object.create,tc=Object.defineProperty,Vx=Object.defineProperties,Zx=Object.getOwnPropertyDescriptor,Ux=Object.getOwnPropertyDescriptors,pd=Object.getOwnPropertySymbols,Gx=Object.prototype.hasOwnProperty,Yx=Object.prototype.propertyIsEnumerable,Kx=(e,t)=>(t=Symbol[e])?t:Symbol.for("Symbol."+e),Jn=e=>{throw TypeError(e)},Zs=(e,t,r)=>t in e?tc(e,t,{enumerable:!0,configurable:!0,writable:!0,value:r}):e[t]=r,Xx=(e,t)=>{for(var r in t||(t={}))Gx.call(t,r)&&Zs(e,r,t[r]);if(pd)for(var r of pd(t))Yx.call(t,r)&&Zs(e,r,t[r]);return e},Jx=(e,t)=>Vx(e,Ux(t)),fd=(e,t)=>tc(e,"name",{value:t,configurable:!0}),Qx=e=>{var t;return[,,,Wx((t=void 0)!=null?t:null)]},Ff=["class","method","getter","setter","accessor","field","value","get","set"],yo=e=>e!==void 0&&typeof e!="function"?Jn("Function expected"):e,ek=(e,t,r,n,o)=>({kind:Ff[e],name:t,metadata:n,addInitializer:i=>r._?Jn("Already initialized"):o.push(yo(i||null))}),Nf=(e,t)=>Zs(t,Kx("metadata"),e[3]),Hr=(e,t,r,n)=>{for(var o=0,i=e[t>>1],a=i&&i.length;o<a;o++)t&1?i[o].call(r):n=i[o].call(r,n);return n},Qn=(e,t,r,n,o,i)=>{var a,s,l,c,d,p=t&7,f=!!(t&8),g=!!(t&16),h=p>3?e.length+1:p?f?1:2:0,_=Ff[p+5],y=p>3&&(e[h-1]=[]),S=e[h]||(e[h]=[]),I=p&&(!g&&!f&&(o=o.prototype),p<5&&(p>3||!g)&&Zx(p<4?o:{get[r](){return Tt(this,i)},set[r](b){return Er(this,i,b)}},r));p?g&&p<4&&fd(i,(p>2?"set ":p>1?"get ":"")+r):fd(o,r);for(var m=n.length-1;m>=0;m--)c=ek(p,r,l={},e[3],S),p&&(c.static=f,c.private=g,d=c.access={has:g?b=>tk(o,b):b=>r in b},p^3&&(d.get=g?b=>(p^1?Tt:rk)(b,o,p^4?i:I.get):b=>b[r]),p>2&&(d.set=g?(b,E)=>Er(b,o,E,p^4?i:I.set):(b,E)=>b[r]=E)),s=(0,n[m])(p?p<4?g?i:I[_]:p>4?void 0:{get:I.get,set:I.set}:o,c),l._=1,p^4||s===void 0?yo(s)&&(p>4?y.unshift(s):p?g?i=s:I[_]=s:o=s):typeof s!="object"||s===null?Jn("Object expected"):(yo(a=s.get)&&(I.get=a),yo(a=s.set)&&(I.set=a),yo(a=s.init)&&y.unshift(a));return p||Nf(e,o),I&&tc(o,r,I),g?p^4?i:I:o},rc=(e,t,r)=>t.has(e)||Jn("Cannot "+r),tk=(e,t)=>Object(t)!==t?Jn('Cannot use the "in" operator on this value'):e.has(t),Tt=(e,t,r)=>(rc(e,t,"read from private field"),r?r.call(e):t.get(e)),xo=(e,t,r)=>t.has(e)?Jn("Cannot add the same private member more than once"):t instanceof WeakSet?t.add(e):t.set(e,r),Er=(e,t,r,n)=>(rc(e,t,"write to private field"),n?n.call(e,r):t.set(e,r),r),rk=(e,t,r)=>(rc(e,t,"access private method"),r);function Us(e,t){if(t){let r;return dd(()=>{const n=e();return n&&r&&t(r,n)?r:(r=n,n)})}return dd(e)}function Zt(e,t){if(Object.is(e,t))return!0;if(e===null||t===null)return!1;if(typeof e=="function"&&typeof t=="function")return e===t;if(e instanceof Set&&t instanceof Set){if(e.size!==t.size)return!1;for(const r of e)if(!t.has(r))return!1;return!0}if(Array.isArray(e))return!Array.isArray(t)||e.length!==t.length?!1:!e.some((n,o)=>!Zt(n,t[o]));if(typeof e=="object"&&typeof t=="object"){const r=Object.keys(e),n=Object.keys(t);return r.length!==n.length?!1:!r.some(i=>!Zt(e[i],t[i]))}return!1}function Se({get:e},t){return{init(r){return Kn(r)},get(){return e.call(this).value},set(r){const n=e.call(this);n.peek()!==r&&(n.value=r)}}}function qe(e,t){const r=new WeakMap;return function(){let n=r.get(this);return n||(n=Us(e.bind(this)),r.set(this,n)),n.value}}function ns(e=!0){return function(t,r){r.addInitializer(function(){const n=r.kind==="field"?this:r.static?this:Object.getPrototypeOf(this),o=Object.getOwnPropertyDescriptor(n,r.name);o&&Object.defineProperty(n,r.name,Jx(Xx({},o),{enumerable:e}))})}}function ui(...e){const t=e.map(r=>wt(r));return()=>t.forEach(r=>r())}var Bf,$f,Hf,qf,Wf,Vf,ft,nc,os,Gs,Ys,at,oc,is,Zf,Ks,ic,as,Xs,Js;Vf=[Se],Wf=[Se],qf=[Se],Hf=[ns()],$f=[ns()],Bf=[ns()];var dn=class{constructor(e,t=Object.is){this.defaultValue=e,this.equals=t,Hr(ft,5,this),xo(this,at),xo(this,nc,Hr(ft,8,this)),Hr(ft,11,this),xo(this,oc,Hr(ft,12,this)),Hr(ft,15,this),xo(this,ic,Hr(ft,16,this)),Hr(ft,19,this),this.reset=this.reset.bind(this),this.reset()}get current(){return Tt(this,at,Xs)}get initial(){return Tt(this,at,Gs)}get previous(){return Tt(this,at,Zf)}set current(e){const t=we(()=>Tt(this,at,Xs));e&&t&&this.equals(t,e)||Be(()=>{Tt(this,at,Gs)||Er(this,at,e,Ys),Er(this,at,t,Ks),Er(this,at,e,Js)})}reset(e=this.defaultValue){Be(()=>{Er(this,at,void 0,Ks),Er(this,at,e,Ys),Er(this,at,e,Js)})}};ft=Qx();nc=new WeakMap;at=new WeakSet;oc=new WeakMap;ic=new WeakMap;os=Qn(ft,20,"#initial",Vf,at,nc),Gs=os.get,Ys=os.set;is=Qn(ft,20,"#previous",Wf,at,oc),Zf=is.get,Ks=is.set;as=Qn(ft,20,"#current",qf,at,ic),Xs=as.get,Js=as.set;Qn(ft,2,"current",Hf,dn);Qn(ft,2,"initial",$f,dn);Qn(ft,2,"previous",Bf,dn);Nf(ft,dn);function ss(e){return we(()=>{const t={};for(const r in e)t[r]=e[r];return t})}var qr,nk=class{constructor(){xo(this,qr,new WeakMap)}get(e,t){var r;return e?(r=Tt(this,qr).get(e))==null?void 0:r.get(t):void 0}set(e,t,r){var n;if(e)return Tt(this,qr).has(e)||Tt(this,qr).set(e,new Map),(n=Tt(this,qr).get(e))==null?void 0:n.set(t,r)}clear(e){var t;return e?(t=Tt(this,qr).get(e))==null?void 0:t.clear():void 0}};qr=new WeakMap;var ok=Object.create,Uf=Object.defineProperty,ik=Object.getOwnPropertyDescriptor,hd=Object.getOwnPropertySymbols,ak=Object.prototype.hasOwnProperty,sk=Object.prototype.propertyIsEnumerable,Gf=(e,t)=>(t=Symbol[e])?t:Symbol.for("Symbol."+e),Ra=e=>{throw TypeError(e)},vd=Math.pow,Qs=(e,t,r)=>t in e?Uf(e,t,{enumerable:!0,configurable:!0,writable:!0,value:r}):e[t]=r,lk=(e,t)=>{for(var r in t||(t={}))ak.call(t,r)&&Qs(e,r,t[r]);if(hd)for(var r of hd(t))sk.call(t,r)&&Qs(e,r,t[r]);return e},ck=e=>{var t;return[,,,ok((t=e==null?void 0:e[Gf("metadata")])!=null?t:null)]},Yf=["class","method","getter","setter","accessor","field","value","get","set"],Kf=e=>e!==void 0&&typeof e!="function"?Ra("Function expected"):e,uk=(e,t,r,n,o)=>({kind:Yf[e],name:t,metadata:n,addInitializer:i=>r._?Ra("Already initialized"):o.push(Kf(i||null))}),dk=(e,t)=>Qs(t,Gf("metadata"),e[3]),pk=(e,t,r,n)=>{for(var o=0,i=e[t>>1],a=i&&i.length;o<a;o++)i[o].call(r);return n},Xf=(e,t,r,n,o,i)=>{for(var a,s,l,c,d=t&7,p=!1,f=!1,g=2,h=Yf[d+5],_=e[g]||(e[g]=[]),y=(o=o.prototype,ik(o,r)),S=n.length-1;S>=0;S--)l=uk(d,r,s={},e[3],_),l.static=p,l.private=f,c=l.access={has:I=>r in I},c.get=I=>I[r],a=(0,n[S])(y[h],l),s._=1,Kf(a)&&(y[h]=a);return y&&Uf(o,r,y),o},Jf=(e,t,r)=>t.has(e)||Ra("Cannot "+r),fk=(e,t,r)=>(Jf(e,t,"read from private field"),t.get(e)),hk=(e,t,r)=>t.has(e)?Ra("Cannot add the same private member more than once"):t instanceof WeakSet?t.add(e):t.set(e,r),vk=(e,t,r,n)=>(Jf(e,t,"write to private field"),t.set(e,r),r),ct=class el{constructor(t,r){this.x=t,this.y=r}static delta(t,r){return new el(t.x-r.x,t.y-r.y)}static distance(t,r){return Math.hypot(t.x-r.x,t.y-r.y)}static equals(t,r){return t.x===r.x&&t.y===r.y}static from({x:t,y:r}){return new el(t,r)}},Et=class Wr{constructor(t,r,n,o){this.left=t,this.top=r,this.width=n,this.height=o,this.scale={x:1,y:1}}get inverseScale(){return{x:1/this.scale.x,y:1/this.scale.y}}translate(t,r){const{top:n,left:o,width:i,height:a,scale:s}=this,l=new Wr(o+t,n+r,i,a);return l.scale=lk({},s),l}get boundingRectangle(){const{width:t,height:r,left:n,top:o,right:i,bottom:a}=this;return{width:t,height:r,left:n,top:o,right:i,bottom:a}}get center(){const{left:t,top:r,right:n,bottom:o}=this;return new ct((t+n)/2,(r+o)/2)}get area(){const{width:t,height:r}=this;return t*r}equals(t){if(!(t instanceof Wr))return!1;const{left:r,top:n,width:o,height:i}=this;return r===t.left&&n===t.top&&o===t.width&&i===t.height}containsPoint(t){const{top:r,left:n,bottom:o,right:i}=this;return r<=t.y&&t.y<=o&&n<=t.x&&t.x<=i}intersectionArea(t){return t instanceof Wr?gk(this,t):0}intersectionRatio(t){const{area:r}=this,n=this.intersectionArea(t);return n/(t.area+r-n)}get bottom(){const{top:t,height:r}=this;return t+r}get right(){const{left:t,width:r}=this;return t+r}get aspectRatio(){const{width:t,height:r}=this;return t/r}get corners(){return[{x:this.left,y:this.top},{x:this.right,y:this.top},{x:this.left,y:this.bottom},{x:this.right,y:this.bottom}]}static from({top:t,left:r,width:n,height:o}){return new Wr(r,t,n,o)}static delta(t,r,n={x:"center",y:"center"}){const o=(i,a)=>{const s=n[a],l=a==="x"?i.left:i.top,c=a==="x"?i.width:i.height;return s=="start"?l:s=="end"?l+c:l+c/2};return ct.delta({x:o(t,"x"),y:o(t,"y")},{x:o(r,"x"),y:o(r,"y")})}static intersectionRatio(t,r){return Wr.from(t).intersectionRatio(Wr.from(r))}};function gk(e,t){const r=Math.max(t.top,e.top),n=Math.max(t.left,e.left),o=Math.min(t.left+t.width,e.left+e.width),i=Math.min(t.top+t.height,e.top+e.height),a=o-n,s=i-r;return n<o&&r<i?a*s:0}var Qf,eh,tl,Ki,di,Fa=class extends(tl=dn,eh=[qe],Qf=[qe],tl){constructor(t){const r=ct.from(t);super(r,(n,o)=>ct.equals(n,o)),pk(di,5,this),hk(this,Ki,0),this.velocity={x:0,y:0}}get delta(){return ct.delta(this.current,this.initial)}get direction(){const{current:t,previous:r}=this;if(!r)return null;const n={x:t.x-r.x,y:t.y-r.y};return!n.x&&!n.y?null:Math.abs(n.x)>Math.abs(n.y)?n.x>0?"right":"left":n.y>0?"down":"up"}get current(){return super.current}set current(t){const{current:r}=this,n=ct.from(t),o={x:n.x-r.x,y:n.y-r.y},i=Date.now(),a=i-fk(this,Ki),s=l=>Math.round(l/a*100);Be(()=>{vk(this,Ki,i),this.velocity={x:s(o.x),y:s(o.y)},super.current=n})}reset(t=this.defaultValue){super.reset(ct.from(t)),this.velocity={x:0,y:0}}};di=ck(tl);Ki=new WeakMap;Xf(di,2,"delta",eh,Fa);Xf(di,2,"direction",Qf,Fa);dk(di,Fa);function rl({x:e,y:t},r){const n=Math.abs(e),o=Math.abs(t);return typeof r=="number"?Math.sqrt(vd(n,2)+vd(o,2))>r:"x"in r&&"y"in r?n>r.x&&o>r.y:"x"in r?n>r.x:"y"in r?o>r.y:!1}var th=(e=>(e.Horizontal="x",e.Vertical="y",e))(th||{}),rh=Object.values(th),mk=Object.create,ac=Object.defineProperty,_k=Object.defineProperties,bk=Object.getOwnPropertyDescriptor,yk=Object.getOwnPropertyDescriptors,pa=Object.getOwnPropertySymbols,nh=Object.prototype.hasOwnProperty,oh=Object.prototype.propertyIsEnumerable,ih=(e,t)=>(t=Symbol[e])?t:Symbol.for("Symbol."+e),eo=e=>{throw TypeError(e)},nl=(e,t,r)=>t in e?ac(e,t,{enumerable:!0,configurable:!0,writable:!0,value:r}):e[t]=r,sc=(e,t)=>{for(var r in t||(t={}))nh.call(t,r)&&nl(e,r,t[r]);if(pa)for(var r of pa(t))oh.call(t,r)&&nl(e,r,t[r]);return e},lc=(e,t)=>_k(e,yk(t)),gd=(e,t)=>ac(e,"name",{value:t,configurable:!0}),ah=(e,t)=>{var r={};for(var n in e)nh.call(e,n)&&t.indexOf(n)<0&&(r[n]=e[n]);if(e!=null&&pa)for(var n of pa(e))t.indexOf(n)<0&&oh.call(e,n)&&(r[n]=e[n]);return r},to=e=>{var t;return[,,,mk((t=e==null?void 0:e[ih("metadata")])!=null?t:null)]},sh=["class","method","getter","setter","accessor","field","value","get","set"],ko=e=>e!==void 0&&typeof e!="function"?eo("Function expected"):e,xk=(e,t,r,n,o)=>({kind:sh[e],name:t,metadata:n,addInitializer:i=>r._?eo("Already initialized"):o.push(ko(i||null))}),pn=(e,t)=>nl(t,ih("metadata"),e[3]),ge=(e,t,r,n)=>{for(var o=0,i=e[t>>1],a=i&&i.length;o<a;o++)t&1?i[o].call(r):n=i[o].call(r,n);return n},Ie=(e,t,r,n,o,i)=>{var a,s,l,c,d,p=t&7,f=!!(t&8),g=!!(t&16),h=p>3?e.length+1:p?f?1:2:0,_=sh[p+5],y=p>3&&(e[h-1]=[]),S=e[h]||(e[h]=[]),I=p&&(!g&&!f&&(o=o.prototype),p<5&&(p>3||!g)&&bk(p<4?o:{get[r](){return He(this,i)},set[r](b){return It(this,i,b)}},r));p?g&&p<4&&gd(i,(p>2?"set ":p>1?"get ":"")+r):gd(o,r);for(var m=n.length-1;m>=0;m--)c=xk(p,r,l={},e[3],S),p&&(c.static=f,c.private=g,d=c.access={has:g?b=>kk(o,b):b=>r in b},p^3&&(d.get=g?b=>(p^1?He:lh)(b,o,p^4?i:I.get):b=>b[r]),p>2&&(d.set=g?(b,E)=>It(b,o,E,p^4?i:I.set):(b,E)=>b[r]=E)),s=(0,n[m])(p?p<4?g?i:I[_]:p>4?void 0:{get:I.get,set:I.set}:o,c),l._=1,p^4||s===void 0?ko(s)&&(p>4?y.unshift(s):p?g?i=s:I[_]=s:o=s):typeof s!="object"||s===null?eo("Object expected"):(ko(a=s.get)&&(I.get=a),ko(a=s.set)&&(I.set=a),ko(a=s.init)&&y.unshift(a));return p||pn(e,o),I&&ac(o,r,I),g?p^4?i:I:o},cc=(e,t,r)=>t.has(e)||eo("Cannot "+r),kk=(e,t)=>Object(t)!==t?eo('Cannot use the "in" operator on this value'):e.has(t),He=(e,t,r)=>(cc(e,t,"read from private field"),r?r.call(e):t.get(e)),je=(e,t,r)=>t.has(e)?eo("Cannot add the same private member more than once"):t instanceof WeakSet?t.add(e):t.set(e,r),It=(e,t,r,n)=>(cc(e,t,"write to private field"),n?n.call(e,r):t.set(e,r),r),lh=(e,t,r)=>(cc(e,t,"access private method"),r);function ch(e,t){return{plugin:e,options:t}}function pi(e){return t=>ch(e,t)}function Xo(e){return typeof e=="function"?{plugin:e,options:void 0}:e}var uh,Jo,uc,Xi;uh=[Se];var ot=class{constructor(e,t){this.manager=e,this.options=t,je(this,uc,ge(Jo,8,this,!1)),ge(Jo,11,this),je(this,Xi,new Set)}enable(){this.disabled=!1}disable(){this.disabled=!0}isDisabled(){return we(()=>this.disabled)}configure(e){this.options=e}registerEffect(e){const t=wt(e.bind(this));return He(this,Xi).add(t),t}destroy(){He(this,Xi).forEach(e=>e())}static configure(e){return ch(this,e)}};Jo=to(null);uc=new WeakMap;Xi=new WeakMap;Ie(Jo,4,"disabled",uh,ot,uc);pn(Jo,ot);var fi=class extends ot{},Ji,ls=class{constructor(e){this.manager=e,this.instances=new Map,je(this,Ji,[])}get values(){return Array.from(this.instances.values())}set values(e){const t=e.map(Xo).reduce((n,o)=>{const i=n.find(({plugin:a})=>a===o.plugin);return i?(i.options=o.options,n):[...n,o]},[]),r=t.map(({plugin:n})=>n);for(const n of He(this,Ji))if(!r.includes(n)){if(n.prototype instanceof fi)continue;this.unregister(n)}for(const{plugin:n,options:o}of t)this.register(n,o);It(this,Ji,r)}get(e){return this.instances.get(e)}register(e,t){const r=this.instances.get(e);if(r)return r.options!==t&&(r.options=t),r;const n=new e(this.manager,t);return this.instances.set(e,n),n}unregister(e){const t=this.instances.get(e);t&&(t.destroy(),this.instances.delete(e))}destroy(){for(const e of this.instances.values())e.destroy();this.instances.clear()}};Ji=new WeakMap;function wk(e,t){return e.priority===t.priority?e.type===t.type?t.value-e.value:t.type-e.type:t.priority-e.priority}var ji=[],En,Cn,Sk=class extends ot{constructor(e){super(e),je(this,En),je(this,Cn),this.computeCollisions=this.computeCollisions.bind(this),It(this,Cn,Kn(ji)),this.destroy=ui(()=>{const t=this.computeCollisions(),r=we(()=>this.manager.dragOperation.position.current);if(t!==ji){const n=He(this,En);if(It(this,En,r),n&&r.x==n.x&&r.y==n.y)return}else It(this,En,void 0);He(this,Cn).value=t},()=>{const{dragOperation:t}=this.manager;t.status.initialized&&this.forceUpdate()})}forceUpdate(e=!0){we(()=>{e?He(this,Cn).value=this.computeCollisions():It(this,En,void 0)})}computeCollisions(e,t){const{registry:r,dragOperation:n}=this.manager,{source:o,shape:i,status:a}=n;if(!a.initialized||!i)return ji;const s=[],l=[];for(const c of e??r.droppables){if(c.disabled||o&&!c.accepts(o))continue;const d=t??c.collisionDetector;if(!d)continue;l.push(c),c.shape;const p=we(()=>d({droppable:c,dragOperation:n}));p&&(c.collisionPriority!=null&&(p.priority=c.collisionPriority),s.push(p))}return l.length===0?ji:(s.sort(wk),s)}get collisions(){return He(this,Cn).value}};En=new WeakMap;Cn=new WeakMap;var dh,ph,fh,dc,hh,Vt,pc,Rn,fc,hc;fh=[Se],ph=[Se],dh=[Se];var vr=class Vr{constructor(t,r){je(this,pc,ge(Vt,8,this)),ge(Vt,11,this),je(this,Rn),je(this,fc,ge(Vt,12,this)),ge(Vt,15,this),je(this,hc,ge(Vt,16,this)),ge(Vt,19,this);const{effects:n,id:o,data:i={},disabled:a=!1,register:s=!0}=t;let l=o;It(this,Rn,Kn(o)),this.manager=r,this.data=i,this.disabled=a,this.effects=()=>{var c;return[()=>{const{id:d,manager:p}=this;if(d!==l)return l=d,p==null||p.registry.register(this),()=>p==null?void 0:p.registry.unregister(this)},...(c=n==null?void 0:n())!=null?c:[]]},this.register=this.register.bind(this),this.unregister=this.unregister.bind(this),this.destroy=this.destroy.bind(this),r&&s&&queueMicrotask(this.register)}get id(){var t,r;const n=He(this,Rn).value;return(r=(t=Vr.pendingIdChanges)==null?void 0:t.get(this))!=null?r:n}set id(t){var r,n;const o=(n=(r=Vr.pendingIdChanges)==null?void 0:r.get(this))!=null?n:He(this,Rn).peek();t!==o&&(Vr.pendingIdChanges||(Vr.pendingIdChanges=new Map,queueMicrotask(()=>{var i;return lh(i=Vr,dc,hh).call(i)})),Vr.pendingIdChanges.set(this,t))}register(){var t;return(t=this.manager)==null?void 0:t.registry.register(this)}unregister(){var t;(t=this.manager)==null||t.registry.unregister(this)}destroy(){var t;(t=this.manager)==null||t.registry.unregister(this)}};Vt=to(null);dc=new WeakSet;hh=function(){const e=vr.pendingIdChanges;vr.pendingIdChanges=null,e&&Be(()=>{for(const[t,r]of e)He(t,Rn).value=r})};pc=new WeakMap;Rn=new WeakMap;fc=new WeakMap;hc=new WeakMap;Ie(Vt,4,"manager",fh,vr,pc);Ie(Vt,4,"data",ph,vr,fc);Ie(Vt,4,"disabled",dh,vr,hc);je(vr,dc);pn(Vt,vr);vr.pendingIdChanges=null;var Na=vr,md=class{constructor(){this.map=Kn(new Map),this.cleanupFunctions=new WeakMap,this.register=(e,t)=>{const r=this.map.peek(),n=r.get(e),o=()=>this.unregister(e,t);if(n===t)return o;if(n&&n.id===e){const s=this.cleanupFunctions.get(n);s==null||s(),this.cleanupFunctions.delete(n)}const i=new Map(r);for(const[s,l]of r)if(l===t&&s!==e){i.delete(s);break}i.set(e,t),this.map.value=i;const a=ui(...t.effects());return this.cleanupFunctions.set(t,a),o},this.unregister=(e,t)=>{const r=this.map.peek();if(r.get(e)!==t)return;const n=this.cleanupFunctions.get(t);n==null||n(),this.cleanupFunctions.delete(t);const o=new Map(r);o.delete(e),this.map.value=o}}[Symbol.iterator](){return this.map.peek().values()}get value(){return this.map.value.values()}has(e){return this.map.value.has(e)}get(e){return this.map.value.get(e)}destroy(){for(const e of this){const t=this.cleanupFunctions.get(e);t==null||t(),e.destroy()}this.map.value=new Map}},vh,gh,mh,_h,bh,yh,ol,ht,vc,gc,mc,ar=class extends(ol=Na,yh=[Se],bh=[Se],_h=[Se],mh=[qe],gh=[qe],vh=[qe],ol){constructor(t,r){var n=t,{modifiers:o,type:i,sensors:a,plugins:s,effects:l}=n,c=ah(n,["modifiers","type","sensors","plugins","effects"]);super(lc(sc({},c),{effects:()=>{var d;return[...(d=l==null?void 0:l())!=null?d:[],()=>{const{manager:p,plugins:f}=this;if(!(!p||!f))for(const g of f){const{plugin:h}=Xo(g);p.registry.plugins.register(h)}}]}}),r),ge(ht,5,this),je(this,vc,ge(ht,8,this)),ge(ht,11,this),je(this,gc,ge(ht,12,this)),ge(ht,15,this),je(this,mc,ge(ht,16,this,this.isDragSource?"dragging":"idle")),ge(ht,19,this),this.type=i,this.sensors=a,this.modifiers=o,this.alignment=c.alignment,this.plugins=s}pluginConfig(t){if(this.plugins)for(const r of this.plugins){const n=Xo(r);if(n.plugin===t)return n.options}}get isDropping(){return this.status==="dropping"&&this.isDragSource}get isDragging(){return this.status==="dragging"&&this.isDragSource}get isDragSource(){var t,r;return((r=(t=this.manager)==null?void 0:t.dragOperation.source)==null?void 0:r.id)===this.id}};ht=to(ol);vc=new WeakMap;gc=new WeakMap;mc=new WeakMap;Ie(ht,4,"type",yh,ar,vc);Ie(ht,4,"modifiers",bh,ar,gc);Ie(ht,4,"status",_h,ar,mc);Ie(ht,2,"isDropping",mh,ar);Ie(ht,2,"isDragging",gh,ar);Ie(ht,2,"isDragSource",vh,ar);pn(ht,ar);var xh,kh,wh,Sh,Ih,zh,il,Ye,_c,bc,yc,xc,kc,sr=class extends(il=Na,zh=[Se],Ih=[Se],Sh=[Se],wh=[Se],kh=[Se],xh=[qe],il){constructor(t,r){var n=t,{accept:o,collisionDetector:i,collisionPriority:a,type:s}=n,l=ah(n,["accept","collisionDetector","collisionPriority","type"]);super(l,r),ge(Ye,5,this),je(this,_c,ge(Ye,8,this)),ge(Ye,11,this),je(this,bc,ge(Ye,12,this)),ge(Ye,15,this),je(this,yc,ge(Ye,16,this)),ge(Ye,19,this),je(this,xc,ge(Ye,20,this)),ge(Ye,23,this),je(this,kc,ge(Ye,24,this)),ge(Ye,27,this),this.accept=o,this.collisionDetector=i,this.collisionPriority=a,this.type=s}accepts(t){const{accept:r}=this;return r?typeof r=="function"?r(t):t.type?Array.isArray(r)?r.includes(t.type):t.type===r:!1:!0}get isDropTarget(){var t,r;return((r=(t=this.manager)==null?void 0:t.dragOperation.target)==null?void 0:r.id)===this.id}};Ye=to(il);_c=new WeakMap;bc=new WeakMap;yc=new WeakMap;xc=new WeakMap;kc=new WeakMap;Ie(Ye,4,"accept",zh,sr,_c);Ie(Ye,4,"type",Ih,sr,bc);Ie(Ye,4,"collisionDetector",Sh,sr,yc);Ie(Ye,4,"collisionPriority",wh,sr,xc);Ie(Ye,4,"shape",kh,sr,kc);Ie(Ye,2,"isDropTarget",xh,sr);pn(Ye,sr);var Ik=class{constructor(){this.registry=new Map}addEventListener(e,t){const{registry:r}=this,n=new Set(r.get(e));return n.add(t),r.set(e,n),()=>this.removeEventListener(e,t)}removeEventListener(e,t){const{registry:r}=this,n=new Set(r.get(e));n.delete(t),r.set(e,n)}dispatch(e,...t){const{registry:r}=this,n=r.get(e);if(n)for(const o of n)o(...t)}},zk=class extends Ik{constructor(e){super(),this.manager=e}dispatch(e,t){const r=[t,this.manager];super.dispatch(e,...r)}};function Qi(e,t=!0){let r=!1;return lc(sc({},e),{cancelable:t,get defaultPrevented(){return r},preventDefault(){t&&(r=!0)}})}var Ek=class extends fi{constructor(e){super(e);const t=(n,o)=>n.map(({id:i})=>i).join("")===o.map(({id:i})=>i).join("");let r=[];this.destroy=ui(()=>{const{dragOperation:n,collisionObserver:o}=e;n.status.initializing&&(r=[],o.enable())},()=>{const{collisionObserver:n,monitor:o}=e,{collisions:i}=n;if(n.isDisabled()||Na.pendingIdChanges)return;const a=Qi({collisions:i});if(o.dispatch("collision",a),a.defaultPrevented||t(i,r))return;r=i;const[s]=i;we(()=>{var l;(s==null?void 0:s.id)!==((l=e.dragOperation.target)==null?void 0:l.id)&&(n.disable(),e.actions.setDropTarget(s==null?void 0:s.id).then(()=>{n.enable()}))})})}},Ot=(e=>(e[e.Lowest=0]="Lowest",e[e.Low=1]="Low",e[e.Normal=2]="Normal",e[e.High=3]="High",e[e.Highest=4]="Highest",e))(Ot||{}),lr=(e=>(e[e.Collision=0]="Collision",e[e.ShapeIntersection=1]="ShapeIntersection",e[e.PointerIntersection=2]="PointerIntersection",e))(lr||{}),Eh,Ch,jh,Ah,Ph,Mh,Dh,Rt,wc;Dh=[Se],Mh=[qe],Ph=[qe],Ah=[qe],jh=[qe],Ch=[qe],Eh=[qe];var mr=class{constructor(){ge(Rt,5,this),je(this,wc,ge(Rt,8,this,"idle")),ge(Rt,11,this)}get current(){return this.value}get idle(){return this.value==="idle"}get initializing(){return this.value==="initializing"}get initialized(){const{value:e}=this;return e!=="idle"&&e!=="initialization-pending"}get dragging(){return this.value==="dragging"}get dropped(){return this.value==="dropped"}set(e){this.value=e}};Rt=to(null);wc=new WeakMap;Ie(Rt,4,"value",Dh,mr,wc);Ie(Rt,2,"current",Mh,mr);Ie(Rt,2,"idle",Ph,mr);Ie(Rt,2,"initializing",Ah,mr);Ie(Rt,2,"initialized",jh,mr);Ie(Rt,2,"dragging",Ch,mr);Ie(Rt,2,"dropped",Eh,mr);pn(Rt,mr);var Ck=class{constructor(e){this.manager=e}setDragSource(e){const{dragOperation:t}=this.manager;t.sourceIdentifier=typeof e=="string"||typeof e=="number"?e:e.id}setDropTarget(e){return we(()=>{const{dragOperation:t}=this.manager,r=e??null;if(t.targetIdentifier===r)return Promise.resolve(!1);t.targetIdentifier=r;const n=Qi({operation:t.snapshot()});return t.status.dragging&&this.manager.monitor.dispatch("dragover",n),this.manager.renderer.rendering.then(()=>n.defaultPrevented)})}start(e){return we(()=>{const{dragOperation:t}=this.manager;if(e.source!=null&&this.setDragSource(e.source),!t.source)throw new Error("Cannot start a drag operation without a drag source");if(!t.status.idle)throw new Error("Cannot start a drag operation while another is active");const n=new AbortController,{event:o,coordinates:i}=e;Be(()=>{t.status.set("initialization-pending"),t.shape=null,t.canceled=!1,t.activatorEvent=o??null,t.position.reset(i)});const a=Qi({operation:t.snapshot()});return this.manager.monitor.dispatch("beforedragstart",a),a.defaultPrevented?(t.reset(),n.abort(),n):(t.status.set("initializing"),t.controller=n,this.manager.renderer.rendering.then(()=>{if(n.signal.aborted)return;const{status:s}=t;s.current==="initializing"&&Be(()=>{t.status.set("dragging"),this.manager.monitor.dispatch("dragstart",{nativeEvent:o,operation:t.snapshot(),cancelable:!1})})}),n)})}move(e){return we(()=>{var t,r;const{dragOperation:n}=this.manager,{status:o,controller:i}=n;if(!o.dragging||!i||i.signal.aborted)return;const a=Qi({nativeEvent:e.event,operation:n.snapshot(),by:e.by,to:e.to},(t=e.cancelable)!=null?t:!0);((r=e.propagate)==null||r)&&this.manager.monitor.dispatch("dragmove",a),queueMicrotask(()=>{var s,l,c,d,p;if(a.defaultPrevented)return;const f=(p=e.to)!=null?p:{x:n.position.current.x+((l=(s=e.by)==null?void 0:s.x)!=null?l:0),y:n.position.current.y+((d=(c=e.by)==null?void 0:c.y)!=null?d:0)};n.position.current=f})})}stop(e={}){return we(()=>{var t,r;const{dragOperation:n}=this.manager,{controller:o}=n;if(!o||o.signal.aborted)return;let i;const a=()=>{const l={resume:()=>{},abort:()=>{}};return i=new Promise((c,d)=>{l.resume=c,l.abort=d}),l};o.abort();const s=()=>{this.manager.renderer.rendering.then(()=>{n.status.set("dropped");const l=we(()=>{var d;return((d=n.source)==null?void 0:d.status)==="dropping"}),c=()=>{n.controller===o&&(n.controller=void 0),n.reset()};if(l){const{source:d}=n,p=wt(()=>{(d==null?void 0:d.status)==="idle"&&(p(),c())})}else this.manager.renderer.rendering.then(c)})};n.canceled=(t=e.canceled)!=null?t:!1,this.manager.monitor.dispatch("dragend",{nativeEvent:e.event,operation:n.snapshot(),canceled:(r=e.canceled)!=null?r:!1,suspend:a}),i?i.then(s).catch(()=>n.reset()):s()})}},$n=class extends ot{constructor(e,t){super(e,t),this.manager=e,this.options=t}},jk=class extends AbortController{constructor(e,t){super(),this.constraints=e,this.onActivate=t,this.activated=!1;for(const r of e??[])r.controller=this}onEvent(e){var t;if(!this.activated)if((t=this.constraints)!=null&&t.length)for(const r of this.constraints)r.onEvent(e);else this.activate(e)}activate(e){this.activated||(this.activated=!0,this.onActivate(e))}abort(e){this.activated=!1,super.abort(e)}},ea,Th=class{constructor(e){this.options=e,je(this,ea)}set controller(e){It(this,ea,e),e.signal.addEventListener("abort",()=>this.abort())}activate(e){var t;(t=He(this,ea))==null||t.activate(e)}};ea=new WeakMap;var _d=class extends ot{constructor(e,t){super(e,t),this.manager=e,this.options=t}apply(e){return e.transform}},Ak=class{constructor(e){this.draggables=new md,this.droppables=new md,this.plugins=new ls(e),this.sensors=new ls(e),this.modifiers=new ls(e)}register(e,t){if(e instanceof ar)return this.draggables.register(e.id,e);if(e instanceof sr)return this.droppables.register(e.id,e);if(e.prototype instanceof _d)return this.modifiers.register(e,t);if(e.prototype instanceof $n)return this.sensors.register(e,t);if(e.prototype instanceof ot)return this.plugins.register(e,t);throw new Error("Invalid instance type")}unregister(e){if(e instanceof Na)return e instanceof ar?this.draggables.unregister(e.id,e):e instanceof sr?this.droppables.unregister(e.id,e):()=>{};if(e.prototype instanceof _d)return this.modifiers.unregister(e);if(e.prototype instanceof $n)return this.sensors.unregister(e);if(e.prototype instanceof ot)return this.plugins.unregister(e);throw new Error("Invalid instance type")}destroy(){this.draggables.destroy(),this.droppables.destroy(),this.plugins.destroy(),this.sensors.destroy(),this.modifiers.destroy()}},Oh,Lh,Rh,Fh,Nh,Bh,$h,Hh,qh,wo,ta,jn,Ne,Sc,Ic,zc,Ec,Cc,So;qh=[qe],Hh=[Se],$h=[Se],Bh=[Se],Nh=[Se],Fh=[Se],Rh=[qe],Lh=[qe],Oh=[qe];var Yt=class{constructor(e){ge(Ne,5,this),je(this,wo),je(this,ta),je(this,jn,new dn(void 0,(t,r)=>t&&r?t.equals(r):t===r)),this.status=new mr,je(this,Sc,ge(Ne,8,this,!1)),ge(Ne,11,this),je(this,Ic,ge(Ne,12,this,null)),ge(Ne,15,this),je(this,zc,ge(Ne,16,this,null)),ge(Ne,19,this),je(this,Ec,ge(Ne,20,this,null)),ge(Ne,23,this),je(this,Cc,ge(Ne,24,this,[])),ge(Ne,27,this),this.position=new Fa({x:0,y:0}),je(this,So,{x:0,y:0}),It(this,wo,e)}get shape(){const{current:e,initial:t,previous:r}=He(this,jn);return!e||!t?null:{current:e,initial:t,previous:r}}set shape(e){e?He(this,jn).current=e:He(this,jn).reset()}get source(){var e;const t=this.sourceIdentifier;if(t==null)return null;const r=He(this,wo).registry.draggables.get(t);return r&&It(this,ta,r),(e=r??He(this,ta))!=null?e:null}get target(){var e;const t=this.targetIdentifier;return t!=null&&(e=He(this,wo).registry.droppables.get(t))!=null?e:null}get transform(){const{x:e,y:t}=this.position.delta;let r={x:e,y:t};for(const n of this.modifiers)r=n.apply(lc(sc({},this.snapshot()),{transform:r}));return It(this,So,r),r}snapshot(){return we(()=>({source:this.source,target:this.target,activatorEvent:this.activatorEvent,transform:He(this,So),shape:this.shape?ss(this.shape):null,position:ss(this.position),status:ss(this.status),canceled:this.canceled}))}reset(){Be(()=>{this.status.set("idle"),this.sourceIdentifier=null,this.targetIdentifier=null,He(this,jn).reset(),this.position.reset({x:0,y:0}),It(this,So,{x:0,y:0}),this.modifiers=[]})}};Ne=to(null);wo=new WeakMap;ta=new WeakMap;jn=new WeakMap;Sc=new WeakMap;Ic=new WeakMap;zc=new WeakMap;Ec=new WeakMap;Cc=new WeakMap;So=new WeakMap;Ie(Ne,2,"shape",qh,Yt);Ie(Ne,4,"canceled",Hh,Yt,Sc);Ie(Ne,4,"activatorEvent",$h,Yt,Ic);Ie(Ne,4,"sourceIdentifier",Bh,Yt,zc);Ie(Ne,4,"targetIdentifier",Nh,Yt,Ec);Ie(Ne,4,"modifiers",Fh,Yt,Cc);Ie(Ne,2,"source",Rh,Yt);Ie(Ne,2,"target",Lh,Yt);Ie(Ne,2,"transform",Oh,Yt);pn(Ne,Yt);var Pk={get rendering(){return Promise.resolve()}};function Ut(e,t){return typeof e=="function"?e(t):e??t}var Mk=class{constructor(t){this.destroy=()=>{this.dragOperation.status.idle||this.actions.stop({canceled:!0}),this.dragOperation.modifiers.forEach(f=>f.destroy()),this.registry.destroy(),this.collisionObserver.destroy()};var r;const n=t??{},o=Ut(n.plugins,[]),i=Ut(n.sensors,[]),a=Ut(n.modifiers,[]),s=(r=n.renderer)!=null?r:Pk,l=new zk(this),c=new Ak(this);this.registry=c,this.monitor=l,this.renderer=s,this.actions=new Ck(this),this.dragOperation=new Yt(this),this.collisionObserver=new Sk(this),this.plugins=[Ek,...o],this.modifiers=a,this.sensors=i;const{destroy:d}=this,p=ui(()=>{var f,g,h;const _=we(()=>this.dragOperation.modifiers),y=this.modifiers;for(const S of _)y.includes(S)||S.destroy();this.dragOperation.modifiers=(h=(g=(f=this.dragOperation.source)==null?void 0:f.modifiers)==null?void 0:g.map(S=>{const{plugin:I,options:m}=Xo(S);return new I(this,m)}))!=null?h:y});this.destroy=()=>{p(),d()}}get plugins(){return this.registry.plugins.values}set plugins(t){this.registry.plugins.values=t}get modifiers(){return this.registry.modifiers.values}set modifiers(t){this.registry.modifiers.values=t}get sensors(){return this.registry.sensors.values}set sensors(t){this.registry.sensors.values=t}},Wh=e=>{throw TypeError(e)},jc=(e,t,r)=>t.has(e)||Wh("Cannot "+r),ve=(e,t,r)=>(jc(e,t,"read from private field"),t.get(e)),yt=(e,t,r)=>t.has(e)?Wh("Cannot add the same private member more than once"):t instanceof WeakSet?t.add(e):t.set(e,r),St=(e,t,r,n)=>(jc(e,t,"write to private field"),t.set(e,r),r),Vh=(e,t,r)=>(jc(e,t,"access private method"),r);function Ba(e){return e?e instanceof KeyframeEffect?!0:"getKeyframes"in e&&typeof e.getKeyframes=="function":!1}function Zh(e,t){const r=e.getAnimations();let n=null;for(const o of r){if(o.playState!=="running")continue;const{effect:i}=o,s=(Ba(i)?i.getKeyframes():[]).filter(t);s.length>0&&(n=[s[s.length-1],o])}return n}function $a(e){const{width:t,height:r,top:n,left:o,bottom:i,right:a}=e.getBoundingClientRect();return{width:t,height:r,top:n,left:o,bottom:i,right:a}}function Ac(e){const t=Object.prototype.toString.call(e);return t==="[object Window]"||t==="[object global]"}function hi(e){return"nodeType"in e}function Ct(e){var t,r,n;return e?Ac(e)?e:hi(e)?"defaultView"in e?(t=e.defaultView)!=null?t:window:(n=(r=e.ownerDocument)==null?void 0:r.defaultView)!=null?n:window:window:window}function Pc(e){const{Document:t}=Ct(e);return e instanceof t||"nodeType"in e&&e.nodeType===Node.DOCUMENT_NODE}function Or(e){return!e||Ac(e)?!1:e instanceof Ct(e).HTMLElement||"namespaceURI"in e&&typeof e.namespaceURI=="string"&&e.namespaceURI.endsWith("html")}function Uh(e){return e instanceof Ct(e).SVGElement||"namespaceURI"in e&&typeof e.namespaceURI=="string"&&e.namespaceURI.endsWith("svg")}function ro(e){return e?Ac(e)?e.document:hi(e)?Pc(e)?e:Or(e)||Uh(e)?e.ownerDocument:document:document:document}function Dk(e){var t,r,n,o;const{documentElement:i}=ro(e),a=Ct(e).visualViewport,s=(t=a==null?void 0:a.width)!=null?t:i.clientWidth,l=(r=a==null?void 0:a.height)!=null?r:i.clientHeight,c=(n=a==null?void 0:a.offsetTop)!=null?n:0,d=(o=a==null?void 0:a.offsetLeft)!=null?o:0;return{top:c,left:d,right:d+s,bottom:c+l,width:s,height:l}}function Tk(e,t){if(Ok(e)&&e.open===!1)return!1;const{overflow:r,overflowX:n,overflowY:o}=getComputedStyle(e);return r==="visible"&&n==="visible"&&o==="visible"}function Ok(e){return e.tagName==="DETAILS"}function Qo(e,t=e.getBoundingClientRect(),r=0){var n,o,i,a,s;let l=t;const{ownerDocument:c}=e,d=(n=c.defaultView)!=null?n:window;let p=e.parentElement;for(;p&&p!==c.documentElement;){if(!Tk(p)){const m=p.getBoundingClientRect(),b=r*(m.bottom-m.top),E=r*(m.right-m.left),x=r*(m.bottom-m.top),A=r*(m.right-m.left);l={top:Math.max(l.top,m.top-b),right:Math.min(l.right,m.right+E),bottom:Math.min(l.bottom,m.bottom+x),left:Math.max(l.left,m.left-A),width:0,height:0},l.width=l.right-l.left,l.height=l.bottom-l.top}p=p.parentElement}const f=d.visualViewport,g=(o=f==null?void 0:f.offsetTop)!=null?o:0,h=(i=f==null?void 0:f.offsetLeft)!=null?i:0,_=(a=f==null?void 0:f.width)!=null?a:d.innerWidth,y=(s=f==null?void 0:f.height)!=null?s:d.innerHeight,S=r*y,I=r*_;return l={top:Math.max(l.top,g-S),right:Math.min(l.right,h+_+I),bottom:Math.min(l.bottom,g+y+S),left:Math.max(l.left,h-I),width:0,height:0},l.width=l.right-l.left,l.height=l.bottom-l.top,l.width<0&&(l.width=0),l.height<0&&(l.height=0),l}function Hn(e){return{x:e.clientX,y:e.clientY}}var Gh=typeof window<"u"&&typeof window.document<"u"&&typeof window.document.createElement<"u";function al(e=document,t=new Set){if(t.has(e))return[];t.add(e);const r=[e];for(const n of Array.from(e.querySelectorAll("iframe, frame")))try{const o=n.contentDocument;o&&!t.has(o)&&r.push(...al(o,t))}catch{}try{const n=e.defaultView;if(n&&n!==window.top){const o=n.parent;o&&o.document&&o.document!==e&&r.push(...al(o.document,t))}}catch{}return r}function Mc(){return/^((?!chrome|android).)*safari/i.test(navigator.userAgent)}function Yh(){var e,t;const r=Mc()?window.visualViewport:null;return{x:(e=r==null?void 0:r.offsetLeft)!=null?e:0,y:(t=r==null?void 0:r.offsetTop)!=null?t:0}}function Dc(e){return!e||!hi(e)?!1:e instanceof Ct(e).ShadowRoot}function fa(e){if(e&&hi(e)){let t=e.getRootNode();if(Dc(t))return t;if(t instanceof Document)return t}return ro(e)}function Tc(e){return e.matchMedia("(prefers-reduced-motion: reduce)").matches}function Lk(e){const t="input, textarea, select, canvas, [contenteditable]",r=e.cloneNode(!0),n=Array.from(e.querySelectorAll(t));return Array.from(r.querySelectorAll(t)).forEach((i,a)=>{const s=n[a];if(bd(i)&&bd(s)&&(i.type!=="file"&&(i.value=s.value),i.type==="radio"&&i.name&&(i.name=`Cloned__${i.name}`)),yd(i)&&yd(s)&&s.width>0&&s.height>0){const l=i.getContext("2d");l==null||l.drawImage(s,0,0)}}),r}function bd(e){return"value"in e}function yd(e){return e.tagName==="CANVAS"}function Kh(e,{x:t,y:r}){const n=e.elementFromPoint(t,r);if(Rk(n)){const{contentDocument:o}=n;if(o){const{left:i,top:a}=n.getBoundingClientRect();return Kh(o,{x:t-i,y:r-a})}}return n}function Rk(e){return(e==null?void 0:e.tagName)==="IFRAME"}var sl=new WeakMap;function Fk(e){return!!e.closest(`
      input:not([disabled]),
      select:not([disabled]),
      textarea:not([disabled]),
      button:not([disabled]),
      a[href],
      [contenteditable]:not([contenteditable="false"])
    `)}var Xh=class{constructor(){this.entries=new Set,this.clear=()=>{for(const e of this.entries){const[t,{type:r,listener:n,options:o}]=e;t.removeEventListener(r,n,o)}this.entries.clear()}}bind(e,t){const r=Array.isArray(e)?e:[e],n=Array.isArray(t)?t:[t],o=[];for(const a of r)for(const s of n){const{type:l,listener:c,options:d}=s,p=[a,s];a.addEventListener(l,c,d),this.entries.add(p),o.push(p)}const i=this.entries;return function(){for(const s of o){const[l,{type:c,listener:d,options:p}]=s;l.removeEventListener(c,d,p),i.delete(s)}}}};function qn(e){const t=e==null?void 0:e.ownerDocument.defaultView;if(t&&t.self!==t.parent)return t.frameElement}function Nk(e){const t=new Set;let r=qn(e);for(;r;)t.add(r),r=qn(r);return t}function Bk(e,t){const r=setTimeout(e,t);return()=>clearTimeout(r)}function Jh(e,t){const r=()=>performance.now();let n,o;return function(...i){const a=this;o?(n==null||n(),n=Bk(()=>{e.apply(a,i),o=r()},t-(r()-o))):(e.apply(a,i),o=r())}}function $k(e,t){return e===t?!0:!e||!t?!1:e.top==t.top&&e.left==t.left&&e.right==t.right&&e.bottom==t.bottom}function Hk(e,t=e.getBoundingClientRect()){const{width:r,height:n}=Qo(e,t);return r>0&&n>0}var qk=Gh?ResizeObserver:class{observe(){}unobserve(){}disconnect(){}},ra,Wk=class extends qk{constructor(e){super(t=>{if(!ve(this,ra)){St(this,ra,!0);return}e(t,this)}),yt(this,ra,!1)}};ra=new WeakMap;var xd=Array.from({length:100},(e,t)=>t/100),Qh=75,Zr,ha,Ir,Ur,Io,rt,No,zo,va,ev,tv,rv=class{constructor(e,t,r={debug:!1,skipInitial:!1}){this.element=e,this.callback=t,yt(this,va),this.disconnect=()=>{var i,a,s;St(this,No,!0),(i=ve(this,Ir))==null||i.disconnect(),(a=ve(this,Ur))==null||a.disconnect(),ve(this,Io).disconnect(),(s=ve(this,rt))==null||s.remove()},yt(this,Zr,!0),yt(this,ha),yt(this,Ir),yt(this,Ur),yt(this,Io),yt(this,rt),yt(this,No,!1),yt(this,zo,Jh(()=>{var i,a,s;const{element:l}=this;if((i=ve(this,Ur))==null||i.disconnect(),ve(this,No)||!ve(this,Zr)||!l.isConnected)return;const c=(a=l.ownerDocument)!=null?a:document,{innerHeight:d,innerWidth:p}=(s=c.defaultView)!=null?s:window,f=l.getBoundingClientRect(),g=Qo(l,f),{top:h,left:_,bottom:y,right:S}=g,I=-Math.floor(h),m=-Math.floor(_),b=-Math.floor(p-S),E=-Math.floor(d-y),x=`${I}px ${b}px ${E}px ${m}px`;this.boundingClientRect=f,St(this,Ur,new IntersectionObserver(A=>{const[w]=A,{intersectionRect:j}=w;(w.intersectionRatio!==1?w.intersectionRatio:Et.intersectionRatio(j,Qo(l)))!==1&&ve(this,zo).call(this)},{threshold:xd,rootMargin:x,root:c})),ve(this,Ur).observe(l),Vh(this,va,ev).call(this)},Qh)),this.boundingClientRect=e.getBoundingClientRect(),St(this,Zr,Hk(e,this.boundingClientRect));let n=!0;this.callback=i=>{n&&(n=!1,r.skipInitial)||t(i)};const o=e.ownerDocument;r!=null&&r.debug&&(St(this,rt,document.createElement("div")),ve(this,rt).style.background="rgba(0,0,0,0.15)",ve(this,rt).style.position="fixed",ve(this,rt).style.pointerEvents="none",o.body.appendChild(ve(this,rt))),St(this,Io,new IntersectionObserver(i=>{var a,s;const l=i[i.length-1],{boundingClientRect:c,isIntersecting:d}=l,{width:p,height:f}=c,g=ve(this,Zr);St(this,Zr,d),!(!p&&!f)&&(g&&!d?((a=ve(this,Ur))==null||a.disconnect(),this.callback(null),(s=ve(this,Ir))==null||s.disconnect(),St(this,Ir,void 0),ve(this,rt)&&(ve(this,rt).style.visibility="hidden")):ve(this,zo).call(this),d&&!ve(this,Ir)&&(St(this,Ir,new Wk(ve(this,zo))),ve(this,Ir).observe(e)))},{threshold:xd,root:o})),ve(this,Zr)&&!r.skipInitial&&this.callback(this.boundingClientRect),ve(this,Io).observe(e)}};Zr=new WeakMap;ha=new WeakMap;Ir=new WeakMap;Ur=new WeakMap;Io=new WeakMap;rt=new WeakMap;No=new WeakMap;zo=new WeakMap;va=new WeakSet;ev=function(){ve(this,No)||(Vh(this,va,tv).call(this),!$k(this.boundingClientRect,ve(this,ha))&&(this.callback(this.boundingClientRect),St(this,ha,this.boundingClientRect)))};tv=function(){if(ve(this,rt)){const{top:e,left:t,width:r,height:n}=Qo(this.element);ve(this,rt).style.overflow="hidden",ve(this,rt).style.visibility="visible",ve(this,rt).style.top=`${Math.floor(e)}px`,ve(this,rt).style.left=`${Math.floor(t)}px`,ve(this,rt).style.width=`${Math.floor(r)}px`,ve(this,rt).style.height=`${Math.floor(n)}px`}};var Ai=new WeakMap,Pi=new WeakMap;function Vk(e,t){let r=Ai.get(e);return r||(r={disconnect:new rv(e,o=>{const i=Ai.get(e);i&&i.callbacks.forEach(a=>a(o))},{skipInitial:!0}).disconnect,callbacks:new Set}),r.callbacks.add(t),Ai.set(e,r),()=>{r.callbacks.delete(t),r.callbacks.size===0&&(Ai.delete(e),r.disconnect())}}function Zk(e,t){const r=new Set;for(const n of e){const o=Vk(n,t);r.add(o)}return()=>r.forEach(n=>n())}function Uk(e,t){var r;const n=e.ownerDocument;if(!Pi.has(n)){const a=new AbortController,s=new Set;document.addEventListener("scroll",l=>s.forEach(c=>c(l)),{capture:!0,passive:!0,signal:a.signal}),Pi.set(n,{disconnect:()=>a.abort(),listeners:s})}const{listeners:o,disconnect:i}=(r=Pi.get(n))!=null?r:{};return!o||!i?()=>{}:(o.add(t),()=>{o.delete(t),o.size===0&&(i(),Pi.delete(n))})}var Eo,Co,na,ll,Gk=class{constructor(e,t,r){this.callback=t,yt(this,Eo),yt(this,Co,!1),yt(this,na),yt(this,ll,Jh(a=>{if(!ve(this,Co)&&a.target&&"contains"in a.target&&typeof a.target.contains=="function"){for(const s of ve(this,na))if(a.target.contains(s)){this.callback(ve(this,Eo).boundingClientRect);break}}},Qh));const n=Nk(e),o=Zk(n,t),i=Uk(e,ve(this,ll));St(this,na,n),St(this,Eo,new rv(e,t,r)),this.disconnect=()=>{ve(this,Co)||(St(this,Co,!0),o(),i(),ve(this,Eo).disconnect())}}};Eo=new WeakMap;Co=new WeakMap;na=new WeakMap;ll=new WeakMap;function ei(e){return"showPopover"in e&&"hidePopover"in e&&typeof e.showPopover=="function"&&typeof e.hidePopover=="function"}function rn(e){try{ei(e)&&e.isConnected&&e.hasAttribute("popover")&&!e.matches(":popover-open")&&e.showPopover()}catch{}}function Yk(e){try{ei(e)&&e.isConnected&&e.hasAttribute("popover")&&e.matches(":popover-open")&&e.hidePopover()}catch{}}function kd(e){return!Gh||!e?!1:e===ro(e).scrollingElement}function nv(e){var t,r;const n=Ct(e),o=kd(e)?Dk(e):$a(e),i=n.visualViewport,a=kd(e)?{height:(t=i==null?void 0:i.height)!=null?t:n.innerHeight,width:(r=i==null?void 0:i.width)!=null?r:n.innerWidth}:{height:e.clientHeight,width:e.clientWidth},s={current:{x:e.scrollLeft,y:e.scrollTop},max:{x:e.scrollWidth-a.width,y:e.scrollHeight-a.height}},l=s.current.y<=0,c=s.current.x<=0,d=s.current.y>=s.max.y,p=s.current.x>=s.max.x;return{rect:o,position:s,isTop:l,isLeft:c,isBottom:d,isRight:p}}function Kk(e,t){const{isTop:r,isBottom:n,isLeft:o,isRight:i,position:a}=nv(e),{x:s,y:l}=t??{x:0,y:0},c=!r&&a.current.y+l>0,d=!n&&a.current.y+l<a.max.y,p=!o&&a.current.x+s>0,f=!i&&a.current.x+s<a.max.x;return{top:c,bottom:d,left:p,right:f,x:p||f,y:c||d}}var Oc=class{constructor(t){this.scheduler=t,this.pending=!1,this.tasks=new Set,this.resolvers=new Set,this.flush=()=>{const{tasks:r,resolvers:n}=this;this.pending=!1,this.tasks=new Set,this.resolvers=new Set;for(const o of r)o();for(const o of n)o()}}schedule(t){return this.tasks.add(t),this.pending||(this.pending=!0,this.scheduler(this.flush)),new Promise(r=>this.resolvers.add(r))}},ga=new Oc(e=>{typeof requestAnimationFrame=="function"?requestAnimationFrame(e):e()}),Xk=new Oc(e=>setTimeout(e,50)),ma=new Map,Jk=ma.clear.bind(ma);function Kt(e,t=!1){if(!t)return wd(e);let r=ma.get(e);return r||(r=wd(e),ma.set(e,r),Xk.schedule(Jk),r)}function wd(e){return Ct(e).getComputedStyle(e)}function Qk(e,t=Kt(e,!0)){return t.position==="fixed"||t.position==="sticky"}function e1(e,t=Kt(e,!0)){const r=/(auto|scroll|overlay)/;return["overflow","overflowX","overflowY"].some(o=>{const i=t[o];return typeof i=="string"?r.test(i):!1})}var t1={excludeElement:!0,escapeShadowDOM:!0};function cl(e,t=t1){const{limit:r,excludeElement:n,escapeShadowDOM:o}=t,i=new Set;function a(s){if(r!=null&&i.size>=r||!s)return i;if(Pc(s)&&s.scrollingElement!=null&&!i.has(s.scrollingElement))return i.add(s.scrollingElement),i;if(o&&Dc(s))return a(s.host);if(!Or(s))return Uh(s)?a(s.parentElement):i;if(i.has(s))return i;const l=Kt(s,!0);if(n&&s===e||e1(s,l)&&i.add(s),Qk(s,l)){const{scrollingElement:c}=s.ownerDocument;return c&&i.add(c),i}return a(s.parentNode)}return e?a(e):i}function Wn(e,t=window.frameElement){const r={x:0,y:0,scaleX:1,scaleY:1};if(!e)return r;let n=qn(e);for(;n;){if(n===t)return r;const o=$a(n),{x:i,y:a}=r1(n,o);r.x=r.x+o.left,r.y=r.y+o.top,r.scaleX=r.scaleX*i,r.scaleY=r.scaleY*a,n=qn(n)}return r}function r1(e,t=$a(e)){const r=Math.round(t.width),n=Math.round(t.height);if(Or(e))return{x:r/e.offsetWidth,y:n/e.offsetHeight};const o=Kt(e,!0);return{x:(parseFloat(o.width)||r)/r,y:(parseFloat(o.height)||n)/n}}function n1(e){if(e==="none")return null;const t=e.split(" "),r=parseFloat(t[0]),n=parseFloat(t[1]);return isNaN(r)&&isNaN(n)?null:{x:isNaN(r)?n:r,y:isNaN(n)?r:n}}function Vn(e){if(e==="none")return null;const[t,r,n="0"]=e.split(" "),o={x:parseFloat(t),y:parseFloat(r),z:parseInt(n,10)};return isNaN(o.x)&&isNaN(o.y)?null:{x:isNaN(o.x)?0:o.x,y:isNaN(o.y)?0:o.y,z:isNaN(o.z)?0:o.z}}function Ha(e){var t,r,n,o,i,a,s,l,c;const{scale:d,transform:p,translate:f}=e,g=n1(d),h=Vn(f),_=o1(p);if(!_&&!g&&!h)return null;const y={x:(t=g==null?void 0:g.x)!=null?t:1,y:(r=g==null?void 0:g.y)!=null?r:1},S={x:(n=h==null?void 0:h.x)!=null?n:0,y:(o=h==null?void 0:h.y)!=null?o:0},I={x:(i=_==null?void 0:_.x)!=null?i:0,y:(a=_==null?void 0:_.y)!=null?a:0,scaleX:(s=_==null?void 0:_.scaleX)!=null?s:1,scaleY:(l=_==null?void 0:_.scaleY)!=null?l:1};return{x:S.x+I.x,y:S.y+I.y,z:(c=h==null?void 0:h.z)!=null?c:0,scaleX:y.x*I.scaleX,scaleY:y.y*I.scaleY}}function o1(e){if(e.startsWith("matrix3d(")){const t=e.slice(9,-1).split(/, /);return{x:+t[12],y:+t[13],scaleX:+t[0],scaleY:+t[5]}}else if(e.startsWith("matrix(")){const t=e.slice(7,-1).split(/, /);return{x:+t[4],y:+t[5],scaleX:+t[0],scaleY:+t[3]}}return null}var Lt=(e=>(e[e.Idle=0]="Idle",e[e.Forward=1]="Forward",e[e.Reverse=-1]="Reverse",e))(Lt||{}),i1={x:.2,y:.2},a1={x:10,y:10};function s1(e,t,r,n=25,o=i1,i=a1){const{x:a,y:s}=t,{rect:l,isTop:c,isBottom:d,isLeft:p,isRight:f}=nv(e),g=Wn(e),h=Kt(e,!0),_=Ha(h),y=_!==null?(_==null?void 0:_.scaleX)<0:!1,S=_!==null?(_==null?void 0:_.scaleY)<0:!1,I=new Et(l.left*g.scaleX+g.x,l.top*g.scaleY+g.y,l.width*g.scaleX,l.height*g.scaleY),m={x:0,y:0},b={x:0,y:0},E={height:I.height*o.y,width:I.width*o.x};return E.height>0&&(!c||S&&!d)&&s<=I.top+E.height&&(r==null?void 0:r.y)!==1&&a>=I.left-i.x&&a<=I.right+i.x?(m.y=S?1:-1,b.y=n*Math.abs((I.top+E.height-s)/E.height)):E.height>0&&(!d||S&&!c)&&s>=I.bottom-E.height&&(r==null?void 0:r.y)!==-1&&a>=I.left-i.x&&a<=I.right+i.x&&(m.y=S?-1:1,b.y=n*Math.abs((I.bottom-E.height-s)/E.height)),E.width>0&&(!f||y&&!p)&&a>=I.right-E.width&&(r==null?void 0:r.x)!==-1&&s>=I.top-i.y&&s<=I.bottom+i.y?(m.x=y?-1:1,b.x=n*Math.abs((I.right-E.width-a)/E.width)):E.width>0&&(!p||y&&!f)&&a<=I.left+E.width&&(r==null?void 0:r.x)!==1&&s>=I.top-i.y&&s<=I.bottom+i.y&&(m.x=y?1:-1,b.x=n*Math.abs((I.left+E.width-a)/E.width)),{direction:m,speed:b}}function ov(e,{block:t="nearest",inline:r="nearest"}={}){if(!Or(e))return;const n=cl(e),o=[];for(const i of n){if(!Or(i))continue;const{top:a,left:s}=l1(e,i);let l=a,c=s;for(const d of o)l-=d.scrollTop,c-=d.scrollLeft;if(t!=="none"){const d=l<i.scrollTop,p=l+e.offsetHeight>i.scrollTop+i.clientHeight;d!==p&&(t==="center"?i.scrollTop=l-i.clientHeight/2+e.offsetHeight/2:d?i.scrollTop=l:i.scrollTop=l+e.offsetHeight-i.clientHeight)}if(r!=="none"){const d=c<i.scrollLeft,p=c+e.offsetWidth>i.scrollLeft+i.clientWidth;d!==p&&(r==="center"?i.scrollLeft=c-i.clientWidth/2+e.offsetWidth/2:d?i.scrollLeft=c:i.scrollLeft=c+e.offsetWidth-i.clientWidth)}o.push(i)}}function Sd(e){let t=0,r=0,n=e;for(;n;){t+=n.offsetTop,r+=n.offsetLeft;const o=n.offsetParent;if(!Or(o))break;t+=o.clientTop,r+=o.clientLeft,n=o}return{top:t,left:r}}function l1(e,t){const r=Sd(e),n=Sd(t);return{top:r.top-n.top-t.clientTop,left:r.left-n.left-t.clientLeft}}function c1(e,t,r){const{scaleX:n,scaleY:o,x:i,y:a}=t,s=e.left+i+(1-n)*parseFloat(r),l=e.top+a+(1-o)*parseFloat(r.slice(r.indexOf(" ")+1)),c=n?e.width*n:e.width,d=o?e.height*o:e.height;return{width:c,height:d,top:l,right:s+c,bottom:l+d,left:s}}function u1(e,t,r){const{scaleX:n,scaleY:o,x:i,y:a}=t,s=e.left-i-(1-n)*parseFloat(r),l=e.top-a-(1-o)*parseFloat(r.slice(r.indexOf(" ")+1)),c=n?e.width/n:e.width,d=o?e.height/o:e.height;return{width:c,height:d,top:l,right:s+c,bottom:l+d,left:s}}function iv({element:e,keyframes:t,options:r}){return e.animate(t,r).finished}function Id(e,t=Kt(e).translate,r=!0){if(r){const n=Zh(e,o=>"translate"in o);if(n){const{translate:o=""}=n[0];if(typeof o=="string"){const i=Vn(o);if(i)return i}}}if(t){const n=Vn(t);if(n)return n}return{x:0,y:0,z:0}}var d1=new Oc(e=>setTimeout(e,0)),Bo=new Map,p1=Bo.clear.bind(Bo);function f1(e){const t=e.ownerDocument;let r=Bo.get(t);if(r)return r;r=t.getAnimations(),Bo.set(t,r),d1.schedule(p1);const n=r.filter(o=>Ba(o.effect)&&o.effect.target===e);return Bo.set(e,n),r}function h1(e,t){const r=f1(e).filter(n=>{var o,i;if(Ba(n.effect)){const{target:a}=n.effect;if((i=a&&((o=t.isValidTarget)==null?void 0:o.call(t,a)))!=null?i:!0)return n.effect.getKeyframes().some(l=>{for(const c of t.properties)if(l[c])return!0})}}).map(n=>{const{effect:o,currentTime:i}=n,a=o==null?void 0:o.getComputedTiming().duration;if(!(n.pending||n.playState==="finished")&&typeof a=="number"&&typeof i=="number"&&i<a)return n.currentTime=a,()=>{n.currentTime=i}});if(r.length>0)return()=>r.forEach(n=>n==null?void 0:n())}var Ft=class extends Et{constructor(e,t={}){var r,n,o,i;const{frameTransform:a=Wn(e),ignoreTransforms:s,getBoundingClientRect:l=$a}=t,c=h1(e,{properties:["transform","translate","scale","width","height"],isValidTarget:E=>(E!==e||Mc())&&E.contains(e)}),d=l(e);let{top:p,left:f,width:g,height:h}=d,_;const y=Kt(e),S=Ha(y),I={x:(r=S==null?void 0:S.scaleX)!=null?r:1,y:(n=S==null?void 0:S.scaleY)!=null?n:1},m=v1(e,y);c==null||c(),S&&(_=u1(d,S,y.transformOrigin),(s||m)&&(p=_.top,f=_.left,g=_.width,h=_.height));const b={width:(o=_==null?void 0:_.width)!=null?o:g,height:(i=_==null?void 0:_.height)!=null?i:h};if(m&&!s&&_){const E=c1(_,m,y.transformOrigin);p=E.top,f=E.left,g=E.width,h=E.height,I.x=m.scaleX,I.y=m.scaleY}a&&(s||(f*=a.scaleX,g*=a.scaleX,p*=a.scaleY,h*=a.scaleY),f+=a.x,p+=a.y),super(f,p,g,h),this.scale=I,this.intrinsicWidth=b.width,this.intrinsicHeight=b.height}};function v1(e,t){const r=e.getAnimations();if(!r.length)return null;let n,o,i,a=!1;for(const s of r){if(s.playState!=="running")continue;const l=Ba(s.effect)?s.effect.getKeyframes():[],c=l[l.length-1];if(!c)continue;const{transform:d,translate:p,scale:f}=c;typeof d=="string"&&d&&(n=d,a=!0),typeof p=="string"&&p&&(o=p,a=!0),typeof f=="string"&&f&&(i=f,a=!0)}return a?Ha({transform:n??t.transform,translate:o??t.translate,scale:i??t.scale}):null}function $o(e){return"style"in e&&typeof e.style=="object"&&e.style!==null&&"setProperty"in e.style&&"removeProperty"in e.style&&typeof e.style.setProperty=="function"&&typeof e.style.removeProperty=="function"}var g1=class{constructor(e){this.element=e,this.initial=new Map}set(e,t=""){const{element:r}=this;if($o(r))for(const[n,o]of Object.entries(e)){const i=`${t}${n}`;this.initial.has(i)||this.initial.set(i,r.style.getPropertyValue(i)),r.style.setProperty(i,typeof o=="string"?o:`${o}px`)}}remove(e,t=""){const{element:r}=this;if($o(r))for(const n of e){const o=`${t}${n}`;r.style.removeProperty(o)}}reset(){const{element:e}=this;if($o(e)){for(const[t,r]of this.initial)e.style.setProperty(t,r);e.getAttribute("style")===""&&e.removeAttribute("style")}}};function Lr(e){return e?e instanceof Ct(e).Element||hi(e)&&e.nodeType===Node.ELEMENT_NODE:!1}function ti(e){if(!e)return!1;const{KeyboardEvent:t}=Ct(e.target);return e instanceof t}function m1(e){if(!e)return!1;const{PointerEvent:t}=Ct(e.target);return e instanceof t}function _1(e){if(!Lr(e))return!1;const{tagName:t}=e;return t==="INPUT"||t==="TEXTAREA"||b1(e)}function b1(e){return e.hasAttribute("contenteditable")&&e.getAttribute("contenteditable")!=="false"}var cs={};function ul(e){const t=cs[e]==null?0:cs[e]+1;return cs[e]=t,`${e}-${t}`}var y1=({dragOperation:e,droppable:t})=>{const r=e.position.current;if(!r)return null;const{id:n}=t;if(!t.shape)return null;if(t.shape.containsPoint(r)){const o=ct.distance(t.shape.center,r);return{id:n,value:1/o,type:lr.PointerIntersection,priority:Ot.High}}return null},x1=({dragOperation:e,droppable:t})=>{const{shape:r}=e;if(!t.shape||!(r!=null&&r.current))return null;const n=r.current.intersectionArea(t.shape);if(n){const{position:o}=e,i=ct.distance(t.shape.center,o.current),s=n/(r.current.area+t.shape.area-n)/i;return{id:t.id,value:s,type:lr.ShapeIntersection,priority:Ot.Normal}}return null},av=e=>{var t;return(t=y1(e))!=null?t:x1(e)},k1=e=>{const{dragOperation:t,droppable:r}=e,{shape:n,position:o}=t;if(!r.shape)return null;const i=n?Et.from(n.current.boundingRectangle).corners:void 0,s=Et.from(r.shape.boundingRectangle).corners.reduce((l,c,d)=>{var p;return l+ct.distance(ct.from(c),(p=i==null?void 0:i[d])!=null?p:o.current)},0)/4;return{id:r.id,value:1/s,type:lr.Collision,priority:Ot.Normal}},w1=Object.create,Lc=Object.defineProperty,S1=Object.defineProperties,I1=Object.getOwnPropertyDescriptor,z1=Object.getOwnPropertyDescriptors,_a=Object.getOwnPropertySymbols,sv=Object.prototype.hasOwnProperty,lv=Object.prototype.propertyIsEnumerable,cv=(e,t)=>(t=Symbol[e])?t:Symbol.for("Symbol."+e),no=e=>{throw TypeError(e)},dl=(e,t,r)=>t in e?Lc(e,t,{enumerable:!0,configurable:!0,writable:!0,value:r}):e[t]=r,ri=(e,t)=>{for(var r in t||(t={}))sv.call(t,r)&&dl(e,r,t[r]);if(_a)for(var r of _a(t))lv.call(t,r)&&dl(e,r,t[r]);return e},Rc=(e,t)=>S1(e,z1(t)),zd=(e,t)=>Lc(e,"name",{value:t,configurable:!0}),uv=(e,t)=>{var r={};for(var n in e)sv.call(e,n)&&t.indexOf(n)<0&&(r[n]=e[n]);if(e!=null&&_a)for(var n of _a(e))t.indexOf(n)<0&&lv.call(e,n)&&(r[n]=e[n]);return r},oo=e=>{var t;return[,,,w1((t=e==null?void 0:e[cv("metadata")])!=null?t:null)]},dv=["class","method","getter","setter","accessor","field","value","get","set"],jo=e=>e!==void 0&&typeof e!="function"?no("Function expected"):e,E1=(e,t,r,n,o)=>({kind:dv[e],name:t,metadata:n,addInitializer:i=>r._?no("Already initialized"):o.push(jo(i||null))}),fn=(e,t)=>dl(t,cv("metadata"),e[3]),Ke=(e,t,r,n)=>{for(var o=0,i=e[t>>1],a=i&&i.length;o<a;o++)t&1?i[o].call(r):n=i[o].call(r,n);return n},Bt=(e,t,r,n,o,i)=>{var a,s,l,c,d,p=t&7,f=!!(t&8),g=!!(t&16),h=p>3?e.length+1:p?f?1:2:0,_=dv[p+5],y=p>3&&(e[h-1]=[]),S=e[h]||(e[h]=[]),I=p&&(!g&&!f&&(o=o.prototype),p<5&&(p>3||!g)&&I1(p<4?o:{get[r](){return De(this,i)},set[r](b){return vt(this,i,b)}},r));p?g&&p<4&&zd(i,(p>2?"set ":p>1?"get ":"")+r):zd(o,r);for(var m=n.length-1;m>=0;m--)c=E1(p,r,l={},e[3],S),p&&(c.static=f,c.private=g,d=c.access={has:g?b=>C1(o,b):b=>r in b},p^3&&(d.get=g?b=>(p^1?De:on)(b,o,p^4?i:I.get):b=>b[r]),p>2&&(d.set=g?(b,E)=>vt(b,o,E,p^4?i:I.set):(b,E)=>b[r]=E)),s=(0,n[m])(p?p<4?g?i:I[_]:p>4?void 0:{get:I.get,set:I.set}:o,c),l._=1,p^4||s===void 0?jo(s)&&(p>4?y.unshift(s):p?g?i=s:I[_]=s:o=s):typeof s!="object"||s===null?no("Object expected"):(jo(a=s.get)&&(I.get=a),jo(a=s.set)&&(I.set=a),jo(a=s.init)&&y.unshift(a));return p||fn(e,o),I&&Lc(o,r,I),g?p^4?i:I:o},Fc=(e,t,r)=>t.has(e)||no("Cannot "+r),C1=(e,t)=>Object(t)!==t?no('Cannot use the "in" operator on this value'):e.has(t),De=(e,t,r)=>(Fc(e,t,"read from private field"),r?r.call(e):t.get(e)),We=(e,t,r)=>t.has(e)?no("Cannot add the same private member more than once"):t instanceof WeakSet?t.add(e):t.set(e,r),vt=(e,t,r,n)=>(Fc(e,t,"write to private field"),n?n.call(e,r):t.set(e,r),r),on=(e,t,r)=>(Fc(e,t,"access private method"),r),Ed={role:"button",roleDescription:"draggable"},j1="dnd-kit-description",A1="dnd-kit-announcement",P1={draggable:"To pick up a draggable item, press the space bar. While dragging, use the arrow keys to move the item in a given direction. Press space again to drop the item in its new position, or press escape to cancel."},M1={dragstart({operation:{source:e}}){if(e)return`Picked up draggable item ${e.id}.`},dragover({operation:{source:e,target:t}}){if(!(!e||e.id===(t==null?void 0:t.id)))return t?`Draggable item ${e.id} was moved over droppable target ${t.id}.`:`Draggable item ${e.id} is no longer over a droppable target.`},dragend({operation:{source:e,target:t},canceled:r}){if(e)return r?`Dragging was cancelled. Draggable item ${e.id} was dropped.`:t?`Draggable item ${e.id} was dropped over droppable target ${t.id}`:`Draggable item ${e.id} was dropped.`}};function D1(e){const t=e.tagName.toLowerCase();return["input","select","textarea","a","button"].includes(t)}function T1(e,t){const r=document.createElement("div");return r.id=e,r.style.setProperty("display","none"),r.textContent=t,r}function O1(e){const t=document.createElement("div");return t.id=e,t.setAttribute("role","status"),t.setAttribute("aria-live","polite"),t.setAttribute("aria-atomic","true"),t.style.setProperty("position","fixed"),t.style.setProperty("width","1px"),t.style.setProperty("height","1px"),t.style.setProperty("margin","-1px"),t.style.setProperty("border","0"),t.style.setProperty("padding","0"),t.style.setProperty("overflow","hidden"),t.style.setProperty("clip","rect(0 0 0 0)"),t.style.setProperty("clip-path","inset(100%)"),t.style.setProperty("white-space","nowrap"),t}var L1=["dragover","dragmove"],R1=class extends ot{constructor(e,t){super(e);const{id:r,idPrefix:{description:n=j1,announcement:o=A1}={},announcements:i=M1,screenReaderInstructions:a=P1,debounce:s=500}=t??{},l=r?`${n}-${r}`:ul(n),c=r?`${o}-${r}`:ul(o);let d,p,f,g;const h=(E=g)=>{!f||!E||(f==null?void 0:f.nodeValue)!==E&&(f.nodeValue=E)},_=()=>ga.schedule(h),y=F1(_,s),S=Object.entries(i).map(([E,x])=>this.manager.monitor.addEventListener(E,(A,w)=>{const j=f;if(!j)return;const k=x==null?void 0:x(A,w);k&&j.nodeValue!==k&&(g=k,L1.includes(E)?y():(_(),y.cancel()))})),I=()=>{let E=[];d!=null&&d.isConnected||(d=T1(l,a.draggable),E.push(d)),p!=null&&p.isConnected||(p=O1(c),f=document.createTextNode(""),p.appendChild(f),E.push(p)),E.length>0&&document.body.append(...E)},m=new Set;function b(){for(const E of m)E()}this.registerEffect(()=>{var E;m.clear();for(const x of this.manager.registry.draggables.value){const A=(E=x.handle)!=null?E:x.element;if(A){(!d||!p)&&m.add(I),(!D1(A)||Mc())&&!A.hasAttribute("tabindex")&&m.add(()=>A.setAttribute("tabindex","0")),!A.hasAttribute("role")&&A.tagName.toLowerCase()!=="button"&&m.add(()=>A.setAttribute("role",Ed.role)),A.hasAttribute("aria-roledescription")||m.add(()=>A.setAttribute("aria-roledescription",Ed.roleDescription)),A.hasAttribute("aria-describedby")||m.add(()=>A.setAttribute("aria-describedby",l));for(const j of["aria-pressed","aria-grabbed"]){const k=String(x.isDragging);A.getAttribute(j)!==k&&m.add(()=>A.setAttribute(j,k))}const w=String(x.disabled);A.getAttribute("aria-disabled")!==w&&m.add(()=>A.setAttribute("aria-disabled",w))}}m.size>0&&ga.schedule(b)}),this.destroy=()=>{super.destroy(),d==null||d.remove(),p==null||p.remove(),S.forEach(E=>E())}}};function F1(e,t){let r;const n=()=>{clearTimeout(r),r=setTimeout(e,t)};return n.cancel=()=>clearTimeout(r),n}var ba=new Map,pv,fv,hv,vv,pl,Ho,hr,Nc,Zn,gv,mv,_v,bv,Rr=class extends(pl=fi,vv=[Se],hv=[qe],fv=[qe],pv=[qe],pl){constructor(t,r){super(t,r),Ke(hr,5,this),We(this,Zn),We(this,Ho,new Set),We(this,Nc,Ke(hr,8,this,new Set)),Ke(hr,11,this),this.registerEffect(on(this,Zn,gv))}register(t){return De(this,Ho).add(t),()=>{De(this,Ho).delete(t)}}addRoot(t){return we(()=>{const r=new Set(this.additionalRoots);r.add(t),this.additionalRoots=r}),()=>{we(()=>{const r=new Set(this.additionalRoots);r.delete(t),this.additionalRoots=r})}}get sourceRoot(){var t;const{source:r}=this.manager.dragOperation;return fa((t=r==null?void 0:r.element)!=null?t:null)}get targetRoot(){var t;const{target:r}=this.manager.dragOperation;return fa((t=r==null?void 0:r.element)!=null?t:null)}get roots(){const{status:t}=this.manager.dragOperation;if(t.initializing||t.initialized){const r=[this.sourceRoot,this.targetRoot].filter(n=>n!=null);return new Set([...r,...this.additionalRoots])}return new Set}};hr=oo(pl);Ho=new WeakMap;Nc=new WeakMap;Zn=new WeakSet;gv=function(){const{roots:e}=this,t=[];for(const r of e)for(const n of De(this,Ho))t.push(on(this,Zn,mv).call(this,r,n));return()=>{for(const r of t)r()}};mv=function(e,t){let r=ba.get(e);r||(r=new Map,ba.set(e,r));let n=r.get(t);if(!n){const i=Pc(e)?on(this,Zn,_v).call(this,e,r,t):on(this,Zn,bv).call(this,e,r,t);if(!i)return()=>{};n=i,r.set(t,n)}n.refCount++;let o=!1;return()=>{o||(o=!0,n.refCount--,n.refCount===0&&n.cleanup())}};_v=function(e,t,r){var n;const o=e.createElement("style"),{nonce:i}=(n=this.options)!=null?n:{};i&&o.setAttribute("nonce",i),o.textContent=r,e.head.prepend(o);const a=new MutationObserver(s=>{for(const l of s)for(const c of Array.from(l.removedNodes))if(c===o){e.head.prepend(o);return}});return a.observe(e.head,{childList:!0}),{refCount:0,cleanup:()=>{a.disconnect(),o.remove(),t.delete(r),t.size===0&&ba.delete(e)}}};bv=function(e,t,r){"adoptedStyleSheets"in e&&Array.isArray(e.adoptedStyleSheets);const n=e.ownerDocument.defaultView,{CSSStyleSheet:o}=n??{};if(!o)return null;const i=new o;return i.replaceSync(r),e.adoptedStyleSheets.push(i),{refCount:0,cleanup:()=>{var a;if(Dc(e)&&((a=e.host)!=null&&a.isConnected)){const s=e.adoptedStyleSheets.indexOf(i);s!==-1&&e.adoptedStyleSheets.splice(s,1)}t.delete(r),t.size===0&&ba.delete(e)}}};Bt(hr,4,"additionalRoots",vv,Rr,Nc);Bt(hr,2,"sourceRoot",hv,Rr);Bt(hr,2,"targetRoot",fv,Rr);Bt(hr,2,"roots",pv,Rr);fn(hr,Rr);Rr.configure=pi(Rr);var qa=Rr,N1=class extends ot{constructor(e,t){super(e,t),this.manager=e;const{cursor:r="grabbing"}=t??{},n=e.registry.plugins.get(qa),o=n==null?void 0:n.register(`* { cursor: ${r} !important; }`);if(o){const i=this.destroy.bind(this);this.destroy=()=>{o(),i()}}}},vi="data-dnd-",fl=`${vi}dropping`,tt="--dnd-",nr=`${vi}dragging`,ya=`${vi}placeholder`,B1=[nr,ya,"popover","aria-pressed","aria-grabbing"],$1=["view-transition-name"],H1=`
  :is(:root,:host) [${nr}] {
    position: fixed !important;
    pointer-events: none !important;
    touch-action: none;
    z-index: calc(infinity);
    will-change: translate;
    top: var(${tt}top, 0px) !important;
    left: var(${tt}left, 0px) !important;
    right: unset !important;
    bottom: unset !important;
    width: var(${tt}width, auto);
    max-width: var(${tt}width, auto);
    height: var(${tt}height, auto);
    max-height: var(${tt}height, auto);
    transform: var(${tt}transform, none) !important;
    transition: var(${tt}transition) !important;
  }

  :is(:root,:host) [${ya}] {
    transition: none;
  }

  :is(:root,:host) [${ya}='hidden'] {
    visibility: hidden;
  }

  [${nr}] * {
    pointer-events: none !important;
  }

  [${nr}]:not([${fl}]) {
    translate: var(${tt}translate) !important;
  }

  [${nr}][style*='${tt}scale'] {
    scale: var(${tt}scale) !important;
    transform-origin: var(${tt}transform-origin) !important;
  }

  @layer dnd-kit {
    :where([${nr}][popover]) {
      overflow: visible;
      background: unset;
      border: unset;
      margin: unset;
      padding: unset;
      color: inherit;

      &:is(input, button) {
        border: revert;
        background: revert;
      }
    }
  }
  [${nr}]::backdrop, [${vi}overlay]:not([${nr}]) {
    display: none;
    visibility: hidden;
  }
`.replace(/\n+/g," ").replace(/\s+/g," ").trim();function q1(e,t="hidden"){return we(()=>{const{element:r,manager:n}=e;if(!r||!n)return;const o=W1(r,n.registry.droppables),i=[],a=Lk(r),{remove:s}=a;return V1(o,a,i),Z1(a,t),a.remove=()=>{i.forEach(l=>l()),s.call(a)},a})}function W1(e,t){const r=new Map;for(const n of t)if(n.element&&(e===n.element||e.contains(n.element))){const o=`${vi}${ul("dom-id")}`;n.element.setAttribute(o,""),r.set(n,o)}return r}function V1(e,t,r){for(const[n,o]of e){if(!n.element)continue;const i=`[${o}]`,a=t.matches(i)?t:t.querySelector(i);if(n.element.removeAttribute(o),!a)continue;const s=n.element;n.proxy=a,a.removeAttribute(o),sl.set(s,a),r.push(()=>{sl.delete(s),n.proxy=void 0})}}function Z1(e,t="hidden"){e.setAttribute("inert","true"),e.setAttribute("tab-index","-1"),e.setAttribute("aria-hidden","true"),e.setAttribute(ya,t)}function yv(e,t){return e===t?!0:qn(e)===qn(t)}function Cd(e){const{target:t}=e;"newState"in e&&e.newState==="closed"&&Lr(t)&&t.hasAttribute("popover")&&requestAnimationFrame(()=>rn(t))}function hl(e){return e.tagName==="TR"}function U1(e,t,r){const n=new MutationObserver(o=>{let i=!1;for(const a of o){if(a.target!==e){i=!0;continue}if(a.type!=="attributes")continue;const s=a.attributeName;if(s.startsWith("aria-")||B1.includes(s))continue;const l=e.getAttribute(s);if(s==="style"){if($o(e)&&$o(t)){const c=e.style;for(const d of Array.from(t.style))c.getPropertyValue(d)===""&&t.style.removeProperty(d);for(const d of Array.from(c)){if($1.includes(d)||d.startsWith(tt))continue;const p=c.getPropertyValue(d);t.style.setProperty(d,p)}}}else l!==null?t.setAttribute(s,l):t.removeAttribute(s)}i&&r&&t.replaceChildren(...e.cloneNode(!0).childNodes)});return n.observe(e,{attributes:!0,subtree:!0,childList:!0}),n}function G1(e,t,r){const n=new MutationObserver(o=>{for(const i of o)if(i.addedNodes.length!==0)for(const a of Array.from(i.addedNodes)){if(a.contains(e)&&e.nextElementSibling!==t){e.insertAdjacentElement("afterend",t),rn(r);return}if(a.contains(t)&&t.previousElementSibling!==e){t.insertAdjacentElement("beforebegin",e),rn(r);return}}e.isConnected&&t.isConnected&&e.nextElementSibling!==t&&(e.insertAdjacentElement("afterend",t),rn(r))});return n.observe(e.ownerDocument.body,{childList:!0,subtree:!0}),n}function Y1(e){return new ResizeObserver(()=>{var t,r,n;const o=new Ft(e.placeholder,{frameTransform:e.frameTransform,ignoreTransforms:!0}),i=(t=e.transformOrigin)!=null?t:{x:1,y:1},a=(e.width-o.width)*i.x+e.delta.x,s=(e.height-o.height)*i.y+e.delta.y,l=Yh();if(e.styles.set({width:o.width-e.widthOffset,height:o.height-e.heightOffset,top:e.top+s+l.y,left:e.left+a+l.x},tt),(r=e.getElementMutationObserver())==null||r.takeRecords(),hl(e.element)&&hl(e.placeholder)){const _=Array.from(e.element.cells),y=Array.from(e.placeholder.cells);e.getSavedCellWidths()||e.setSavedCellWidths(_.map(S=>S.style.width));for(const[S,I]of _.entries()){const m=y[S];I.style.width=`${m.getBoundingClientRect().width}px`}}const c=(n=e.getTranslate())!=null?n:{x:0,y:0},d=e.left+a+l.x+c.x,p=e.top+s+l.y+c.y,f=o.width-e.widthOffset,g=o.height-e.heightOffset,h=e.frameTransform;e.dragOperation.shape=new Et(d*h.scaleX+h.x,p*h.scaleY+h.y,f*h.scaleX,g*h.scaleY)})}var K1=250,X1="ease";function J1(e){var t,r,n,o;const{animation:i}=e;if(typeof i=="function"){const I=i({source:e.source,element:e.element,feedbackElement:e.feedbackElement,placeholder:e.placeholder,translate:e.translate,moved:e.moved});Promise.resolve(I).then(()=>{e.cleanup(),requestAnimationFrame(e.restoreFocus)});return}const{duration:a=K1,easing:s=X1}=i??{};rn(e.feedbackElement);const[,l]=(t=Zh(e.feedbackElement,I=>"translate"in I))!=null?t:[];l==null||l.pause();const c=(r=e.placeholder)!=null?r:e.element,d={frameTransform:yv(e.feedbackElement,c)?null:void 0},p=new Ft(e.feedbackElement,d),f=(n=Vn(Kt(e.feedbackElement).translate))!=null?n:e.translate,g=new Ft(c,d),h=Et.delta(p,g,e.alignment),_={x:f.x-h.x,y:f.y-h.y},y=Math.round(p.intrinsicHeight)!==Math.round(g.intrinsicHeight)?{minHeight:[`${p.intrinsicHeight}px`,`${g.intrinsicHeight}px`],maxHeight:[`${p.intrinsicHeight}px`,`${g.intrinsicHeight}px`]}:{},S=Math.round(p.intrinsicWidth)!==Math.round(g.intrinsicWidth)?{minWidth:[`${p.intrinsicWidth}px`,`${g.intrinsicWidth}px`],maxWidth:[`${p.intrinsicWidth}px`,`${g.intrinsicWidth}px`]}:{};e.styles.set({transition:e.transition},tt),e.feedbackElement.setAttribute(fl,""),(o=e.getElementMutationObserver())==null||o.takeRecords(),iv({element:e.feedbackElement,keyframes:Rc(ri(ri({},y),S),{translate:[`${f.x}px ${f.y}px 0`,`${_.x}px ${_.y}px 0`]}),options:{duration:Tc(Ct(e.feedbackElement))?0:e.moved||e.feedbackElement!==e.element?a:0,easing:s}}).then(()=>{e.feedbackElement.removeAttribute(fl),l==null||l.finish(),e.cleanup(),requestAnimationFrame(e.restoreFocus)})}var xv,vl,ni,Bc,oa,kv,wv,Un=class extends(vl=ot,xv=[Se],vl){constructor(t,r){super(t,r),We(this,oa),We(this,Bc,Ke(ni,8,this)),Ke(ni,11,this),this.state={initial:{},current:{}};const n=t.registry.plugins.get(qa),o=n==null?void 0:n.register(H1);if(o){const i=this.destroy.bind(this);this.destroy=()=>{o(),i()}}this.registerEffect(on(this,oa,kv).bind(this,n)),this.registerEffect(on(this,oa,wv))}};ni=oo(vl);Bc=new WeakMap;oa=new WeakSet;kv=function(e){const{overlay:t}=this;if(!t||!e)return;const r=fa(t);if(r)return e.addRoot(r)};wv=function(){var e,t,r,n,o,i,a;const{state:s,manager:l,options:c}=this,{dragOperation:d}=l,{position:p,source:f,status:g}=d;if(g.idle){s.current={},s.initial={};return}if(!f)return;const{element:h}=f,_=f.pluginConfig(Un),y=(t=(e=_==null?void 0:_.feedback)!=null?e:c==null?void 0:c.feedback)!=null?t:"default",S=typeof y=="function"?y(f,l):y;if(!h||S==="none"||!g.initialized||g.initializing)return;const{initial:I}=s,m=(r=this.overlay)!=null?r:h,b=Wn(m),E=Wn(h),x=!yv(h,m),A=new Ft(h,{frameTransform:x?E:null,ignoreTransforms:!x}),w={x:E.scaleX/b.scaleX,y:E.scaleY/b.scaleY};let{width:j,height:k,top:P,left:M}=A;x&&(j=j/w.x,k=k/w.y);const R=new g1(m),$=Kt(h),{transition:N,translate:F,boxSizing:H,paddingBlockStart:q,paddingBlockEnd:G,paddingInlineStart:Z,paddingInlineEnd:ae,borderInlineStartWidth:fe,borderInlineEndWidth:pe,borderBlockStartWidth:_e,borderBlockEndWidth:ne}=$,se=N.split(",").filter(xe=>!/^\s*(transform|translate|scale)\b/.test(xe)).join(","),de=Ha($),K=$.transform,C=S==="clone",T=H==="content-box",L=T?parseInt(Z)+parseInt(ae)+parseInt(fe)+parseInt(pe):0,V=T?parseInt(q)+parseInt(G)+parseInt(_e)+parseInt(ne):0,U=S!=="move"&&!this.overlay?q1(f,C?"clone":"hidden"):null,X=we(()=>ti(l.dragOperation.activatorEvent));if(!I.translate){if(this.overlay&&de)I.translate={x:de.x,y:de.y};else if(F!=="none"){const xe=Vn(F);xe&&(I.translate=xe)}}if(!I.transformOrigin){const xe=we(()=>p.current),Pe=M+((n=de==null?void 0:de.x)!=null?n:0),he=P+((o=de==null?void 0:de.y)!=null?o:0);I.transformOrigin={x:(xe.x-Pe*b.scaleX-b.x)/(j*b.scaleX),y:(xe.y-he*b.scaleY-b.y)/(k*b.scaleY)}}const{transformOrigin:le}=I,ce=P*b.scaleY+b.y,be=M*b.scaleX+b.x;if(!I.coordinates&&(I.coordinates={x:be,y:ce},w.x!==1||w.y!==1)){const{scaleX:xe,scaleY:Pe}=E,{x:he,y:$e}=le;I.coordinates.x+=(j*xe-j)*he,I.coordinates.y+=(k*Pe-k)*$e}I.dimensions||(I.dimensions={width:j,height:k}),I.frameTransform||(I.frameTransform=b);const Fe={x:I.coordinates.x-be,y:I.coordinates.y-ce},Te={width:(I.dimensions.width*I.frameTransform.scaleX-j*b.scaleX)*le.x,height:(I.dimensions.height*I.frameTransform.scaleY-k*b.scaleY)*le.y},te={x:Fe.x/b.scaleX+Te.width,y:Fe.y/b.scaleY+Te.height},oe={left:M+te.x,top:P+te.y};m.setAttribute(nr,"true");const ee=we(()=>d.transform),ze=(i=I.translate)!=null?i:{x:0,y:0},it=ee.x*b.scaleX+ze.x,jt=ee.y*b.scaleY+ze.y,_r=Yh();R.set({width:j-L,height:k-V,top:oe.top+_r.y,left:oe.left+_r.x,translate:`${it}px ${jt}px 0`,transform:this.overlay?"none":K,transition:se?`${se}, translate 0ms linear`:"translate 0ms linear",scale:x?`${w.x} ${w.y}`:"","transform-origin":`${le.x*100}% ${le.y*100}%`},tt),U&&(h.insertAdjacentElement("afterend",U),c!=null&&c.rootElement&&(typeof c.rootElement=="function"?c.rootElement(f):c.rootElement).appendChild(h)),ei(m)&&(m.hasAttribute("popover")||m.setAttribute("popover","manual"),rn(m),m.addEventListener("beforetoggle",Cd));let At,cr,Pt;const Xt=Y1({placeholder:U,element:h,feedbackElement:m,frameTransform:b,transformOrigin:le,width:j,height:k,top:P,left:M,widthOffset:L,heightOffset:V,delta:te,styles:R,dragOperation:d,getTranslate:()=>s.current.translate,getElementMutationObserver:()=>At,getSavedCellWidths:()=>Pt,setSavedCellWidths:xe=>{Pt=xe}}),Ee=new Ft(m);we(()=>d.shape=Ee);const br=Ct(m),_t=xe=>{this.manager.actions.stop({event:xe})},bt=Tc(br);X&&br.addEventListener("resize",_t),we(()=>f.status)==="idle"&&requestAnimationFrame(()=>f.status="dragging"),U&&(Xt.observe(U),At=U1(h,U,C),cr=G1(h,U,m));const Jt=(a=l.dragOperation.source)==null?void 0:a.id,wi=()=>{var xe;if(!X||Jt==null)return;const Pe=l.registry.draggables.get(Jt),he=(xe=Pe==null?void 0:Pe.handle)!=null?xe:Pe==null?void 0:Pe.element;Or(he)&&he.focus()},yr=()=>{var xe;if(At==null||At.disconnect(),cr==null||cr.disconnect(),Xt.disconnect(),br.removeEventListener("resize",_t),ei(m)&&(m.removeEventListener("beforetoggle",Cd),m.removeAttribute("popover")),m.removeAttribute(nr),R.reset(),Pt&&hl(h)){const $e=Array.from(h.cells);for(const[$t,xr]of $e.entries())xr.style.width=(xe=Pt[$t])!=null?xe:""}f.status="idle";const Pe=s.current.translate!=null,he=d.status.dragging;U&&(!he&&Pe||U.parentElement!==m.parentElement)&&m.isConnected&&U.replaceWith(m),U==null||U.remove()},ur=c==null?void 0:c.dropAnimation,Qt=this,dt=ui(()=>{var xe,Pe,he;const{transform:$e,status:$t}=d;if(!(!$e.x&&!$e.y&&!s.current.translate)&&$t.dragging){const xr=(xe=I.translate)!=null?xe:{x:0,y:0},kr={x:$e.x/b.scaleX+xr.x,y:$e.y/b.scaleY+xr.y},vn=s.current.translate,po=we(()=>d.modifiers),er=we(()=>{var O;return(O=d.shape)==null?void 0:O.current}),Mt=c==null?void 0:c.keyboardTransition,$r=X&&!bt&&Mt!==null?`${(Pe=Mt==null?void 0:Mt.duration)!=null?Pe:250}ms ${(he=Mt==null?void 0:Mt.easing)!=null?he:"cubic-bezier(0.25, 1, 0.5, 1)"}`:"0ms linear";if(R.set({transition:se?`${se}, translate ${$r}`:`translate ${$r}`,translate:`${kr.x}px ${kr.y}px 0`},tt),At==null||At.takeRecords(),er&&er!==Ee&&vn&&!po.length){const O=ct.delta(kr,vn);d.shape=Et.from(er.boundingRectangle).translate(O.x*b.scaleX,O.y*b.scaleY)}else d.shape=new Ft(m);s.current.translate=kr}},function(){if(d.status.dropped){this.dispose(),f.status="dropping";const xe=(_==null?void 0:_.dropAnimation)!==void 0?_.dropAnimation:Qt.dropAnimation!==void 0?Qt.dropAnimation:ur;let Pe=s.current.translate;const he=Pe!=null;if(!Pe&&h!==m&&(Pe={x:0,y:0}),!Pe||xe===null){yr();return}l.renderer.rendering.then(()=>{J1({source:f,element:h,feedbackElement:m,placeholder:U,translate:Pe,moved:he,transition:N,alignment:f.alignment,styles:R,animation:xe??void 0,getElementMutationObserver:()=>At,cleanup:yr,restoreFocus:wi})})}});return()=>{yr(),dt()}};Bt(ni,4,"overlay",xv,Un,Bc);fn(ni,Un);Un.configure=pi(Un);var gi=Un,ho=!0,Q1=!1,Sv,Iv,zv,Ev,jr,$c,Hc;Ev=(zv=[Se],Lt.Forward),Iv=(Sv=[Se],Lt.Reverse);var oi=class{constructor(){We(this,$c,Ke(jr,8,this,ho)),Ke(jr,11,this),We(this,Hc,Ke(jr,12,this,ho)),Ke(jr,15,this)}isLocked(e){return e===Lt.Idle?!1:e==null?this[Lt.Forward]===ho&&this[Lt.Reverse]===ho:this[e]===ho}unlock(e){e!==Lt.Idle&&(this[e]=Q1)}};jr=oo(null);$c=new WeakMap;Hc=new WeakMap;Bt(jr,4,Ev,zv,oi,$c);Bt(jr,4,Iv,Sv,oi,Hc);fn(jr,oi);var e0=[Lt.Forward,Lt.Reverse],jd=class{constructor(){this.x=new oi,this.y=new oi}isLocked(){return this.x.isLocked()&&this.y.isLocked()}},t0=class extends ot{constructor(e){super(e);const t=Kn(new jd);let r=null;this.signal=t,wt(()=>{const{status:n}=e.dragOperation;if(!n.initialized){r=null,t.value=new jd;return}const{delta:o}=e.dragOperation.position;if(r){const i={x:Ad(o.x,r.x),y:Ad(o.y,r.y)},a=t.peek();Be(()=>{for(const s of rh)for(const l of e0)i[s]===l&&a[s].unlock(l);t.value=a})}r=o})}get current(){return this.signal.peek()}};function Ad(e,t){return Math.sign(e-t)}var Cv,gl,ii,qc,zr,ml,mi=class extends(gl=fi,Cv=[Se],gl){constructor(e){super(e),We(this,qc,Ke(ii,8,this,!1)),Ke(ii,11,this),We(this,zr),We(this,ml,()=>{if(!De(this,zr))return;const{element:i,by:a}=De(this,zr);a.y&&(i.scrollTop+=a.y),a.x&&(i.scrollLeft+=a.x)}),this.scroll=(i,a)=>{var s;if(this.disabled)return!1;const l=this.getScrollableElements();if(!l)return vt(this,zr,void 0),!1;const{position:c}=this.manager.dragOperation,d=c==null?void 0:c.current;if(d){const{by:p}=i??{},f=p?{x:Pd(p.x),y:Pd(p.y)}:void 0,g=f?void 0:this.scrollIntentTracker.current;if(g!=null&&g.isLocked())return!1;for(const h of l){const _=Kk(h,p);if(_.x||_.y){const{speed:y,direction:S}=s1(h,d,f,a==null?void 0:a.acceleration,a==null?void 0:a.threshold);if(g)for(const I of rh)g[I].isLocked(S[I])&&(y[I]=0,S[I]=0);if(S.x||S.y){const{x:I,y:m}=p??S,b=I*y.x,E=m*y.y;if(b||E){const x=(s=De(this,zr))==null?void 0:s.by;if(this.autoScrolling&&x&&(x.x&&!b||x.y&&!E))continue;return vt(this,zr,{element:h,by:{x:b,y:E}}),ga.schedule(De(this,ml)),!0}}}}}return vt(this,zr,void 0),!1};let t=null,r=null;const n=Us(()=>{const{position:i,source:a}=e.dragOperation;if(!i)return null;const s=Kh(fa(a==null?void 0:a.element),i.current);return s&&(t=s),s??t}),o=Us(()=>{const i=n.value,{documentElement:a}=ro(i);if(!i||i===a){const{target:s}=e.dragOperation,l=s==null?void 0:s.element;if(l){const c=cl(l,{excludeElement:!1});return r=c,c}}if(i){const s=cl(i,{excludeElement:!1});return this.autoScrolling&&r&&s.size<(r==null?void 0:r.size)?r:(r=s,s)}return r=null,null},Zt);this.getScrollableElements=()=>o.value,this.scrollIntentTracker=new t0(e),this.destroy=e.monitor.addEventListener("dragmove",i=>{this.disabled||i.defaultPrevented||!ti(e.dragOperation.activatorEvent)||!i.by||this.scroll({by:i.by})&&i.preventDefault()})}};ii=oo(gl);qc=new WeakMap;zr=new WeakMap;ml=new WeakMap;Bt(ii,4,"autoScrolling",Cv,mi,qc);fn(ii,mi);function Pd(e){return e>0?Lt.Forward:e<0?Lt.Reverse:Lt.Idle}var r0=class{constructor(e){this.scheduler=e,this.pending=!1,this.tasks=new Set,this.resolvers=new Set,this.flush=()=>{const{tasks:t,resolvers:r}=this;this.pending=!1,this.tasks=new Set,this.resolvers=new Set;for(const n of t)n();for(const n of r)n()}}schedule(e){return this.tasks.add(e),this.pending||(this.pending=!0,this.scheduler(this.flush)),new Promise(t=>this.resolvers.add(t))}},n0=new r0(e=>{typeof requestAnimationFrame=="function"?requestAnimationFrame(e):e()}),o0=10,_l=class extends ot{constructor(t,r){super(t,r);const n=t.registry.plugins.get(mi);if(!n)throw new Error("AutoScroller plugin depends on Scroller plugin");this.destroy=wt(()=>{var o,i,a;if(this.disabled)return;const{position:s,status:l}=t.dragOperation;if(l.dragging){const c={acceleration:(o=this.options)==null?void 0:o.acceleration,threshold:typeof((i=this.options)==null?void 0:i.threshold)=="number"?{x:this.options.threshold,y:this.options.threshold}:(a=this.options)==null?void 0:a.threshold};if(n.scroll(void 0,c)){n.autoScrolling=!0;const p=setInterval(()=>n0.schedule(()=>n.scroll(void 0,c)),o0);return()=>{clearInterval(p)}}else n.autoScrolling=!1}})}};_l.configure=pi(_l);var Wc=_l,Md={capture:!0,passive:!0},Ao,i0=class extends fi{constructor(e){super(e),We(this,Ao),this.handleScroll=()=>{De(this,Ao)==null&&vt(this,Ao,setTimeout(()=>{this.manager.collisionObserver.forceUpdate(!1),vt(this,Ao,void 0)},50))};const{dragOperation:t}=this.manager;this.destroy=wt(()=>{var r,n,o;if(t.status.dragging){const a=(o=(n=(r=t.source)==null?void 0:r.element)==null?void 0:n.ownerDocument)!=null?o:document;return a.addEventListener("scroll",this.handleScroll,Md),()=>{a.removeEventListener("scroll",this.handleScroll,Md)}}})}};Ao=new WeakMap;var a0="* { user-select: none !important; -webkit-user-select: none !important; }",s0=class extends ot{constructor(e){super(e),this.manager=e;const t=e.registry.plugins.get(qa),r=t==null?void 0:t.register(a0);if(this.destroy=wt(()=>{const{dragOperation:n}=this.manager;if(n.status.initialized)return us(),document.addEventListener("selectionchange",us,{capture:!0}),()=>{document.removeEventListener("selectionchange",us,{capture:!0})}}),r){const n=this.destroy.bind(this);this.destroy=()=>{r(),n()}}}};function us(){var e;(e=document.getSelection())==null||e.removeAllRanges()}var Po=Object.freeze({offset:10,keyboardCodes:{start:["Space","Enter"],cancel:["Escape"],end:["Space","Enter","Tab"],up:["ArrowUp"],down:["ArrowDown"],left:["ArrowLeft"],right:["ArrowRight"]},preventActivation(e,t){var r;const n=(r=t.handle)!=null?r:t.element;return e.target!==n}}),An,xa=class extends $n{constructor(t,r){super(t),this.manager=t,this.options=r,We(this,An,[]),this.listeners=new Xh,this.handleSourceKeyDown=(n,o,i)=>{if(this.disabled||n.defaultPrevented||!Lr(n.target)||o.disabled)return;const{keyboardCodes:a=Po.keyboardCodes,preventActivation:s=Po.preventActivation}=i??{};a.start.includes(n.code)&&this.manager.dragOperation.status.idle&&(s!=null&&s(n,o)||this.handleStart(n,o,i))}}bind(t,r=this.options){return wt(()=>{var o;const i=(o=t.handle)!=null?o:t.element,a=s=>{ti(s)&&this.handleSourceKeyDown(s,t,r)};if(i)return i.addEventListener("keydown",a),()=>{i.removeEventListener("keydown",a)}})}handleStart(t,r,n){const{element:o}=r;if(!o)throw new Error("Source draggable does not have an associated element");t.preventDefault(),t.stopImmediatePropagation(),ov(o);const{center:i}=new Ft(o);if(this.manager.actions.start({event:t,coordinates:{x:i.x,y:i.y},source:r}).signal.aborted)return this.cleanup();this.sideEffects();const s=ro(o),l=[this.listeners.bind(s,[{type:"keydown",listener:c=>this.handleKeyDown(c,r,n),options:{capture:!0}}])];De(this,An).push(...l)}handleKeyDown(t,r,n){const{keyboardCodes:o=Po.keyboardCodes}=n??{};if(mn(t,[...o.end,...o.cancel])){t.preventDefault();const i=mn(t,o.cancel);this.handleEnd(t,i);return}mn(t,o.up)?this.handleMove("up",t):mn(t,o.down)&&this.handleMove("down",t),mn(t,o.left)?this.handleMove("left",t):mn(t,o.right)&&this.handleMove("right",t)}handleEnd(t,r){this.manager.actions.stop({event:t,canceled:r}),this.cleanup()}handleMove(t,r){var n,o;const{shape:i}=this.manager.dragOperation,a=r.shiftKey?5:1;let s={x:0,y:0},l=(o=(n=this.options)==null?void 0:n.offset)!=null?o:Po.offset;if(typeof l=="number"&&(l={x:l,y:l}),!!i){switch(t){case"up":s={x:0,y:-l.y*a};break;case"down":s={x:0,y:l.y*a};break;case"left":s={x:-l.x*a,y:0};break;case"right":s={x:l.x*a,y:0};break}(s.x||s.y)&&(r.preventDefault(),this.manager.actions.move({event:r,by:s}))}}sideEffects(){const t=this.manager.registry.plugins.get(Wc);(t==null?void 0:t.disabled)===!1&&(t.disable(),De(this,An).push(()=>{t.enable()}))}cleanup(){De(this,An).forEach(t=>t()),vt(this,An,[])}destroy(){this.cleanup(),this.listeners.clear()}};An=new WeakMap;xa.configure=pi(xa);xa.defaults=Po;var l0=xa;function mn(e,t){return t.includes(e.code)}var Gr,c0=class extends Th{constructor(){super(...arguments),We(this,Gr)}onEvent(e){switch(e.type){case"pointerdown":vt(this,Gr,Hn(e));break;case"pointermove":if(!De(this,Gr))return;const{x:t,y:r}=Hn(e),n={x:t-De(this,Gr).x,y:r-De(this,Gr).y},{tolerance:o}=this.options;if(o&&rl(n,o)){this.abort();return}rl(n,this.options.value)&&this.activate(e);break;case"pointerup":this.abort();break}}abort(){vt(this,Gr,void 0)}};Gr=new WeakMap;var Pn,Yr,u0=class extends Th{constructor(){super(...arguments),We(this,Pn),We(this,Yr)}onEvent(e){switch(e.type){case"pointerdown":vt(this,Yr,Hn(e)),vt(this,Pn,setTimeout(()=>this.activate(e),this.options.value));break;case"pointermove":if(!De(this,Yr))return;const{x:t,y:r}=Hn(e),n={x:t-De(this,Yr).x,y:r-De(this,Yr).y};rl(n,this.options.tolerance)&&this.abort();break;case"pointerup":this.abort();break}}abort(){De(this,Pn)&&(clearTimeout(De(this,Pn)),vt(this,Yr,void 0),vt(this,Pn,void 0))}};Pn=new WeakMap;Yr=new WeakMap;var ir=class{};ir.Delay=u0;ir.Distance=c0;var bl=Object.freeze({activationConstraints(e,t){var r;const{pointerType:n,target:o}=e;if(!(n==="mouse"&&Lr(o)&&(t.handle===o||(r=t.handle)!=null&&r.contains(o))))return n==="touch"?[new ir.Delay({value:250,tolerance:5})]:_1(o)&&!e.defaultPrevented?[new ir.Delay({value:200,tolerance:0})]:[new ir.Delay({value:200,tolerance:10}),new ir.Distance({value:5})]},preventActivation(e,t){var r;const{target:n}=e;return n===t.element||n===t.handle||!Lr(n)||(r=t.handle)!=null&&r.contains(n)?!1:Fk(n)}}),Mn,ka=class extends $n{constructor(t,r){super(t),this.manager=t,this.options=r,We(this,Mn,new Set),this.listeners=new Xh,this.latest={event:void 0,coordinates:void 0},this.handleMove=()=>{const{event:n,coordinates:o}=this.latest;!n||!o||this.manager.actions.move({event:n,to:o})},this.handleCancel=this.handleCancel.bind(this),this.handlePointerUp=this.handlePointerUp.bind(this),this.handleKeyDown=this.handleKeyDown.bind(this)}activationConstraints(t,r,n=this.options){const{activationConstraints:o=bl.activationConstraints}=n??{};return typeof o=="function"?o(t,r):o}bind(t,r=this.options){return wt(()=>{var o;const i=new AbortController,{signal:a}=i,s=c=>{m1(c)&&this.handlePointerDown(c,t,r)};let l=[(o=t.handle)!=null?o:t.element];r!=null&&r.activatorElements&&(Array.isArray(r.activatorElements)?l=r.activatorElements:l=r.activatorElements(t));for(const c of l)c&&(f0(c.ownerDocument.defaultView),c.addEventListener("pointerdown",s,{signal:a}));return()=>i.abort()})}handlePointerDown(t,r,n){if(this.disabled||!t.isPrimary||t.button!==0||!Lr(t.target)||r.disabled||d0(t)||!this.manager.dragOperation.status.idle)return;const{preventActivation:o=bl.preventActivation}=n??{};if(o!=null&&o(t,r))return;const{target:i}=t,a=Or(i)&&i.draggable&&i.getAttribute("draggable")==="true",s=Wn(r.element),{x:l,y:c}=Hn(t);this.initialCoordinates={x:l*s.scaleX+s.x,y:c*s.scaleY+s.y};const d=this.activationConstraints(t,r,n);t.sensor=this;const p=new jk(d,_=>this.handleStart(r,_));p.signal.onabort=()=>this.handleCancel(t),p.onEvent(t),this.controller=p;const f=al(),g=this.listeners.bind(f,[{type:"pointermove",listener:_=>this.handlePointerMove(_,r)},{type:"pointerup",listener:this.handlePointerUp,options:{capture:!0}},{type:"pointercancel",listener:this.handleCancel},{type:"dragstart",listener:a?this.handleCancel:Mi,options:{capture:!0}}]),h=()=>{g(),this.initialCoordinates=void 0};De(this,Mn).add(h)}handlePointerMove(t,r){var n,o;if(((n=this.controller)==null?void 0:n.activated)===!1){(o=this.controller)==null||o.onEvent(t);return}if(this.manager.dragOperation.status.dragging){const i=Hn(t),a=Wn(r.element);i.x=i.x*a.scaleX+a.x,i.y=i.y*a.scaleY+a.y,t.preventDefault(),t.stopPropagation(),this.latest.event=t,this.latest.coordinates=i,ga.schedule(this.handleMove)}}handlePointerUp(t){const{status:r}=this.manager.dragOperation;if(!r.idle){t.preventDefault(),t.stopPropagation();const n=!r.initialized;this.manager.actions.stop({event:t,canceled:n})}this.cleanup()}handleKeyDown(t){t.key==="Escape"&&(t.preventDefault(),this.handleCancel(t))}handleStart(t,r){const{manager:n,initialCoordinates:o}=this;if(!o||!n.dragOperation.status.idle||r.defaultPrevented)return;if(n.actions.start({coordinates:o,event:r,source:t}).signal.aborted)return this.cleanup();r.preventDefault();const s=ro(r.target).body;try{s.setPointerCapture(r.pointerId)}catch{this.handleCancel(r);return}const l=Lr(r.target)?[r.target,s]:s,c=this.listeners.bind(l,[{type:"touchmove",listener:Mi,options:{passive:!1}},{type:"click",listener:Mi},{type:"contextmenu",listener:Mi},{type:"keydown",listener:this.handleKeyDown}]);De(this,Mn).add(c)}handleCancel(t){const{dragOperation:r}=this.manager;r.status.initialized&&this.manager.actions.stop({event:t,canceled:!0}),this.cleanup()}cleanup(){const{controller:t}=this;this.controller=void 0,t&&!t.signal.aborted&&t.abort(),this.latest={event:void 0,coordinates:void 0},De(this,Mn).forEach(r=>r()),De(this,Mn).clear()}destroy(){this.cleanup(),this.listeners.clear()}};Mn=new WeakMap;ka.configure=pi(ka);ka.defaults=bl;var jv=ka;function d0(e){return"sensor"in e}function Mi(e){e.preventDefault()}function p0(){}var Dd=new WeakSet;function f0(e){!e||Dd.has(e)||(e.addEventListener("touchmove",p0,{capture:!1,passive:!1}),Dd.add(e))}var Dr={modifiers:[],plugins:[R1,Wc,N1,gi,s0],sensors:[jv,l0]},Av=class extends Mk{constructor(e={}){const t=Ut(e.plugins,Dr.plugins),r=Ut(e.sensors,Dr.sensors),n=Ut(e.modifiers,Dr.modifiers);super(Rc(ri({},e),{plugins:[i0,mi,qa,...t],sensors:r,modifiers:n}))}},Pv,Mv,yl,Ar,Vc,Zc,_i=class extends(yl=ar,Mv=[Se],Pv=[Se],yl){constructor(e,t){var r=e,{element:n,effects:o=()=>[],handle:i}=r,a=uv(r,["element","effects","handle"]);super(ri({effects:()=>[...o(),()=>{var s,l;const{manager:c}=this;if(!c)return;const p=((l=(s=this.sensors)==null?void 0:s.map(Xo))!=null?l:[...c.sensors]).map(f=>{const g=f instanceof $n?f:c.registry.register(f.plugin),h=f instanceof $n?void 0:f.options;return g.bind(this,h)});return function(){p.forEach(g=>g())}}]},a),t),We(this,Vc,Ke(Ar,8,this)),Ke(Ar,11,this),We(this,Zc,Ke(Ar,12,this)),Ke(Ar,15,this),this.element=n,this.handle=i}};Ar=oo(yl);Vc=new WeakMap;Zc=new WeakMap;Bt(Ar,4,"handle",Mv,_i,Vc);Bt(Ar,4,"element",Pv,_i,Zc);fn(Ar,_i);var Dv,Tv,xl,Pr,Uc,ds,Ov,Lv,qo,Gc,Wa=class extends(xl=sr,Tv=[Se],Dv=[Se],xl){constructor(e,t){var r=e,{element:n,effects:o=()=>[]}=r,i=uv(r,["element","effects"]);const{collisionDetector:a=av}=i,s=c=>{const{manager:d,element:p}=this;if(!p||c===null){this.shape=void 0;return}if(!d)return;const f=new Ft(p),g=we(()=>this.shape);return f&&(g!=null&&g.equals(f))?g:(this.shape=f,f)},l=Kn(!1);super(Rc(ri({},i),{collisionDetector:a,effects:()=>[...o(),()=>{const{element:c,manager:d}=this;if(!d)return;const{dragOperation:p}=d,{source:f}=p;l.value=!!(f&&p.status.initialized&&c&&!this.disabled&&this.accepts(f))},()=>{const{element:c}=this;if(l.value&&c){const d=new Gk(c,s);return()=>{d.disconnect(),this.shape=void 0}}},()=>{var c;if((c=this.manager)!=null&&c.dragOperation.status.initialized)return()=>{this.shape=void 0}}]}),t),We(this,qo),We(this,Uc,Ke(Pr,8,this)),Ke(Pr,11,this),We(this,Gc,Ke(Pr,12,this)),Ke(Pr,15,this),this.element=n,this.refreshShape=()=>s()}set element(e){vt(this,qo,e,Lv)}get element(){var e;return(e=this.proxy)!=null?e:De(this,qo,Ov)}};Pr=oo(xl);Uc=new WeakMap;qo=new WeakSet;Gc=new WeakMap;ds=Bt(Pr,20,"#element",Tv,qo,Uc),Ov=ds.get,Lv=ds.set;Bt(Pr,4,"proxy",Dv,Wa,Gc);fn(Pr,Wa);function h0(e){return e!=null&&typeof e=="object"&&"current"in e}function Tr(e){var t;if(e!=null)return h0(e)?(t=e.current)!=null?t:void 0:e}var v0=typeof window<"u"&&typeof window.document<"u"&&typeof window.document.createElement<"u",io=v0?v.useLayoutEffect:v.useEffect;function g0(){const e=v.useState(0)[1];return v.useCallback(()=>{e(t=>t+1)},[e])}function Yc(e,t){const r=v.useRef(new Map),n=g0();return io(()=>{if(!e){r.current.clear();return}return wt(()=>{var o;let i=!1,a=!1;for(const s of r.current){const[l]=s,c=we(()=>s[1]),d=e[l];c!==d&&(i=!0,r.current.set(l,d),a=(o=t==null?void 0:t(l,c,d))!=null?o:!1)}i&&(a?queueMicrotask(()=>an.flushSync(n)):n())})},[e]),v.useMemo(()=>e&&new Proxy(e,{get(o,i){const a=o[i];return r.current.set(i,a),a}}),[e])}function m0(e,t){e()}function _n(e){const t=v.useRef(e);return io(()=>{t.current=e},[e]),t}function Ce(e,t,r=v.useEffect,n=Object.is){const o=v.useRef(e);r(()=>{const i=o.current;n(e,i)||(o.current=e,t(e,i))},[t,e])}function Nn(e,t){const r=v.useRef(Tr(e));io(()=>{const n=Tr(e);n!==r.current&&(r.current=n,t(n))})}var _0=Object.defineProperty,b0=Object.defineProperties,y0=Object.getOwnPropertyDescriptors,wa=Object.getOwnPropertySymbols,Rv=Object.prototype.hasOwnProperty,Fv=Object.prototype.propertyIsEnumerable,Td=(e,t,r)=>t in e?_0(e,t,{enumerable:!0,configurable:!0,writable:!0,value:r}):e[t]=r,Nv=(e,t)=>{for(var r in t||(t={}))Rv.call(t,r)&&Td(e,r,t[r]);if(wa)for(var r of wa(t))Fv.call(t,r)&&Td(e,r,t[r]);return e},Bv=(e,t)=>b0(e,y0(t)),x0=(e,t)=>{var r={};for(var n in e)Rv.call(e,n)&&t.indexOf(n)<0&&(r[n]=e[n]);if(e!=null&&wa)for(var n of wa(e))t.indexOf(n)<0&&Fv.call(e,n)&&(r[n]=e[n]);return r},k0=new Av,$v=v.createContext(k0),w0=v.memo(v.forwardRef(({children:e},t)=>{const[r,n]=v.useState(0),o=v.useRef(null),i=v.useRef(null),a=v.useMemo(()=>({renderer:{get rendering(){var s;return(s=o.current)!=null?s:Promise.resolve()}},trackRendering(s){o.current||(o.current=new Promise(l=>{i.current=l})),v.startTransition(()=>{s(),n(l=>l+1)})}}),[]);return io(()=>{var s;(s=i.current)==null||s.call(i),o.current=null},[e,r]),v.useImperativeHandle(t,()=>a),null})),ps=[void 0,Zt];function Kc(e){var t=e,{children:r,onCollision:n,onBeforeDragStart:o,onDragStart:i,onDragMove:a,onDragOver:s,onDragEnd:l}=t,c=x0(t,["children","onCollision","onBeforeDragStart","onDragStart","onDragMove","onDragOver","onDragEnd"]);const d=v.useRef(null),{plugins:p,modifiers:f,sensors:g}=c,h=Ut(p,Dr.plugins),_=Ut(g,Dr.sensors),y=Ut(f,Dr.modifiers),S=_n(o),I=_n(i),m=_n(s),b=_n(a),E=_n(l),x=_n(n),A=S0(()=>{var w;return(w=c.manager)!=null?w:new Av(c)});return v.useEffect(()=>{if(!d.current)throw new Error("Renderer not found");const{renderer:w,trackRendering:j}=d.current,{monitor:k}=A;A.renderer=w;const P=[k.addEventListener("beforedragstart",M=>{const R=S.current;R&&j(()=>R(M,A))}),k.addEventListener("dragstart",M=>{var R;return(R=I.current)==null?void 0:R.call(I,M,A)}),k.addEventListener("dragover",M=>{const R=m.current;R&&j(()=>R(M,A))}),k.addEventListener("dragmove",M=>{const R=b.current;R&&j(()=>R(M,A))}),k.addEventListener("dragend",M=>{const R=E.current;R&&j(()=>R(M,A))}),k.addEventListener("collision",M=>{var R;return(R=x.current)==null?void 0:R.call(x,M,A)})];return()=>P.forEach(M=>M())},[A]),Ce(h,()=>A&&(A.plugins=h),...ps),Ce(_,()=>A&&(A.sensors=_),...ps),Ce(y,()=>A&&(A.modifiers=y),...ps),u.jsxs($v.Provider,{value:A,children:[u.jsx(w0,{ref:d,children:r}),r]})}function S0(e){const t=v.useRef(null);return t.current||(t.current=e()),v.useInsertionEffect(()=>()=>{var r;return(r=t.current)==null?void 0:r.destroy()},[]),t.current}function Hv(){return v.useContext($v)}function Xc(e){var t;const r=(t=Hv())!=null?t:void 0,[n]=v.useState(()=>e(r));return n.manager!==r&&(n.manager=r),io(n.register,[r,n]),n}function I0(e){const{disabled:t,data:r,element:n,handle:o,id:i,modifiers:a,sensors:s,plugins:l}=e,c=Xc(p=>new _i(Bv(Nv({},e),{register:!1,handle:Tr(o),element:Tr(n)}),p)),d=Yc(c,z0);return Ce(i,()=>c.id=i),Nn(o,p=>c.handle=p),Nn(n,p=>c.element=p),Ce(r,()=>r&&(c.data=r)),Ce(t,()=>c.disabled=t===!0),Ce(s,()=>c.sensors=s),Ce(a,()=>c.modifiers=a,void 0,Zt),Ce(l,()=>c.plugins=l,void 0,Zt),Ce(e.alignment,()=>c.alignment=e.alignment),{draggable:d,get isDragging(){return d.isDragging},get isDropping(){return d.isDropping},get isDragSource(){return d.isDragSource},handleRef:v.useCallback(p=>{c.handle=p??void 0},[c]),ref:v.useCallback(p=>{var f,g;!p&&((f=c.element)!=null&&f.isConnected)&&!((g=c.manager)!=null&&g.dragOperation.status.idle)||(c.element=p??void 0)},[c])}}function z0(e,t,r){return!!(e==="isDragSource"&&!r&&t)}var E0=Object.create,qv=Object.defineProperty,C0=Object.getOwnPropertyDescriptor,Wv=(e,t)=>(t=Symbol[e])?t:Symbol.for("Symbol."+e),Va=e=>{throw TypeError(e)},j0=(e,t,r)=>t in e?qv(e,t,{enumerable:!0,configurable:!0,writable:!0,value:r}):e[t]=r,A0=e=>{var t;return[,,,E0((t=e==null?void 0:e[Wv("metadata")])!=null?t:null)]},Vv=["class","method","getter","setter","accessor","field","value","get","set"],Zv=e=>e!==void 0&&typeof e!="function"?Va("Function expected"):e,P0=(e,t,r,n,o)=>({kind:Vv[e],name:t,metadata:n,addInitializer:i=>r._?Va("Already initialized"):o.push(Zv(i||null))}),M0=(e,t)=>j0(t,Wv("metadata"),e[3]),D0=(e,t,r,n)=>{for(var o=0,i=e[t>>1],a=i&&i.length;o<a;o++)i[o].call(r);return n},Uv=(e,t,r,n,o,i)=>{for(var a,s,l,c,d=t&7,p=!1,f=!1,g=2,h=Vv[d+5],_=e[g]||(e[g]=[]),y=(o=o.prototype,C0(o,r)),S=n.length-1;S>=0;S--)l=P0(d,r,s={},e[3],_),l.static=p,l.private=f,c=l.access={has:I=>r in I},c.get=I=>I[r],a=(0,n[S])(y[h],l),s._=1,Zv(a)&&(y[h]=a);return y&&qv(o,r,y),o},Gv=(e,t,r)=>t.has(e)||Va("Cannot "+r),T0=(e,t,r)=>(Gv(e,t,"read from private field"),t.get(e)),O0=(e,t,r)=>t.has(e)?Va("Cannot add the same private member more than once"):t instanceof WeakSet?t.add(e):t.set(e,r),L0=(e,t,r,n)=>(Gv(e,t,"write to private field"),t.set(e,r),r),Jr=class kl{constructor(t,r){this.x=t,this.y=r}static delta(t,r){return new kl(t.x-r.x,t.y-r.y)}static distance(t,r){return Math.hypot(t.x-r.x,t.y-r.y)}static equals(t,r){return t.x===r.x&&t.y===r.y}static from({x:t,y:r}){return new kl(t,r)}},Yv,Kv,wl,ia,bi,Jc=class extends(wl=dn,Kv=[qe],Yv=[qe],wl){constructor(e){const t=Jr.from(e);super(t,(r,n)=>Jr.equals(r,n)),D0(bi,5,this),O0(this,ia,0),this.velocity={x:0,y:0}}get delta(){return Jr.delta(this.current,this.initial)}get direction(){const{current:e,previous:t}=this;if(!t)return null;const r={x:e.x-t.x,y:e.y-t.y};return!r.x&&!r.y?null:Math.abs(r.x)>Math.abs(r.y)?r.x>0?"right":"left":r.y>0?"down":"up"}get current(){return super.current}set current(e){const{current:t}=this,r=Jr.from(e),n={x:r.x-t.x,y:r.y-t.y},o=Date.now(),i=o-T0(this,ia),a=s=>Math.round(s/i*100);Be(()=>{L0(this,ia,o),this.velocity={x:a(n.x),y:a(n.y)},super.current=r})}reset(e=this.defaultValue){super.reset(Jr.from(e)),this.velocity={x:0,y:0}}};bi=A0(wl);ia=new WeakMap;Uv(bi,2,"delta",Kv,Jc);Uv(bi,2,"direction",Yv,Jc);M0(bi,Jc);var Xv=(e=>(e.Horizontal="x",e.Vertical="y",e))(Xv||{});Object.values(Xv);var R0=({dragOperation:e,droppable:t})=>{const r=e.position.current;if(!r)return null;const{id:n}=t;if(!t.shape)return null;if(t.shape.containsPoint(r)){const o=Jr.distance(t.shape.center,r);return{id:n,value:1/o,type:lr.PointerIntersection,priority:Ot.High}}return null},F0=({dragOperation:e,droppable:t})=>{const{shape:r}=e;if(!t.shape||!(r!=null&&r.current))return null;const n=r.current.intersectionArea(t.shape);if(n){const{position:o}=e,i=Jr.distance(t.shape.center,o.current),s=n/(r.current.area+t.shape.area-n)/i;return{id:t.id,value:s,type:lr.ShapeIntersection,priority:Ot.Normal}}return null},N0=e=>{var t;return(t=R0(e))!=null?t:F0(e)};function Qc(e){const{collisionDetector:t,data:r,disabled:n,element:o,id:i,accept:a,type:s}=e,l=Xc(d=>new Wa(Bv(Nv({},e),{register:!1,element:Tr(o)}),d)),c=Yc(l);return Ce(i,()=>l.id=i),Nn(o,d=>l.element=d),Ce(a,()=>l.accept=a,void 0,Zt),Ce(t,()=>l.collisionDetector=t??N0),Ce(r,()=>r&&(l.data=r)),Ce(n,()=>l.disabled=n===!0),Ce(s,()=>l.type=s),{droppable:c,get isDropTarget(){return c.isDropTarget},ref:v.useCallback(d=>{var p,f;!d&&((p=l.element)!=null&&p.isConnected)&&!((f=l.manager)!=null&&f.dragOperation.status.idle)||(l.element=d??void 0)},[l])}}var B0=Object.create,Jv=Object.defineProperty,$0=Object.defineProperties,H0=Object.getOwnPropertyDescriptor,q0=Object.getOwnPropertyDescriptors,Sa=Object.getOwnPropertySymbols,Qv=Object.prototype.hasOwnProperty,eg=Object.prototype.propertyIsEnumerable,W0=(e,t)=>(t=Symbol[e])?t:Symbol.for("Symbol."+e),yi=e=>{throw TypeError(e)},Sl=(e,t,r)=>t in e?Jv(e,t,{enumerable:!0,configurable:!0,writable:!0,value:r}):e[t]=r,Od=(e,t)=>{for(var r in t||(t={}))Qv.call(t,r)&&Sl(e,r,t[r]);if(Sa)for(var r of Sa(t))eg.call(t,r)&&Sl(e,r,t[r]);return e},Ld=(e,t)=>$0(e,q0(t)),V0=(e,t)=>{var r={};for(var n in e)Qv.call(e,n)&&t.indexOf(n)<0&&(r[n]=e[n]);if(e!=null&&Sa)for(var n of Sa(e))t.indexOf(n)<0&&eg.call(e,n)&&(r[n]=e[n]);return r},Z0=e=>{var t;return[,,,B0((t=void 0)!=null?t:null)]},tg=["class","method","getter","setter","accessor","field","value","get","set"],Mo=e=>e!==void 0&&typeof e!="function"?yi("Function expected"):e,U0=(e,t,r,n,o)=>({kind:tg[e],name:t,metadata:n,addInitializer:i=>r._?yi("Already initialized"):o.push(Mo(i||null))}),G0=(e,t)=>Sl(t,W0("metadata"),e[3]),Di=(e,t,r,n)=>{for(var o=0,i=e[t>>1],a=i&&i.length;o<a;o++)t&1?i[o].call(r):n=i[o].call(r,n);return n},rg=(e,t,r,n,o,i)=>{for(var a,s,l,c,d,p=t&7,f=!1,g=!1,h=e.length+1,_=tg[p+5],y=e[h-1]=[],S=e[h]||(e[h]=[]),I=(o=o.prototype,H0({get[r](){return Do(this,i)},set[r](b){return Kr(this,i,b)}},r)),m=n.length-1;m>=0;m--)c=U0(p,r,l={},e[3],S),c.static=f,c.private=g,d=c.access={has:b=>r in b},d.get=b=>b[r],d.set=(b,E)=>b[r]=E,s=(0,n[m])({get:I.get,set:I.set},c),l._=1,s===void 0?Mo(s)&&(I[_]=s):typeof s!="object"||s===null?yi("Object expected"):(Mo(a=s.get)&&(I.get=a),Mo(a=s.set)&&(I.set=a),Mo(a=s.init)&&y.unshift(a));return I&&Jv(o,r,I),o},ng=(e,t,r)=>t.has(e)||yi("Cannot "+r),Do=(e,t,r)=>(ng(e,t,"read from private field"),t.get(e)),vo=(e,t,r)=>t.has(e)?yi("Cannot add the same private member more than once"):t instanceof WeakSet?t.add(e):t.set(e,r),Kr=(e,t,r,n)=>(ng(e,t,"write to private field"),t.set(e,r),r);function en(e){return e instanceof ru||e instanceof sg}var Ti=10,Y0=class extends ot{constructor(e){super(e);const t=wt(()=>{const{dragOperation:n}=e;if(ti(n.activatorEvent)&&en(n.source)&&n.status.initialized){const o=e.registry.plugins.get(mi);if(o)return o.disable(),()=>o.enable()}}),r=e.monitor.addEventListener("dragmove",(n,o)=>{queueMicrotask(()=>{if(this.disabled||n.defaultPrevented||!n.nativeEvent)return;const{dragOperation:i}=o;if(!ti(n.nativeEvent)||!en(i.source)||!i.shape)return;const{actions:a,collisionObserver:s,registry:l}=o,{by:c}=n;if(!c)return;const d=K0(c),{source:p,target:f}=i,{center:g}=i.shape.current,h=[],_=[];Be(()=>{for(const E of l.droppables){const{id:x}=E;if(!E.accepts(p)||x===(f==null?void 0:f.id)&&en(E)||!E.element)continue;let A=E.shape;const w=new Ft(E.element,{getBoundingClientRect:j=>Qo(j,void 0,.2)});!w.height||!w.width||(d=="down"&&g.y+Ti<w.center.y||d=="up"&&g.y-Ti>w.center.y||d=="left"&&g.x-Ti>w.center.x||d=="right"&&g.x+Ti<w.center.x)&&(h.push(E),E.shape=w,_.push(()=>E.shape=A))}}),n.preventDefault(),s.disable();const y=s.computeCollisions(h,k1);Be(()=>_.forEach(E=>E()));const[S]=y;if(!S)return;const{id:I}=S,{index:m,group:b}=p.sortable;a.setDropTarget(I).then(()=>{const{source:E,target:x,shape:A}=i;if(!E||!en(E)||!A)return;const{index:w,group:j,target:k}=E.sortable,P=m!==w||b!==j,M=P?k:x==null?void 0:x.element;if(!M)return;ov(M);const R=new Ft(M);if(!R)return;const $=Et.delta(R,Et.from(A.current.boundingRectangle),E.alignment);a.move({by:$}),P?a.setDropTarget(E.id).then(()=>s.enable()):s.enable()})})});this.destroy=()=>{r(),t()}}};function K0(e){const{x:t,y:r}=e;if(t>0)return"right";if(t<0)return"left";if(r>0)return"down";if(r<0)return"up"}var X0=Object.defineProperty,J0=Object.defineProperties,Q0=Object.getOwnPropertyDescriptors,Rd=Object.getOwnPropertySymbols,ew=Object.prototype.hasOwnProperty,tw=Object.prototype.propertyIsEnumerable,Fd=(e,t,r)=>t in e?X0(e,t,{enumerable:!0,configurable:!0,writable:!0,value:r}):e[t]=r,bn=(e,t)=>{for(var r in t||(t={}))ew.call(t,r)&&Fd(e,r,t[r]);if(Rd)for(var r of Rd(t))tw.call(t,r)&&Fd(e,r,t[r]);return e},yn=(e,t)=>J0(e,Q0(t));function rw(e,t,r){if(t===r)return e;const n=e.slice();return n.splice(r,0,n.splice(t,1)[0]),n}function fs(e){return"initialIndex"in e&&typeof e.initialIndex=="number"&&"index"in e&&typeof e.index=="number"}function nw(e,t,r){var n,o,i;const{source:a,target:s,canceled:l}=t.operation;if(!a||!s||l)return"preventDefault"in t&&t.preventDefault(),e;const c=(b,E)=>b===E||typeof b=="object"&&"id"in b&&b.id===E;if(Array.isArray(e)){const b=e.findIndex(x=>c(x,a.id)),E=e.findIndex(x=>c(x,s.id));if(b===-1||E===-1){if(fs(a)){const x=a.initialIndex,A=a.index;return x===A||x<0||x>=e.length?("preventDefault"in t&&t.preventDefault(),e):r(e,x,A)}return e}if(!l&&"index"in a&&typeof a.index=="number"){const x=a.index;if(x!==b)return r(e,b,x)}return r(e,b,E)}const d=Object.entries(e);let p=-1,f,g=-1,h;for(const[b,E]of d)if(p===-1&&(p=E.findIndex(x=>c(x,a.id)),p!==-1&&(f=b)),g===-1&&(g=E.findIndex(x=>c(x,s.id)),g!==-1&&(h=b)),p!==-1&&g!==-1)break;if(p===-1&&fs(a)){const b=a.initialGroup,E=a.initialIndex,x=a.group,A=a.index;if(b==null||x==null||!(b in e)||!(x in e)||b===x&&E===A)return"preventDefault"in t&&t.preventDefault(),e;if(b===x)return yn(bn({},e),{[b]:r(e[b],E,A)});const w=e[b][E];return yn(bn({},e),{[b]:[...e[b].slice(0,E),...e[b].slice(E+1)],[x]:[...e[x].slice(0,A),w,...e[x].slice(A)]})}if(!a.manager)return e;const{dragOperation:_}=a.manager,y=(o=(n=_.shape)==null?void 0:n.current.center)!=null?o:_.position.current;if(h==null&&s.id in e){const b=s.shape&&y.y>s.shape.center.y?e[s.id].length:0;h=s.id,g=b}if(f==null||h==null||f===h&&p===g){if(f!=null&&f===h&&p===g&&fs(a)){const b=a.group!=null&&a.group!==f,E=a.index!==p;if(b||E){const x=(i=a.group)!=null?i:f;if(x in e){if(f===x)return yn(bn({},e),{[f]:r(e[f],p,a.index)});const A=e[f][p];return yn(bn({},e),{[f]:[...e[f].slice(0,p),...e[f].slice(p+1)],[x]:[...e[x].slice(0,a.index),A,...e[x].slice(a.index)]})}}}return"preventDefault"in t&&t.preventDefault(),e}if(f===h)return yn(bn({},e),{[f]:r(e[f],p,g)});const I=s.shape&&Math.round(y.y)>Math.round(s.shape.center.y)?1:0,m=e[f][p];return yn(bn({},e),{[f]:[...e[f].slice(0,p),...e[f].slice(p+1)],[h]:[...e[h].slice(0,g+I),m,...e[h].slice(g+I)]})}function ow(e,t){return nw(e,t,rw)}var Nd="__default__",iw=class extends ot{constructor(e){super(e);const t=()=>{const n=new Map;for(const o of e.registry.droppables)if(o instanceof ru){const{sortable:i}=o,{group:a}=i;let s=n.get(a);s||(s=new Set,n.set(a,s)),s.add(i)}for(const[o,i]of n)n.set(o,new Set(Oi(i)));return n},r=[e.monitor.addEventListener("dragover",(n,o)=>{if(this.disabled)return;const{dragOperation:i}=o,{source:a,target:s}=i;if(!en(a)||!en(s)||a.sortable===s.sortable)return;const l=t(),c=a.sortable.group===s.sortable.group,d=l.get(a.sortable.group),p=c?d:l.get(s.sortable.group);!d||!p||queueMicrotask(()=>{n.defaultPrevented||o.renderer.rendering.then(()=>{var f,g,h;const _=t();for(const[k,P]of l.entries()){const M=Array.from(P).entries();for(const[R,$]of M)if($.index!==R||$.group!==k||!((f=_.get(k))!=null&&f.has($)))return}const y=a.sortable.element,S=s.sortable.element;if(!S||!y||!c&&s.id===a.sortable.group)return;const I=Oi(d),m=c?I:Oi(p),b=(g=a.sortable.group)!=null?g:Nd,E=(h=s.sortable.group)!=null?h:Nd,x={[b]:I,[E]:m},A=ow(x,n);if(x===A)return;const w=A[E].indexOf(a.sortable),j=A[E].indexOf(s.sortable);o.collisionObserver.disable(),Bd(y,w,S,j),Be(()=>{for(const[k,P]of A[b].entries())P.index=k;if(!c)for(const[k,P]of A[E].entries())P.group=s.sortable.group,P.index=k}),o.actions.setDropTarget(a.id).then(()=>o.collisionObserver.enable())})})}),e.monitor.addEventListener("dragend",(n,o)=>{if(!n.canceled)return;const{dragOperation:i}=o,{source:a}=i;en(a)&&(a.sortable.initialIndex===a.sortable.index&&a.sortable.initialGroup===a.sortable.group||queueMicrotask(()=>{const s=t(),l=s.get(a.sortable.initialGroup);l&&o.renderer.rendering.then(()=>{for(const[g,h]of s.entries()){const _=Array.from(h).entries();for(const[y,S]of _)if(S.index!==y||S.group!==g)return}const c=Oi(l),d=a.sortable.element,p=c[a.sortable.initialIndex],f=p==null?void 0:p.element;!p||!f||!d||(Bd(d,p.index,f,a.index),Be(()=>{for(const[g,h]of s.entries()){const _=Array.from(h).values();for(const y of _)y.index=y.initialIndex,y.group=y.initialGroup}}))})}))})];this.destroy=()=>{for(const n of r)n()}}};function Bd(e,t,r,n){const o=n<t?"afterend":"beforebegin";r.insertAdjacentElement(o,e)}function aw(e,t){return e.index-t.index}function Oi(e){return Array.from(e).sort(aw)}var $d=[Y0,iw],og={duration:250,easing:"cubic-bezier(0.25, 1, 0.5, 1)",idle:!1},Li=new nk,ig,ag,Mr,eu,To,Oo,tu,Dn;ag=[Se],ig=[Se];var Za=class{constructor(e,t){vo(this,eu,Di(Mr,8,this)),Di(Mr,11,this),vo(this,To),vo(this,Oo),vo(this,tu,Di(Mr,12,this)),Di(Mr,15,this),vo(this,Dn),this.register=()=>(Be(()=>{var f,g;(f=this.manager)==null||f.registry.register(this.droppable),(g=this.manager)==null||g.registry.register(this.draggable)}),()=>this.unregister()),this.unregister=()=>{Be(()=>{var f,g;(f=this.manager)==null||f.registry.unregister(this.droppable),(g=this.manager)==null||g.registry.unregister(this.draggable)})},this.destroy=()=>{Be(()=>{this.droppable.destroy(),this.draggable.destroy()})};var r=e,{effects:n=()=>[],group:o,index:i,sensors:a,type:s,transition:l=og,plugins:c}=r,d=V0(r,["effects","group","index","sensors","type","transition","plugins"]);const p=Ut(c,$d);this.droppable=new ru(d,t,this),this.draggable=new sg(Ld(Od({},d),{plugins:p,effects:()=>[()=>{var f,g,h;const _=(f=this.manager)==null?void 0:f.dragOperation.status;_!=null&&_.initializing&&this.id===((h=(g=this.manager)==null?void 0:g.dragOperation.source)==null?void 0:h.id)&&Li.clear(this.manager),_!=null&&_.dragging&&Li.set(this.manager,this.id,we(()=>({initialIndex:this.index,initialGroup:this.group})))},()=>{const{index:f,group:g,manager:h}=this,_=Do(this,Oo),y=Do(this,To);(f!==_||g!==y)&&(Kr(this,Oo,f),Kr(this,To,g),this.animate())},()=>{var f,g;const{target:h}=this,{isDragSource:_}=this.draggable;((g=(f=this.draggable.pluginConfig(gi))==null?void 0:f.feedback)!=null?g:"default")==="move"&&_&&(this.droppable.disabled=!h)},...n()],type:s,sensors:a}),t,this),Kr(this,Dn,d.element),this.manager=t,this.index=i,Kr(this,Oo,i),this.group=o,Kr(this,To,o),this.type=s,this.transition=l}get initialIndex(){var e,t;return(t=(e=Li.get(this.manager,this.id))==null?void 0:e.initialIndex)!=null?t:this.index}get initialGroup(){var e,t;return(t=(e=Li.get(this.manager,this.id))==null?void 0:e.initialGroup)!=null?t:this.group}animate(){we(()=>{const{manager:e,transition:t}=this,{shape:r}=this.droppable;if(!e)return;const{idle:n}=e.dragOperation.status;!r||!t||n&&!t.idle||e.renderer.rendering.then(()=>{const{element:o}=this;if(!o)return;for(const d of o.getAnimations())"transitionProperty"in d&&(d.transitionProperty==="transform"||d.transitionProperty==="translate"||d.transitionProperty==="scale")&&d.cancel();const i=this.refreshShape();if(!i)return;const a={x:r.boundingRectangle.left-i.boundingRectangle.left,y:r.boundingRectangle.top-i.boundingRectangle.top},{translate:s}=Kt(o),l=Id(o,s,!1),c=Id(o,s);if(a.x||a.y){const d=Tc(Ct(o))?Ld(Od({},t),{duration:0}):t;iv({element:o,keyframes:{translate:[`${l.x+a.x}px ${l.y+a.y}px ${l.z}`,`${c.x}px ${c.y}px ${c.z}`]},options:d}).then(()=>{e.dragOperation.status.dragging||(this.droppable.shape=void 0)})}})})}get manager(){return this.draggable.manager}set manager(e){Be(()=>{this.draggable.manager=e,this.droppable.manager=e})}set element(e){Be(()=>{const t=Do(this,Dn),r=this.droppable.element,n=this.draggable.element;(!r||r===t)&&(this.droppable.element=e),(!n||n===t)&&(this.draggable.element=e),Kr(this,Dn,e)})}get element(){var e,t;const r=Do(this,Dn);if(r)return(t=(e=sl.get(r))!=null?e:r)!=null?t:this.droppable.element}set target(e){this.droppable.element=e}get target(){return this.droppable.element}set source(e){this.draggable.element=e}get source(){return this.draggable.element}get disabled(){return this.draggable.disabled&&this.droppable.disabled}set plugins(e){this.draggable.plugins=Ut(e,$d)}set disabled(e){Be(()=>{this.droppable.disabled=e,this.draggable.disabled=e})}set data(e){Be(()=>{this.droppable.data=e,this.draggable.data=e})}set handle(e){this.draggable.handle=e}set id(e){this.droppable.id=e,this.draggable.id=e}get id(){return this.droppable.id}set sensors(e){this.draggable.sensors=e}set modifiers(e){this.draggable.modifiers=e}set collisionPriority(e){this.droppable.collisionPriority=e}set collisionDetector(e){this.droppable.collisionDetector=e??av}set alignment(e){this.draggable.alignment=e}get alignment(){return this.draggable.alignment}set type(e){Be(()=>{this.droppable.type=e,this.draggable.type=e})}get type(){return this.draggable.type}set accept(e){this.droppable.accept=e}get accept(){return this.droppable.accept}get isDropTarget(){return this.droppable.isDropTarget}get isDragSource(){return this.draggable.isDragSource}get isDragging(){return this.draggable.isDragging}get isDropping(){return this.draggable.isDropping}get status(){return this.draggable.status}refreshShape(){return this.droppable.refreshShape()}accepts(e){return this.droppable.accepts(e)}};Mr=Z0();eu=new WeakMap;To=new WeakMap;Oo=new WeakMap;tu=new WeakMap;Dn=new WeakMap;rg(Mr,4,"index",ag,Za,eu);rg(Mr,4,"group",ig,Za,tu);G0(Mr,Za);var sg=class extends _i{constructor(e,t,r){super(e,t),this.sortable=r}get index(){return this.sortable.index}get initialIndex(){return this.sortable.initialIndex}get group(){return this.sortable.group}get initialGroup(){return this.sortable.initialGroup}},ru=class extends Wa{constructor(e,t,r){super(e,t),this.sortable=r}get index(){return this.sortable.index}get group(){return this.sortable.group}},sw=Object.defineProperty,lw=Object.defineProperties,cw=Object.getOwnPropertyDescriptors,Hd=Object.getOwnPropertySymbols,uw=Object.prototype.hasOwnProperty,dw=Object.prototype.propertyIsEnumerable,qd=(e,t,r)=>t in e?sw(e,t,{enumerable:!0,configurable:!0,writable:!0,value:r}):e[t]=r,hs=(e,t)=>{for(var r in t||(t={}))uw.call(t,r)&&qd(e,r,t[r]);if(Hd)for(var r of Hd(t))dw.call(t,r)&&qd(e,r,t[r]);return e},pw=(e,t)=>lw(e,cw(t));function nu(e){const{accept:t,collisionDetector:r,collisionPriority:n,id:o,data:i,element:a,handle:s,index:l,group:c,disabled:d,modifiers:p,sensors:f,target:g,type:h,plugins:_}=e,y=hs(hs({},og),e.transition),S=Xc(m=>new Za(pw(hs({},e),{transition:y,register:!1,handle:Tr(s),element:Tr(a),target:Tr(g)}),m)),I=Yc(S,fw);return Ce(o,()=>S.id=o),io(()=>{Be(()=>{S.group=c,S.index=l})},[S,c,l]),Ce(h,()=>S.type=h),Ce(t,()=>S.accept=t,void 0,Zt),Ce(i,()=>i&&(S.data=i)),Ce(l,()=>{var m;(m=S.manager)!=null&&m.dragOperation.status.idle&&(y!=null&&y.idle)&&S.refreshShape()},m0),Nn(s,m=>S.handle=m),Nn(a,m=>S.element=m),Nn(g,m=>S.target=m),Ce(d,()=>S.disabled=d===!0),Ce(f,()=>S.sensors=f),Ce(r,()=>S.collisionDetector=r),Ce(n,()=>S.collisionPriority=n),Ce(_,()=>S.plugins=_,void 0,Zt),Ce(y,()=>S.transition=y,void 0,Zt),Ce(p,()=>S.modifiers=p,void 0,Zt),Ce(e.alignment,()=>S.alignment=e.alignment),{sortable:I,get isDragging(){return I.isDragging},get isDropping(){return I.isDropping},get isDragSource(){return I.isDragSource},get isDropTarget(){return I.isDropTarget},handleRef:v.useCallback(m=>{S.handle=m??void 0},[S]),ref:v.useCallback(m=>{var b,E;!m&&((b=S.element)!=null&&b.isConnected)&&!((E=S.manager)!=null&&E.dragOperation.status.idle)||(S.element=m??void 0)},[S]),sourceRef:v.useCallback(m=>{var b,E;!m&&((b=S.source)!=null&&b.isConnected)&&!((E=S.manager)!=null&&E.dragOperation.status.idle)||(S.source=m??void 0)},[S]),targetRef:v.useCallback(m=>{var b,E;!m&&((b=S.target)!=null&&b.isConnected)&&!((E=S.manager)!=null&&E.dragOperation.status.idle)||(S.target=m??void 0)},[S])}}function fw(e,t,r){return!!(e==="isDragSource"&&!r&&t)}function lg(e,t,r){var n=this,o=v.useRef(null),i=v.useRef(0),a=v.useRef(null),s=v.useRef([]),l=v.useRef(),c=v.useRef(),d=v.useRef(e),p=v.useRef(!0);v.useEffect(function(){d.current=e},[e]);var f=!t&&t!==0&&typeof window<"u";if(typeof e!="function")throw new TypeError("Expected a function");t=+t||0;var g=!!(r=r||{}).leading,h=!("trailing"in r)||!!r.trailing,_="maxWait"in r,y=_?Math.max(+r.maxWait||0,t):null;v.useEffect(function(){return p.current=!0,function(){p.current=!1}},[]);var S=v.useMemo(function(){var I=function(w){var j=s.current,k=l.current;return s.current=l.current=null,i.current=w,c.current=d.current.apply(k,j)},m=function(w,j){f&&cancelAnimationFrame(a.current),a.current=f?requestAnimationFrame(w):setTimeout(w,j)},b=function(w){if(!p.current)return!1;var j=w-o.current;return!o.current||j>=t||j<0||_&&w-i.current>=y},E=function(w){return a.current=null,h&&s.current?I(w):(s.current=l.current=null,c.current)},x=function w(){var j=Date.now();if(b(j))return E(j);if(p.current){var k=t-(j-o.current),P=_?Math.min(k,y-(j-i.current)):k;m(w,P)}},A=function(){var w=Date.now(),j=b(w);if(s.current=[].slice.call(arguments),l.current=n,o.current=w,j){if(!a.current&&p.current)return i.current=o.current,m(x,t),g?I(o.current):c.current;if(_)return m(x,t),I(o.current)}return a.current||m(x,t),c.current};return A.cancel=function(){a.current&&(f?cancelAnimationFrame(a.current):clearTimeout(a.current)),i.current=0,s.current=o.current=l.current=a.current=null},A.isPending=function(){return!!a.current},A.flush=function(){return a.current?E(Date.now()):c.current},A},[g,_,t,y,h,f]);return S}function hw(e,t){return e===t}function Wd(e){return typeof e=="function"?function(){return e}:e}function uC(e,t,r){var n,o,i=r&&r.equalityFn||hw,a=(n=v.useState(Wd(e)),o=n[1],[n[0],v.useCallback(function(p){return o(Wd(p))},[])]),s=a[0],l=a[1],c=lg(v.useCallback(function(p){return l(p)},[l]),t,r),d=v.useRef(e);return i(d.current,e)||(c(e),d.current=e),[s,c]}function vw(e){return typeof e=="object"?e.key:e}function gw(e,t){const r=e.length;return new Proxy(e,{get(n,o,i){if(typeof o=="string"){const a=o.charCodeAt(0);if(a>=48&&a<=57){const s=+o;if(Number.isInteger(s)&&s>=0&&s<r){let l=n[s];if(typeof l!="object"){const c=t[s*2];l=n[s]={index:s,key:l,start:c,size:t[s*2+1],end:c+t[s*2+1],lane:0}}return l}}if(o==="length")return r}return Reflect.get(n,o,i)}})}function xn(e,t,r){let n=r.initialDeps??[],o,i=!0;function a(){const s=e();return(s.length!==n.length||s.some((c,d)=>n[d]!==c))&&(n=s,o=t(...s),r!=null&&r.onChange&&!(i&&r.skipInitialOnChange)&&r.onChange(o),i=!1),o}return a.updateDeps=s=>{n=s},a}function Vd(e,t){if(e===void 0)throw new Error("Unexpected undefined");return e}const Qr=(e,t)=>Math.abs(e-t)<1.01,mw=(e,t,r)=>{let n;return Object.assign(function(...o){e.clearTimeout(n),n=e.setTimeout(()=>t.apply(this,o),r)},{cancel:()=>{e.clearTimeout(n)}})};function _w({offset:e,isScrolling:t,elementMax:r,holdOffset:n,scrollOffset:o,pendingWrite:i,clampedMaxAtWrite:a,ownWriteAt:s}){var l;return t&&i===null&&e===o?"spurious":i!==null&&Math.abs(e-i.target)<1.5?"readBack":i!==null&&!i.smooth&&r!==null&&i.target>r+n+.5&&Math.abs(e-(r+n))<1.5||i!==null&&!i.smooth&&((l=i.lowMaxes)!=null&&l.some(c=>Math.abs(e-c)<1.5))?"clampedReadBack":a!==null&&Math.abs(e-a)<1.5?"clampedEcho":!t&&s!==null&&Math.abs(e-s)<1.5?"restEcho":"external"}const bw=e=>e==="smooth"||e==="smoothFinishing";function yw({kind:e,offset:t,command:r,target:n}){let o;const i=()=>o??(o=n());return e!=="spurious"&&e!=="readBack"&&e!=="clampedReadBack"&&(r==null?void 0:r.index)!=null&&r.phase!=="queued"&&!bw(r.phase)&&!Qr(t,r.lastTargetOffset)&&!Qr(t,i())&&(e!=="restEcho"||i()===r.lastTargetOffset)&&e!=="clampedEcho"}const Il=40;function xw(e){const t=e[e.length-1];if(t===void 0)return!1;let r=e.length-2;for(;r>=0&&t.t-e[r].t<Il;)r--;if(r<0)return!1;const n=e[r];let o=r-1;for(;o>=0&&n.t-e[o].t<Il;)o--;if(o<0)return!1;const i=e[o],a=(t.offset-n.offset)/(t.t-n.t),s=(n.offset-i.offset)/(n.t-i.t);return a*s>=0&&Math.abs(a)>=2*Math.abs(s)&&Math.abs(a)-Math.abs(s)>=.8}function kw(e){const t=e[e.length-1];if(t===void 0)return!1;let r=e.length-2;for(;r>=0&&t.t-e[r].t<Il;)r--;if(r<0)return!1;const n=e[r];return Math.abs(t.offset-n.offset)/(t.t-n.t)>=.05}let go;const Ia=()=>{if(go!==void 0)return go;if(typeof navigator>"u")return go=!1;if(/iP(hone|od|ad)/.test(navigator.userAgent))return go=!0;const e=navigator.maxTouchPoints;return go=navigator.platform==="MacIntel"&&e!==void 0&&e>0};let vs;const ww=()=>vs!==void 0?vs:vs=Ia()&&typeof CSS<"u"&&typeof CSS.supports=="function"&&CSS.supports("overflow-anchor: auto"),Sw=()=>!Ia()||ww();let Ri;const Iw=()=>{if(Ri!==void 0)return Ri;if(typeof navigator>"u")return Ri=!1;const e=navigator.userAgent;return Ri=/AppleWebKit/.test(e)&&!/Chrome|Chromium|Android|jsdom|HappyDOM/.test(e)},kn={capture:!0,passive:!0};class zw{constructor(t){this.host=t,this._touch=null,this.inMotion=()=>this._touch!==null&&this._touch.phase!=="lateFling",this.dragging=()=>{var r;return((r=this._touch)==null?void 0:r.phase)==="down"&&this._touch.moved},this.tail=()=>{var r;return((r=this._touch)==null?void 0:r.phase)==="tail"?this._touch.moved?"fling":"tap":null},this.onScroll=({isScrolling:r,ownReadBack:n,moved:o,external:i})=>{var a,s,l;return r&&((a=this._touch)==null?void 0:a.phase)==="tail"?this._openTail(this._touch.moved||!n,!1):((s=this._touch)==null?void 0:s.phase)==="lateFling"&&(this.host.now()>this._touch.until?this._touch=null:i&&r&&o&&this._openTail(!0,!1)),!n&&r&&o&&((l=this._touch)==null?void 0:l.phase)==="down"?(this._touch.moved=!0,!0):!1},this.touchStart=()=>{this.end(),this._touch={phase:"down",moved:!1}},this.touchEnd=()=>{var r;const n=((r=this._touch)==null?void 0:r.phase)==="down"&&this._touch.moved;this.end(),this._openTail(n,n)},this.end=()=>{var r;const n=this.host.getWindow();((r=this._touch)==null?void 0:r.phase)==="tail"&&n!=null&&n.clearTimeout(this._touch.timerId),this._touch=null},this.listen=r=>{const n=()=>this.touchStart(),o=()=>this.touchEnd();return r.addEventListener("touchstart",n,kn),r.addEventListener("touchend",o,kn),r.addEventListener("touchcancel",o,kn),()=>{r.removeEventListener("touchstart",n,kn),r.removeEventListener("touchend",o,kn),r.removeEventListener("touchcancel",o,kn),this.end()}},this._openTail=(r,n)=>{const o=this.host.getWindow();if(o==null)return;this.end();const i={phase:"tail",moved:r,awaitingFling:n,timerId:o.setTimeout(()=>{if(this.host.tailStillMoving()){this._openTail(i.moved,i.awaitingFling);return}this._touch=i.awaitingFling?{phase:"lateFling",until:this.host.now()+1e3}:null,this.host.onTailClosed()},150)};this._touch=i}}get touch(){return this._touch}}const Zd=e=>{const{clientWidth:t,clientHeight:r}=e;return{width:t,height:r}},cg=e=>{const t=new Set;return{schedule:r=>{const n=e.requestAnimationFrame(()=>{t.delete(n),r()});t.add(n)},cancel:()=>{t.forEach(r=>e.cancelAnimationFrame(r)),t.clear()}}},Ew=e=>e,ou=e=>{const t=e.overscan*Math.max(e.lanes??1,1),r=Math.max(e.startIndex-t,0),o=Math.min(e.endIndex+t,e.count-1)-r+1,i=new Array(o);for(let a=0;a<o;a++)i[a]=r+a;return i},ug=(e,t)=>{const r=e.scrollElement;if(!r)return;const n=e.targetWindow;if(!n)return;const o=s=>{const{width:l,height:c}=s;t({width:Math.round(l),height:Math.round(c)})};if(o(Zd(r)),!n.ResizeObserver)return()=>{};const i=cg(n),a=new n.ResizeObserver(()=>{const s=()=>{o(Zd(r))};e.options.useAnimationFrameWithResizeObserver?i.schedule(s):s()});return a.observe(r,{box:"content-box"}),()=>{a.unobserve(r),i.cancel()}},za={passive:!0},Cw=(e,t)=>{const r=e.scrollElement;if(!r)return;const n=()=>{t({width:r.innerWidth,height:r.innerHeight})};return n(),r.addEventListener("resize",n,za),()=>{r.removeEventListener("resize",n)}},jw=typeof window>"u"?!0:"onscrollend"in window,dg=(e,t,r)=>{const n=e.scrollElement;if(!n)return;const o=e.targetWindow;if(!o)return;const i=e.options.useScrollendEvent&&jw;let a=0;const s=i?null:mw(o,()=>t(r(n),!1),e.options.isScrollingResetDelay),l=p=>()=>{a=r(n),s==null||s(),t(a,p)},c=l(!0),d=l(!1);return n.addEventListener("scroll",c,za),i&&n.addEventListener("scrollend",d,za),()=>{n.removeEventListener("scroll",c),i&&n.removeEventListener("scrollend",d),s==null||s.cancel()}},pg=(e,t)=>dg(e,t,r=>{const{horizontal:n,isRtl:o}=e.options;return n?r.scrollLeft*(o&&-1||1):r.scrollTop}),Aw=(e,t)=>dg(e,t,r=>e.options.horizontal?r.scrollX:r.scrollY),Pw=(e,t,r)=>{if(r.options.useCachedMeasurements){const n=r.indexFromElement(e),o=r.options.getItemKey(n);return r.itemSizeCache.get(o)??r.options.estimateSize(n)}if(t!=null&&t.borderBoxSize){const n=t.borderBoxSize[0];if(n)return Math.round(n[r.options.horizontal?"inlineSize":"blockSize"])}if(!t){const n=r.indexFromElement(e),o=r.options.getItemKey(n),i=r.itemSizeCache.get(o);if(i!==void 0)return i}return e[r.options.horizontal?"offsetWidth":"offsetHeight"]},fg=(e,{adjustments:t=0,behavior:r},n)=>{var o;const{scrollElement:i,options:a}=n,s=e+t,l=a.horizontal&&a.isRtl&&i!==null&&"ownerDocument"in i;(o=i==null?void 0:i.scrollTo)==null||o.call(i,{[a.horizontal?"left":"top"]:l?-s:s,behavior:r})},Mw=fg,hg=fg,Ud=(e,t)=>e==="smooth"?t?"smoothLanded":"smooth":"instant",mo=e=>(e==null?void 0:e.phase)==="smooth"||(e==null?void 0:e.phase)==="smoothLanded";function Dw(e,t,r,n){if(t===0)return!1;const o=n(0),i=new Set;let a=0;for(;a<e;){const l=r(a);if(l===o)break;i.add(l),a++}const s=e-a;if(s===0||s>=t)return!1;for(let l=0;l<s;l++)if(n(l)!==r(a+l))return!1;for(let l=s;l<t;l++)if(i.has(n(l)))return!1;return!0}class Tw{constructor(t){this.unsubs=[],this.scrollElement=null,this.targetWindow=null,this.isScrolling=!1,this.scrollState=null,this.measurementsCache=[],this._singleLaneMeasurements=null,this.itemSizeCache=new Map,this.itemSizeCacheVersion=0,this.builtMeasurementOptions=null,this.builtItemSizeCacheVersion=-1,this.pendingResizes=[],this.laneAssignments=new Map,this.pendingMin=null,this.prevLanes=void 0,this.lanesChangedFlag=!1,this.lanesSettling=!1,this.initialMeasurementsCacheApplied=!1,this.pendingScrollAnchor=null,this.scrollRect=null,this.scrollOffset=null,this.scrollDirection=null,this._holdOffset=0,this._wheelTimer=null,this._edgeFlushFrame=null,this._reportedOverscroll=!1,this._trailing=0,this._drawnListEnd=1/0,this._iosGesture=new zw({getWindow:()=>this.targetWindow,now:()=>this.now(),tailStillMoving:()=>{const r=this.scrollState;if((r==null?void 0:r.phase)!=="queued"||this.pendingWrite!==null)return!1;const n=this._readElementOffset();return n===null||this._lastElementOffset===null||Math.abs(n-this._lastElementOffset)<1?!1:(this._lastElementOffset=n,r.samples=[...r.samples??[],{t:this.now(),offset:n}],!0)},onTailClosed:()=>{const r=this.scrollState;(r==null?void 0:r.phase)==="queued"&&kw(r.samples??[])&&(this.scrollState=null),this._flushHoldIfReady(!0),this._writeAwaitingCommand(),this._retryClampedAdjustment()}}),this._lastElementOffset=null,this.pendingWrite=null,this._ownWriteAt=null,this._clampedAdjustment=null,this.elementsCache=new Map,this._resizeBatch=null,this._dropQueued=!1,this.now=()=>{var r,n,o;return((o=(n=(r=this.targetWindow)==null?void 0:r.performance)==null?void 0:n.now)==null?void 0:o.call(n))??Date.now()},this.observer=(()=>{let r=null,n=null,o=!1,i=!1;const a=new Set,s=()=>{if(r)return r;const c=this.targetWindow;if(!c||!c.ResizeObserver)return null;const d=n=cg(c);return r=new c.ResizeObserver(p=>{const f=()=>{const g={sync:!1};this._resizeBatch=g;try{p.forEach(l)}finally{this._resizeBatch=null,g.notify&&(this.notify(g.sync),this._noteClampMax(),this._flushHoldIfReady(!0),this._retryClampedAdjustment(),this.measureElement(null))}};if(this.options.useAnimationFrameWithResizeObserver)d.schedule(f);else{o=!0;try{f()}finally{o=!1}}})},l=c=>{const d=c.target,p=this.indexFromElement(d);if(!d.isConnected){this.observer.unobserve(d);for(const[f,g]of this.elementsCache)if(g===d){this.elementsCache.delete(f);break}return}this.isIndexInRange(p)&&this.shouldMeasureDuringScroll(p)&&this.resizeItem(p,this.options.measureElement(d,c,this))};return{disconnect:()=>{var c;(c=s())==null||c.disconnect(),n==null||n.cancel(),a.clear(),i=!1,r=null,n=null},observe:c=>{const d=s();if(d){if(!o){d.observe(c,{box:"border-box"});return}a.add(c),i||(i=!0,n==null||n.schedule(()=>{i=!1,a.forEach(p=>{p.isConnected&&(r==null||r.observe(p,{box:"border-box"}))}),a.clear()}))}},unobserve:c=>{var d;a.delete(c),(d=s())==null||d.unobserve(c)}}})(),this.range=null,this.setOptions=r=>{var n;const o={debug:!1,initialOffset:0,overscan:1,paddingStart:0,paddingEnd:0,scrollPaddingStart:0,scrollPaddingEnd:0,horizontal:!1,getItemKey:Ew,rangeExtractor:ou,onChange:()=>{},measureElement:Pw,initialRect:{width:0,height:0},scrollMargin:0,gap:0,indexAttribute:"data-index",initialMeasurementsCache:[],lanes:1,anchorTo:"start",followOnAppend:!1,scrollEndThreshold:1,isScrollingResetDelay:150,enabled:!0,isRtl:!1,useScrollendEvent:!1,useAnimationFrameWithResizeObserver:!1,laneAssignmentMode:"estimate",useCachedMeasurements:!1};for(const d in r){const p=r[d];p!==void 0&&(o[d]=p)}const i=this.options;let a=null,s=null,l=!1;if(i!==void 0&&i.enabled&&o.enabled&&o.anchorTo==="end"&&this.scrollElement!==null){const d=i.count,p=o.count,f=this.getMeasurements(),g=((n=this._singleLaneMeasurements)==null?void 0:n.items)??f,h=m=>vw(g[m]),_=d>0?h(0):null,y=d>0?h(d-1):null;if(p!==d||d>0&&p>0&&(o.getItemKey(0)!==_||o.getItemKey(p-1)!==y)){l=!0;const m=d>0?this.getVirtualItemForOffset(this.getScrollOffset())??f[0]:null;m&&(a=[m.key,this.getScrollOffset()-m.start]);const b=o.followOnAppend===!0?"auto":o.followOnAppend||null;b&&p>0&&this.isAtEnd(i.scrollEndThreshold)&&(d===0||o.getItemKey(p-1)!==y)&&(p>d||Dw(d,p,h,o.getItemKey))&&(s=b)}}this.options=o,l&&(this.pendingMin=0,this.itemSizeCacheVersion++);let c=null;if(a&&this.scrollOffset!==null&&!this._awaitingCommandReadBack()){const[d,p]=a,f=this.getMeasurements(),{count:g,getItemKey:h}=this.options;let _=0;for(;_<g&&h(_)!==d;)_++;if(_<g){const y=f[_];if(y){const S=Math.max(0,y.start+p);!s&&S!==this.scrollOffset&&(c=S-this.scrollOffset,this.scrollOffset=S)}}}s?this.pendingScrollAnchor={kind:"follow",behavior:s}:c!==null&&(this._canWriteScroll()?this.pendingScrollAnchor={kind:"anchor",delta:c}:(this._holdOffset+=c,this._followAnchor(c)))},this.notify=r=>{var n,o;(o=(n=this.options).onChange)==null||o.call(n,this,r)},this.maybeNotify=xn(()=>(this.calculateRange(),[this.isScrolling,this.range?this.range.startIndex:null,this.range?this.range.endIndex:null]),r=>{this.notify(r)},{key:!1,debug:()=>this.options.debug,initialDeps:[this.isScrolling,this.range?this.range.startIndex:null,this.range?this.range.endIndex:null]}),this.cleanup=()=>{var r;this.unsubs.filter(Boolean).forEach(n=>n()),this.unsubs=[],this.observer.disconnect(),this.rafId!=null&&this.targetWindow&&(this.targetWindow.cancelAnimationFrame(this.rafId),this.rafId=null),this.scrollState=null,(r=this._momentumStop)==null||r.restore(),this._momentumStop=null,this.isScrolling=!1,this.scrollDirection=null,this._holdOffset=0,this.targetWindow&&(this._wheelTimer!==null&&this.targetWindow.clearTimeout(this._wheelTimer),this._edgeFlushFrame!==null&&this.targetWindow.cancelAnimationFrame(this._edgeFlushFrame)),this._wheelTimer=null,this._edgeFlushFrame=null,this._reportedOverscroll=!1,this._trailing=0,this._clampedAdjustment=null,this.pendingWrite=null,this._ownWriteAt=null,this.scrollElement=null,this.targetWindow=null},this._didMount=()=>()=>{this.cleanup()},this._willUpdate=()=>{var r;const n=this.options.enabled?this.options.getScrollElement():null;if(this.scrollElement!==n){if(this.cleanup(),!n){this.maybeNotify();return}this.scrollElement=n,this.scrollElement&&"ownerDocument"in this.scrollElement?this.targetWindow=this.scrollElement.ownerDocument.defaultView:this.targetWindow=((r=this.scrollElement)==null?void 0:r.window)??null,this.elementsCache.forEach(a=>{this.observer.observe(a)});let i=!1;if(this.unsubs.push(this.options.observeElementRect(this,a=>{this.scrollRect=a,this.maybeNotify(),i&&this.measureElement(null)})),i=!0,this.unsubs.push(this.options.observeElementOffset(this,(a,s)=>{var l,c,d,p;const f=s?this._elementMaxScrollOffset():null;this._readTrailing(f);const g=this._reportedOverscroll;this._reportedOverscroll=a<0||f!==null&&a>f+1;const h=a;this._lastElementOffset=h,a=this._toLayoutOffset(a);const _=this._classifyScrollEvent(a,s,f);if(_==="spurious")return;_==="readBack"?a=this.pendingWrite.target:_==="clampedReadBack"&&((l=this.scrollState)==null?void 0:l.index)!=null&&a<this.getMaxScrollOffset()-1.5?this.scrollState.lastTargetOffset=a:yw({kind:_,offset:a,command:this.scrollState,target:()=>this.getScrollStateTarget(this.scrollState)})&&(this.scrollState=null),this.pendingWrite=null,_==="readBack"||_==="clampedReadBack"||_==="clampedEcho"?this._ownWriteAt=a:_!=="restEcho"&&(this._ownWriteAt=null),this._clampedAdjustment!==null&&Math.abs(a-this._clampedAdjustment.maxAtWrite)>=1.5&&(this._clampedAdjustment=null);const y=this.getScrollOffset(),S=this.scrollDirection;this.scrollDirection=s?y===a?this.scrollDirection:y<a?"forward":"backward":null,this.scrollOffset=a,this.isScrolling=s;const I=this.scrollState;if((I==null?void 0:I.phase)==="queued"&&_==="external"&&s)if(g||this._reportedOverscroll)I.samples=[];else{const m=this.now();I.samples=[...(I.samples??[]).filter(b=>m-b.t<=200),{t:m,offset:h}],(S!==null&&this.scrollDirection!==S||xw(I.samples))&&(this.scrollState=null)}this._iosGesture.onScroll({isScrolling:s,ownReadBack:_==="readBack",moved:a!==y,external:_==="external"&&((c=this.scrollState)==null?void 0:c.phase)!=="smooth"&&((d=this.scrollState)==null?void 0:d.phase)!=="smoothFinishing"})&&((p=this.scrollState)==null?void 0:p.phase)==="queued"&&(this.scrollState=null),this._flushHoldIfReady(!0),this._flushHoldAtTop(),this.scrollState&&this.scheduleScrollReconcile(),this.maybeNotify()})),"addEventListener"in this.scrollElement){const a=this.scrollElement;if(this.unsubs.push(this._iosGesture.listen(a)),Iw()){const s=()=>{const l=this.targetWindow;l!==null&&(this._wheelTimer!==null&&l.clearTimeout(this._wheelTimer),this._wheelTimer=l.setTimeout(()=>{this._wheelTimer=null,this._flushHoldIfReady(!0),this._retryClampedAdjustment()},150),this._flushHoldAtTop())};a.addEventListener("wheel",s,za),this.unsubs.push(()=>a.removeEventListener("wheel",s))}}this._scrollToOffset(this.getScrollOffset()),this._readTrailing(this._elementMaxScrollOffset()),this.maybeNotify()}this._noteClampMax();const o=this.pendingScrollAnchor;this.pendingScrollAnchor=null,o&&this.scrollElement&&this.options.enabled&&(o.kind==="anchor"?this._canWriteScroll()?mo(this.scrollState)&&!this._landedBeforeAnchor(this.scrollState,o.delta)||(this._followAnchor(o.delta),this._scrollToOffset(this.getScrollOffset())):(this._holdOffset+=o.delta,this._followAnchor(o.delta),this.notify(!1)):this.scrollToEnd({behavior:o.behavior})),this._flushHoldIfReady(!1),this._retryClampedAdjustment()},this._classifyScrollEvent=(r,n,o)=>{var i;return _w({offset:r,isScrolling:n,elementMax:o,holdOffset:this._holdOffset,scrollOffset:this.scrollOffset,pendingWrite:this.pendingWrite,clampedMaxAtWrite:((i=this._clampedAdjustment)==null?void 0:i.maxAtWrite)??null,ownWriteAt:this._ownWriteAt})},this._retryClampedAdjustment=()=>{if(this._clampedAdjustment===null||!this.scrollElement||!this.options.enabled||!this._canWriteScroll())return;const{target:r,maxAtWrite:n}=this._clampedAdjustment,o=this.getMaxScrollOffset();o>n+.5&&(this._clampedAdjustment=r>o+.5?{target:r,maxAtWrite:o}:null,this._scrollToOffset(r))},this._writeAwaitingCommand=()=>{const r=this.scrollState;if(r===null||r.phase!=="queued")return;const{behavior:n}=r;this.getMeasurements();const o=this.getScrollStateTarget(r);r.lastTargetOffset=o,this._clampedAdjustment=null,r.phase=Ud(n,r.index!=null&&Qr(o,this.getScrollOffset())),this._scrollToOffset(o,{behavior:n}),this.scheduleScrollReconcile()},this._readElementOffset=()=>{const r=this.scrollElement;if(r==null)return null;const{horizontal:n,isRtl:o}=this.options;return typeof r.scrollTop=="number"?n?r.scrollLeft*(o&&-1||1):r.scrollTop:typeof r.scrollY=="number"?n?r.scrollX:r.scrollY:null},this._canWriteScroll=()=>!(Ia()&&this._iosGesture.inMotion())&&!this._reportedOverscroll&&this._wheelTimer===null,this._holdAtTop=()=>{if(this._holdOffset===0)return!1;const r=this._readElementOffset();return r!==null&&Math.min(r,r+this._holdOffset)<this.options.scrollMargin+1},this._flushHoldAtTop=()=>{const r=this.targetWindow;r===null||this._wheelTimer===null||this._edgeFlushFrame!==null||!this._holdAtTop()||(this._edgeFlushFrame=r.requestAnimationFrame(()=>{this._edgeFlushFrame=r.requestAnimationFrame(()=>{this._edgeFlushFrame=null,!(this._wheelTimer===null||!this._holdAtTop())&&(r.clearTimeout(this._wheelTimer),this._wheelTimer=null,this._flushHoldIfReady(!0),this._retryClampedAdjustment())})}))},this._flushHoldIfReady=r=>{var n;if(this._holdOffset===0||!this.scrollElement||!this.options.enabled||!this._canWriteScroll()||((n=this.scrollState)==null?void 0:n.phase)==="smooth")return;this._holdOffset=0,this.scrollOffset!==null&&this.scrollOffset<0&&(this.scrollOffset=0),this.notify(r);const o=this.getCommandWrittenOffset()??this.getScrollOffset();this._clampedAdjustment=this._clampedBy(o),this._scrollToOffset(o)},this.rafId=null,this.getSize=()=>this.options.enabled?(this.scrollRect=this.scrollRect??this.options.initialRect,this.scrollRect[this.options.horizontal?"width":"height"]):(this.scrollRect=null,0),this.getScrollOffset=()=>this.options.enabled?(this.scrollOffset=this.scrollOffset??(typeof this.options.initialOffset=="function"?this.options.initialOffset(this):this.options.initialOffset),this.scrollOffset):(this.scrollOffset=null,0),this.getMeasurementOptions=xn(()=>[this.options.count,this.options.paddingStart,this.options.scrollMargin,this.options.getItemKey,this.options.enabled,this.options.lanes,this.options.laneAssignmentMode,this.options.gap],(r,n,o,i,a,s,l,c)=>(this.prevLanes!==void 0&&this.prevLanes!==s&&(this.lanesChangedFlag=!0),this.prevLanes=s,this.pendingMin=null,{count:r,paddingStart:n,scrollMargin:o,getItemKey:i,enabled:a,lanes:s,laneAssignmentMode:l,gap:c}),{key:!1}),this.isIndexInRange=r=>r>=0&&r<this.options.count,this.getMeasurements=xn(()=>[this.getMeasurementOptions(),this.itemSizeCacheVersion],(r,n)=>{var o;const{count:i,paddingStart:a,scrollMargin:s,getItemKey:l,enabled:c,lanes:d,laneAssignmentMode:p,gap:f}=r;this.builtMeasurementOptions=r,this.builtItemSizeCacheVersion=n,this.pendingResizes=[];const g=this.itemSizeCache;if(!c)return this.measurementsCache=[],this._singleLaneMeasurements=null,this.itemSizeCache.clear(),this.laneAssignments.clear(),this.initialMeasurementsCacheApplied=!1,[];if(this.laneAssignments.size>i)for(const m of this.laneAssignments.keys())m>=i&&this.laneAssignments.delete(m);this.lanesChangedFlag&&(this.lanesChangedFlag=!1,this.lanesSettling=!0,this.measurementsCache=[],this._singleLaneMeasurements=null,this.itemSizeCache.clear(),this.laneAssignments.clear(),this.pendingMin=null),!this.initialMeasurementsCacheApplied&&this.measurementsCache.length===0&&!this.lanesSettling&&(this.initialMeasurementsCacheApplied=!0,this.measurementsCache=this.options.initialMeasurementsCache,this.measurementsCache.forEach(m=>{this.itemSizeCache.set(m.key,m.size)}));const h=this.lanesSettling?0:this.pendingMin??0;if(this.pendingMin=null,this.lanesSettling&&this.measurementsCache.length===i&&(this.lanesSettling=!1),d===1){const m=i*2;let b=(o=this._singleLaneMeasurements)==null?void 0:o.flat;if(!b||b.length<m){const w=new Float64Array(m);b&&h>0&&w.set(b.subarray(0,h*2)),b=w}const E=h===0?new Array(i):this._singleLaneMeasurements.items.slice();let x;if(h===0)x=a+s;else{const w=h-1;x=b[w*2]+b[w*2+1]+f}for(let w=h;w<i;w++){const j=l(w);E[w]=j;const k=g.get(j),P=typeof k=="number"?k:this.options.estimateSize(w);b[w*2]=x,b[w*2+1]=P,x+=P+f}this._singleLaneMeasurements={flat:b,items:E};const A=gw(E,b);return this.measurementsCache=A,A}const _=this.measurementsCache.slice(0,h),y=new Array(d).fill(void 0),S=new Float64Array(d);let I=0;for(let m=0;m<h;m++){const b=_[m];b&&(y[b.lane]===void 0&&I++,y[b.lane]=m,S[b.lane]=b.end)}for(let m=h;m<i;m++){const b=l(m),E=this.laneAssignments.get(m);let x,A;const w=p==="estimate"||g.has(b);if(E!==void 0&&this.options.lanes>1){x=E;const M=y[x],R=M!==void 0?_[M]:void 0;A=R?R.end+f:a+s}else if(I===d){let M=0,R=S[0],$=y[0];for(let N=1;N<d;N++){const F=S[N];(F<R||F===R&&y[N]<$)&&(M=N,R=F,$=y[N])}x=M,A=R+f,w&&this.laneAssignments.set(m,x)}else x=m%this.options.lanes,A=a+s,w&&this.laneAssignments.set(m,x);const j=g.get(b),k=typeof j=="number"?j:this.options.estimateSize(m),P=A+k;_[m]={index:m,start:A,size:k,end:P,key:b,lane:x},y[x]===void 0&&I++,y[x]=m,S[x]=P}return this.measurementsCache=_,_},{key:!1,debug:()=>this.options.debug}),this.calculateRange=xn(()=>[this.getMeasurements(),this.getSize(),this.getScrollOffset(),this.options.lanes,this._getLayoutTotalSize()+this.options.scrollMargin,this._trailing],(r,n,o,i,a,s)=>{if(r.length===0||n===0)return this.range=null,null;const l=Math.max(a+s-n,0);return this.range=Lw(r,n,Math.min(o,l),i,i===1&&this._singleLaneMeasurements!==null?this._singleLaneMeasurements.flat:null),this.range},{key:!1,debug:()=>this.options.debug}),this.getVirtualIndexes=xn(()=>{let r=null,n=null;const o=this.calculateRange();return o&&(r=o.startIndex,n=o.endIndex),this.maybeNotify.updateDeps([this.isScrolling,r,n]),[this.options.rangeExtractor,this.options.overscan,this.options.count,r,n,this.options.lanes]},(r,n,o,i,a,s)=>i===null||a===null?[]:r({startIndex:i,endIndex:a,overscan:n,count:o,lanes:s}),{key:!1,debug:()=>this.options.debug}),this.indexFromElement=r=>{const n=this.options.indexAttribute,o=r.getAttribute(n);return o?parseInt(o,10):(console.warn(`Missing attribute name '${n}={index}' on measured element.`),-1)},this.shouldMeasureDuringScroll=r=>{var n;if(!mo(this.scrollState))return!0;const o=this.scrollState.index??((n=this.getVirtualItemForOffset(this.scrollState.lastTargetOffset))==null?void 0:n.index);if(o!==void 0&&this.range){const i=Math.max(this.options.overscan,Math.ceil((this.range.endIndex-this.range.startIndex)/2)),a=Math.max(0,o-i),s=Math.min(this.options.count-1,o+i);return r>=a&&r<=s}return!0},this.dropDisconnected=()=>{this.elementsCache.forEach((r,n)=>{r.isConnected||(this.observer.unobserve(r),this.elementsCache.delete(n))})},this.measureElement=r=>{if(!r){this.dropDisconnected(),this._dropQueued||(this._dropQueued=!0,queueMicrotask(()=>{this._dropQueued=!1,this.dropDisconnected()}));return}const n=this.indexFromElement(r);if(!this.isIndexInRange(n))return;const o=this.options.getItemKey(n),i=this.elementsCache.get(o);i!==r&&(i&&this.observer.unobserve(i),this.observer.observe(r),this.elementsCache.set(o,r)),r.isConnected&&(!this.isScrolling||this.scrollState)&&this.shouldMeasureDuringScroll(n)&&this.resizeItem(n,this.options.measureElement(r,void 0,this))},this.canShiftFromPendingResizes=()=>this.options.lanes===1&&this._singleLaneMeasurements!==null&&this.shouldAdjustScrollPositionOnItemSizeChange===void 0&&!this.lanesChangedFlag&&!this.lanesSettling&&this.getMeasurementOptions()===this.builtMeasurementOptions&&this.itemSizeCacheVersion===this.builtItemSizeCacheVersion+this.pendingResizes.length,this.resizeItem=(r,n)=>{var o,i,a;if(!this.isIndexInRange(r))return;this.getMeasurementOptions()!==this.builtMeasurementOptions&&this.getMeasurements();let s=0;if((o=this._resizeBatch)!=null&&o.sync)if(this.canShiftFromPendingResizes())for(const h of this.pendingResizes)h.index<r&&(s+=h.delta);else this.getMeasurements();let l,c,d;const p=(i=this._singleLaneMeasurements)==null?void 0:i.flat;if(this.options.lanes===1&&p!=null)d=this.options.getItemKey(r),c=p[r*2]+s,l=p[r*2+1];else{const h=this.measurementsCache[r];if(!h)return;d=h.key,c=h.start,l=h.size}const f=this.itemSizeCache.get(d)??l,g=n-f;if(g!==0){const h=this.options.anchorTo==="end"&&!mo(this.scrollState)&&this.getVirtualDistanceFromEnd()<=this.options.scrollEndThreshold,_=h?this._getLayoutTotalSize():0,y=this.getScrollOffset(),I=!this.itemSizeCache.has(d)?c<y:c+f<=y&&this.scrollDirection!=="backward",m=!mo(this.scrollState)&&(this.shouldAdjustScrollPositionOnItemSizeChange!==void 0?this.shouldAdjustScrollPositionOnItemSizeChange(this.measurementsCache[r]??{index:r,key:d,start:c,size:l,end:c+l,lane:0},g,this):I);(this.pendingMin===null||r<this.pendingMin)&&(this.pendingMin=r),this.itemSizeCache.set(d,n),this.itemSizeCacheVersion++,this.pendingResizes.push({index:r,delta:g});let b=!1;if(this._awaitingCommandReadBack()||(h?b=this.applyScrollAdjustment(this._getLayoutTotalSize()-_):m&&(b=this.applyScrollAdjustment(g))),this._resizeBatch){this._resizeBatch.notify=!0,(a=this._resizeBatch).sync||(a.sync=b);return}this.notify(b),this._noteClampMax(),this._flushHoldIfReady(!0),this._retryClampedAdjustment()}else if(this.options.lanes>1&&!this.options.useCachedMeasurements&&!this.laneAssignments.has(r)){const h=this.getMeasurements()[r];h&&this.laneAssignments.set(r,h.lane)}},this.getVirtualItems=xn(()=>[this.getVirtualIndexes(),this.getMeasurements(),this._holdOffset],(r,n,o)=>{const i=[];for(let a=0,s=r.length;a<s;a++){const l=r[a],c=n[l];i.push(o===0?c:{...c,start:c.start-o,end:c.end-o})}return i},{key:!1,debug:()=>this.options.debug}),this.getVirtualItemForOffset=r=>{var n;const o=this.getMeasurements();if(o.length===0)return;const i=(n=this._singleLaneMeasurements)==null?void 0:n.flat,a=this.options.lanes===1&&i!=null,s=vg(0,o.length-1,a?l=>i[l*2]:l=>Vd(o[l]).start,r);return Vd(o[s])},this._noteClampMax=()=>{if(!this._awaitingCommandReadBack())return;const r=this._elementMaxScrollOffset();if(r===null)return;const n=this.pendingWrite,o=Math.max(r,0)+this._holdOffset;if(o>=n.target)return;const i=n.lowMaxes??(n.lowMaxes=[]);i[i.length-1]!==o&&i.push(o)},this.getMaxScrollOffset=()=>(this._elementMaxScrollOffset()??0)+this._holdOffset,this._toLayoutOffset=r=>{var n;let o=r+this._holdOffset;return((n=this.pendingScrollAnchor)==null?void 0:n.kind)==="anchor"&&(o+=this.pendingScrollAnchor.delta),o},this._readTrailing=r=>{if(r===null)return;const n=r+this.getSize()-this._drawnListEnd;this._trailing=n>0?n:0},this._elementMaxScrollOffset=()=>{const r=this.scrollElement;if(r===null)return null;if("scrollHeight"in r)return this.options.horizontal?r.scrollWidth-r.clientWidth:r.scrollHeight-r.clientHeight;if("document"in r){const n=r.document.documentElement;return this.options.horizontal?n.scrollWidth-r.innerWidth:n.scrollHeight-r.innerHeight}return null},this._momentumStop=null,this._stopMomentum=r=>{const n=this.scrollElement,o=this.targetWindow;if(n===null||o===null)return;const i="document"in n?n.document.scrollingElement:n;if(!(i!=null&&i.style))return;if(this._momentumStop){this._momentumStop.done=r;return}const{style:a}=i,s=this.options.horizontal?"overflow-x":"overflow-y",l=a.getPropertyValue(s),c=a.getPropertyPriority(s),d=()=>this.options.horizontal?i.clientHeight:i.clientWidth,p=d();if(a.setProperty(s,"hidden","important"),d()!==p){a.setProperty(s,l,c);return}const f={restore:()=>a.getPropertyValue(s)!=="hidden"||a.getPropertyPriority(s)!=="important"?!1:(a.setProperty(s,l,c),!0),done:r};this._momentumStop=f,o.requestAnimationFrame(()=>o.requestAnimationFrame(()=>{this._momentumStop===f&&(this._momentumStop=null,f.restore()&&f.done())}))},this._clampedBy=r=>{const n=this._elementMaxScrollOffset();if(n===null)return null;const o=n+this._holdOffset;return r>o+.5?{target:r,maxAtWrite:o}:null},this.getVirtualDistanceFromEnd=()=>Math.max(this._getLayoutTotalSize()+this.options.scrollMargin-this.getSize()-this.getScrollOffset(),0),this.getDistanceFromEnd=()=>Math.max(this.getMaxScrollOffset()-this.getScrollOffset(),0),this.isAtEnd=(r=this.options.scrollEndThreshold)=>this.getDistanceFromEnd()<=r,this.getOffsetForAlignment=(r,n,o=0)=>{if(!this.scrollElement)return 0;const i=this.getSize(),a=this.getScrollOffset();n==="auto"&&(n=r>=a+i?"end":"start"),n==="center"?r+=(o-i)/2:n==="end"&&(r-=i);const s=this.getMaxScrollOffset();return Math.max(Math.min(s,r),0)},this.getOffsetForIndex=(r,n="auto")=>{r=Math.max(0,Math.min(r,this.options.count-1));const o=this.getSize(),i=this.getScrollOffset(),a=this.getMeasurements()[r];if(!a)return;if(n==="auto")if(a.end>=i+o-this.options.scrollPaddingEnd)n="end";else if(a.start<=i+this.options.scrollPaddingStart)n="start";else return[i,n];if(n==="end"&&r===this.options.count-1){const l=this.getMaxScrollOffset(),c=l-this.options.paddingEnd+this.options.scrollPaddingEnd;return[Math.max(Math.min(c,l),0),n]}const s=n==="end"?a.end+this.options.scrollPaddingEnd:a.start-this.options.scrollPaddingStart;return[this.getOffsetForAlignment(s,n,a.size),n]},this.scrollToOffset=(r,{align:n="start",behavior:o="auto"}={})=>{this._startScroll({index:null,align:n},this.getOffsetForAlignment(r,n),o,"absolute")},this.scrollToIndex=(r,{align:n="auto",behavior:o="auto"}={})=>{r=Math.max(0,Math.min(r,this.options.count-1));const i=this.getOffsetForIndex(r,n);if(!i)return;const[a,s]=i;this._startScroll({index:r,align:s},a,o,"absolute")},this.scrollBy=(r,{behavior:n="auto"}={})=>{const o=this.getOffsetForAlignment((this.getCommandWrittenOffset()??this.getScrollOffset())+r,"start");this._startScroll({index:null,align:"start"},o,n,"relative")},this.scrollToEnd=({behavior:r="auto"}={})=>{if(this.options.count>0){this._startScroll({index:this.options.count-1,align:"end",toEnd:!0},Math.max(this.getMaxScrollOffset(),0),r,"absolute");return}this.scrollToOffset(Math.max(this.getTotalSize()-this.getSize(),0),{behavior:r})},this.cancelScroll=()=>{this.rafId!=null&&this.targetWindow&&(this.targetWindow.cancelAnimationFrame(this.rafId),this.rafId=null),this.scrollState=null},this.getTotalSize=()=>{const r=Math.max(this._getLayoutTotalSize()-this._holdOffset,0);return this._drawnListEnd=r+this.options.scrollMargin,r},this._getLayoutTotalSize=()=>{var r,n;const o=this.getMeasurements();let i;if(o.length===0)i=this.options.scrollMargin+this.options.paddingStart;else if(this.options.lanes===1){const a=o.length-1,s=(r=this._singleLaneMeasurements)==null?void 0:r.flat;s!=null?i=s[a*2]+s[a*2+1]:i=((n=o[a])==null?void 0:n.end)??0}else{const a=Array(this.options.lanes).fill(null);let s=o.length-1;for(;s>=0&&a.some(l=>l===null);){const l=o[s];a[l.lane]===null&&(a[l.lane]=l.end),s--}i=Math.max(...a.filter(l=>l!==null))}return Math.max(i-this.options.scrollMargin+this.options.paddingEnd,0)},this.takeSnapshot=()=>{const r=[];if(this.itemSizeCache.size===0)return r;const n=this.getMeasurements();for(const o of n)o&&this.itemSizeCache.has(o.key)&&r.push({index:o.index,key:o.key,start:o.start,size:o.size,end:o.end,lane:o.lane});return r},this._scrollToOffset=(r,{adjustments:n,behavior:o}={})=>{const i={target:r+(n??0),smooth:o==="smooth"};return this.pendingWrite=i,this.options.scrollToFn(r-this._holdOffset,{behavior:o,adjustments:n},this),i},this.getCommandWrittenOffset=()=>this.scrollState!==null&&this.pendingWrite!==null&&!this.pendingWrite.smooth?this.pendingWrite.target:null,this._awaitingCommandReadBack=()=>{const r=this.getCommandWrittenOffset();return!(Ia()&&this._iosGesture.dragging())&&r!==null&&!Qr(r,this.getScrollOffset())},this._followOffsetTarget=r=>{this.scrollState!==null&&this.scrollState.index==null&&(this.scrollState.lastTargetOffset+=r)},this._landedBeforeAnchor=(r,n)=>r.phase!=="queued"&&(r.stableFrames>0||Qr(this.getScrollOffset()-n,r.lastTargetOffset)),this._followAnchor=r=>{this._followOffsetTarget(r);const n=this.scrollState;(n==null?void 0:n.index)!=null&&!n.toEnd&&this._landedBeforeAnchor(n,r)&&(this.scrollState=null)},this.measure=()=>{this.pendingMin=null,this.itemSizeCache.clear(),this.laneAssignments.clear(),this.itemSizeCacheVersion++,this.notify(!1)},this.setOptions(t)}get scrollAdjustments(){return 0}applyScrollAdjustment(t,r){if(t===0)return!1;if(this._followOffsetTarget(t),this._canWriteScroll()){const n=this.getScrollOffset();this._clampedAdjustment=this._clampedBy(n+t);const o=this._scrollToOffset(n,{adjustments:t,behavior:r});return this.scrollOffset!==null&&(this.pendingWrite===o&&(this.scrollOffset+=t),this.scrollOffset<0&&(this.scrollOffset=0)),!0}else return this._holdOffset+=t,this.scrollOffset!==null&&(this.scrollOffset+=t),!0}scheduleScrollReconcile(){if(!this.targetWindow){this.scrollState=null;return}this.rafId==null&&(this.rafId=this.targetWindow.requestAnimationFrame(()=>{this.rafId=null,this.reconcileScroll()}))}getScrollStateTarget(t){const r=t.toEnd?[Math.max(this.getMaxScrollOffset(),0)]:t.index!=null?this.getOffsetForIndex(t.index,t.align):void 0;return r?r[0]:t.lastTargetOffset}reconcileScroll(){if(!this.scrollState||!this.scrollElement)return;if(this.now()-this.scrollState.startedAt>5e3){this.scrollState=null;return}if(this.scrollState.phase==="queued"){this.scheduleScrollReconcile();return}this.getMeasurements();const n=this.getScrollStateTarget(this.scrollState),o=this.scrollState.index==null?1:this.options.useAnimationFrameWithResizeObserver?3:2,i=n!==this.scrollState.lastTargetOffset;if(!i&&Qr(n,this.getScrollOffset())){if(this.scrollState.phase==="smooth"?this.scrollState.phase="smoothLanded":this.scrollState.phase==="smoothFinishing"&&(this.scrollState.phase="instant"),this.scrollState.stableFrames++,this.scrollState.stableFrames>=o){this.getScrollOffset()!==n&&this._scrollToOffset(n,{behavior:"auto"}),this.scrollState=null;return}}else if(this.scrollState.stableFrames=0,i){const a=this.getSize()||600,s=Math.abs(n-this.getScrollOffset()),l=mo(this.scrollState)&&s>a;this.scrollState.lastTargetOffset=n,l?this.scrollState.phase="smooth":this.scrollState.phase==="smooth"?this.scrollState.phase="smoothFinishing":this.scrollState.phase==="smoothLanded"&&(this.scrollState.phase="instant"),this._scrollToOffset(n,{behavior:l?"smooth":"auto"})}this.scheduleScrollReconcile()}_startScroll(t,r,n,o){this._wheelTimer!==null&&this.targetWindow&&(this.targetWindow.clearTimeout(this._wheelTimer),this._wheelTimer=null,this.scrollState=null,this._flushHoldIfReady(!0)),this.pendingScrollAnchor=null,this._clampedAdjustment=null;const i=this._iosGesture.tail();if(o==="absolute"&&i!==null){if(i==="fling"&&Sw()){this._stopMomentum(()=>{const a=this.scrollState;(a==null?void 0:a.phase)!=="queued"||this._iosGesture.tail()!=="fling"||this._reportedOverscroll||(this._iosGesture.end(),this._flushHoldIfReady(!0),this._writeAwaitingCommand())}),this.scrollState={...t,startedAt:this.now(),lastTargetOffset:r,stableFrames:0,phase:"queued",behavior:n,samples:[]},this.scheduleScrollReconcile();return}this._iosGesture.end()}r<this._holdOffset&&this._canWriteScroll()&&(this.scrollState=null,this._flushHoldIfReady(!0),this._clampedAdjustment=null,r=Math.min(r,Math.max(this.getMaxScrollOffset(),0))),this.scrollState={...t,startedAt:this.now(),lastTargetOffset:r,stableFrames:0,behavior:n,phase:Ud(n,t.index!=null&&Qr(r,this.getScrollOffset()))},this._scrollToOffset(r,{behavior:n}),this.scheduleScrollReconcile()}}const vg=(e,t,r,n)=>{for(;e<=t;){const o=(e+t)/2|0,i=r(o);if(i<n)e=o+1;else if(i>n)t=o-1;else return o}return e>0?e-1:0};function Ow(e,t,r){let n=0;for(;n<=t;){const o=(n+t)/2|0,i=e[o*2];if(i<r)n=o+1;else if(i>r)t=o-1;else return o}return n>0?n-1:0}function Lw(e,t,r,n,o){const i=e.length-1;if(e.length<=n)return{startIndex:0,endIndex:i};if(n===1&&o!==null){const c=Ow(o,i,r);let d=c;const p=r+t;for(;d<i&&o[d*2]+o[d*2+1]<p;)d++;return{startIndex:c,endIndex:d}}let s=vg(0,i,c=>e[c].start,r),l=s;if(n===1)for(;l<i&&e[l].end<r+t;)l++;else if(n>1){const c=Array(n).fill(0);for(;l<i&&c.some(p=>p<r+t);){const p=e[l];c[p.lane]=p.end,l++}const d=Array(n).fill(r+t);for(;s>=0&&d.some(p=>p>=r);){const p=e[s];d[p.lane]=p.start,s--}s=Math.max(0,s-s%n),l=Math.min(i,l+(n-1-l%n))}return{startIndex:s,endIndex:l}}const gs=typeof document<"u"?v.useLayoutEffect:v.useEffect;function Rw({useFlushSync:e=!0,directDomUpdates:t=!1,directDomUpdatesMode:r="transform",...n}){const[,o]=v.useReducer(g=>g+1,0),i=v.useRef(o).current,a=v.useRef({enabled:t,mode:r,container:null,lastSize:null,lastPositions:new WeakMap,prevRange:null});a.current.enabled=t,a.current.mode=r;const s=v.useRef(!1),l=g=>{const h=a.current;if(!h.enabled||!h.container)return;const _=g.getTotalSize();if(_!==h.lastSize){h.lastSize=_;const y=g.options.horizontal?"width":"height";h.container.style[y]=`${_}px`}},c=(g,h,_)=>{const y=a.current,S=!!g.options.horizontal,I=h.start-g.options.scrollMargin;y.lastPositions.get(_)!==I&&(y.lastPositions.set(_,I),y.mode==="transform"?_.style.transform=S?`translate3d(${I}px, 0, 0)`:`translate3d(0, ${I}px, 0)`:_.style[S?"left":"top"]=`${I}px`)},d=g=>{const h=a.current;if(!(!h.enabled||!h.container)){l(g);for(const _ of g.getVirtualItems()){const y=g.elementsCache.get(_.key);y&&c(g,_,y)}}},p={...n,onChange:(g,h)=>{var _;const y=a.current;let S=!0;if(y.enabled){d(g);const I=g.range,m=y.prevRange;S=!m||m.isScrolling!==g.isScrolling||m.startIndex!==(I==null?void 0:I.startIndex)||m.endIndex!==(I==null?void 0:I.endIndex),S&&(y.prevRange=I?{startIndex:I.startIndex,endIndex:I.endIndex,isScrolling:g.isScrolling}:null)}S&&(e&&h&&!s.current?an.flushSync(i):i()),(_=n.onChange)==null||_.call(n,g,h)}},[f]=v.useState(()=>{const g=new Tw(p),h=g.measureElement;return g.measureElement=_=>{s.current=!0;try{h(_)}finally{s.current=!1}const y=a.current;if(_!==null&&y.enabled&&y.container){const S=g.measurementsCache[g.indexFromElement(_)];S&&c(g,S,_)}},Object.assign(g,{containerRef:_=>{const y=a.current;y.container=_,y.lastSize=null,_!==null&&d(g)}})});return f.setOptions(p),gs(()=>f._didMount(),[]),gs(()=>(l(f),f._willUpdate())),gs(()=>{d(f)}),f}function gg(e){return Rw({observeElementRect:ug,observeElementOffset:pg,scrollToFn:hg,...e})}function Fi(e){throw new Error('Could not dynamically require "'+e+'". Please configure the dynamicRequireTargets or/and ignoreDynamicRequires option of @rollup/plugin-commonjs appropriately for this require call to work.')}var ms={exports:{}},Gd;function Fw(){return Gd||(Gd=1,(function(e,t){(function(r){e.exports=r()})(function(){return(function r(n,o,i){function a(c,d){if(!o[c]){if(!n[c]){var p=typeof Fi=="function"&&Fi;if(!d&&p)return p(c,!0);if(s)return s(c,!0);throw new Error("Cannot find module '"+c+"'")}d=o[c]={exports:{}},n[c][0].call(d.exports,function(f){var g=n[c][1][f];return a(g||f)},d,d.exports,r,n,o,i)}return o[c].exports}for(var s=typeof Fi=="function"&&Fi,l=0;l<i.length;l++)a(i[l]);return a})({1:[function(r,n,o){(function(i,a,s,l,c,d,p,f,g){var h=r("crypto");function _(x,A){A=I(x,A);var w;return(w=A.algorithm!=="passthrough"?h.createHash(A.algorithm):new E).write===void 0&&(w.write=w.update,w.end=w.update),b(A,w).dispatch(x),w.update||w.end(""),w.digest?w.digest(A.encoding==="buffer"?void 0:A.encoding):(x=w.read(),A.encoding!=="buffer"?x.toString(A.encoding):x)}(o=n.exports=_).sha1=function(x){return _(x)},o.keys=function(x){return _(x,{excludeValues:!0,algorithm:"sha1",encoding:"hex"})},o.MD5=function(x){return _(x,{algorithm:"md5",encoding:"hex"})},o.keysMD5=function(x){return _(x,{algorithm:"md5",encoding:"hex",excludeValues:!0})};var y=h.getHashes?h.getHashes().slice():["sha1","md5"],S=(y.push("passthrough"),["buffer","hex","binary","base64"]);function I(x,A){var w={};if(w.algorithm=(A=A||{}).algorithm||"sha1",w.encoding=A.encoding||"hex",w.excludeValues=!!A.excludeValues,w.algorithm=w.algorithm.toLowerCase(),w.encoding=w.encoding.toLowerCase(),w.ignoreUnknown=A.ignoreUnknown===!0,w.respectType=A.respectType!==!1,w.respectFunctionNames=A.respectFunctionNames!==!1,w.respectFunctionProperties=A.respectFunctionProperties!==!1,w.unorderedArrays=A.unorderedArrays===!0,w.unorderedSets=A.unorderedSets!==!1,w.unorderedObjects=A.unorderedObjects!==!1,w.replacer=A.replacer||void 0,w.excludeKeys=A.excludeKeys||void 0,x===void 0)throw new Error("Object argument required.");for(var j=0;j<y.length;++j)y[j].toLowerCase()===w.algorithm.toLowerCase()&&(w.algorithm=y[j]);if(y.indexOf(w.algorithm)===-1)throw new Error('Algorithm "'+w.algorithm+'"  not supported. supported values: '+y.join(", "));if(S.indexOf(w.encoding)===-1&&w.algorithm!=="passthrough")throw new Error('Encoding "'+w.encoding+'"  not supported. supported values: '+S.join(", "));return w}function m(x){if(typeof x=="function")return/^function\s+\w*\s*\(\s*\)\s*{\s+\[native code\]\s+}$/i.exec(Function.prototype.toString.call(x))!=null}function b(x,A,w){w=w||[];function j(k){return A.update?A.update(k,"utf8"):A.write(k,"utf8")}return{dispatch:function(k){return this["_"+((k=x.replacer?x.replacer(k):k)===null?"null":typeof k)](k)},_object:function(k){var P,M=Object.prototype.toString.call(k),R=/\[object (.*)\]/i.exec(M);if(R=(R=R?R[1]:"unknown:["+M+"]").toLowerCase(),0<=(M=w.indexOf(k)))return this.dispatch("[CIRCULAR:"+M+"]");if(w.push(k),s!==void 0&&s.isBuffer&&s.isBuffer(k))return j("buffer:"),j(k);if(R==="object"||R==="function"||R==="asyncfunction")return M=Object.keys(k),x.unorderedObjects&&(M=M.sort()),x.respectType===!1||m(k)||M.splice(0,0,"prototype","__proto__","constructor"),x.excludeKeys&&(M=M.filter(function($){return!x.excludeKeys($)})),j("object:"+M.length+":"),P=this,M.forEach(function($){P.dispatch($),j(":"),x.excludeValues||P.dispatch(k[$]),j(",")});if(!this["_"+R]){if(x.ignoreUnknown)return j("["+R+"]");throw new Error('Unknown object type "'+R+'"')}this["_"+R](k)},_array:function(k,$){$=$!==void 0?$:x.unorderedArrays!==!1;var M=this;if(j("array:"+k.length+":"),!$||k.length<=1)return k.forEach(function(N){return M.dispatch(N)});var R=[],$=k.map(function(N){var F=new E,H=w.slice();return b(x,F,H).dispatch(N),R=R.concat(H.slice(w.length)),F.read().toString()});return w=w.concat(R),$.sort(),this._array($,!1)},_date:function(k){return j("date:"+k.toJSON())},_symbol:function(k){return j("symbol:"+k.toString())},_error:function(k){return j("error:"+k.toString())},_boolean:function(k){return j("bool:"+k.toString())},_string:function(k){j("string:"+k.length+":"),j(k.toString())},_function:function(k){j("fn:"),m(k)?this.dispatch("[native]"):this.dispatch(k.toString()),x.respectFunctionNames!==!1&&this.dispatch("function-name:"+String(k.name)),x.respectFunctionProperties&&this._object(k)},_number:function(k){return j("number:"+k.toString())},_xml:function(k){return j("xml:"+k.toString())},_null:function(){return j("Null")},_undefined:function(){return j("Undefined")},_regexp:function(k){return j("regex:"+k.toString())},_uint8array:function(k){return j("uint8array:"),this.dispatch(Array.prototype.slice.call(k))},_uint8clampedarray:function(k){return j("uint8clampedarray:"),this.dispatch(Array.prototype.slice.call(k))},_int8array:function(k){return j("int8array:"),this.dispatch(Array.prototype.slice.call(k))},_uint16array:function(k){return j("uint16array:"),this.dispatch(Array.prototype.slice.call(k))},_int16array:function(k){return j("int16array:"),this.dispatch(Array.prototype.slice.call(k))},_uint32array:function(k){return j("uint32array:"),this.dispatch(Array.prototype.slice.call(k))},_int32array:function(k){return j("int32array:"),this.dispatch(Array.prototype.slice.call(k))},_float32array:function(k){return j("float32array:"),this.dispatch(Array.prototype.slice.call(k))},_float64array:function(k){return j("float64array:"),this.dispatch(Array.prototype.slice.call(k))},_arraybuffer:function(k){return j("arraybuffer:"),this.dispatch(new Uint8Array(k))},_url:function(k){return j("url:"+k.toString())},_map:function(k){return j("map:"),k=Array.from(k),this._array(k,x.unorderedSets!==!1)},_set:function(k){return j("set:"),k=Array.from(k),this._array(k,x.unorderedSets!==!1)},_file:function(k){return j("file:"),this.dispatch([k.name,k.size,k.type,k.lastModfied])},_blob:function(){if(x.ignoreUnknown)return j("[blob]");throw Error(`Hashing Blob objects is currently not supported
(see https://github.com/puleos/object-hash/issues/26)
Use "options.replacer" or "options.ignoreUnknown"
`)},_domwindow:function(){return j("domwindow")},_bigint:function(k){return j("bigint:"+k.toString())},_process:function(){return j("process")},_timer:function(){return j("timer")},_pipe:function(){return j("pipe")},_tcp:function(){return j("tcp")},_udp:function(){return j("udp")},_tty:function(){return j("tty")},_statwatcher:function(){return j("statwatcher")},_securecontext:function(){return j("securecontext")},_connection:function(){return j("connection")},_zlib:function(){return j("zlib")},_context:function(){return j("context")},_nodescript:function(){return j("nodescript")},_httpparser:function(){return j("httpparser")},_dataview:function(){return j("dataview")},_signal:function(){return j("signal")},_fsevent:function(){return j("fsevent")},_tlswrap:function(){return j("tlswrap")}}}function E(){return{buf:"",write:function(x){this.buf+=x},end:function(x){this.buf+=x},read:function(){return this.buf}}}o.writeToStream=function(x,A,w){return w===void 0&&(w=A,A={}),b(A=I(x,A),w).dispatch(x)}}).call(this,r("lYpoI2"),typeof self<"u"?self:typeof window<"u"?window:{},r("buffer").Buffer,arguments[3],arguments[4],arguments[5],arguments[6],"/fake_9a5aa49d.js","/")},{buffer:3,crypto:5,lYpoI2:11}],2:[function(r,n,o){(function(i,a,s,l,c,d,p,f,g){(function(h){var _=typeof Uint8Array<"u"?Uint8Array:Array,y=43,S=47,I=48,m=97,b=65,E=45,x=95;function A(w){return w=w.charCodeAt(0),w===y||w===E?62:w===S||w===x?63:w<I?-1:w<I+10?w-I+26+26:w<b+26?w-b:w<m+26?w-m+26:void 0}h.toByteArray=function(w){var j,k;if(0<w.length%4)throw new Error("Invalid string. Length must be a multiple of 4");var P=w.length,P=w.charAt(P-2)==="="?2:w.charAt(P-1)==="="?1:0,M=new _(3*w.length/4-P),R=0<P?w.length-4:w.length,$=0;function N(F){M[$++]=F}for(j=0;j<R;j+=4,0)N((16711680&(k=A(w.charAt(j))<<18|A(w.charAt(j+1))<<12|A(w.charAt(j+2))<<6|A(w.charAt(j+3))))>>16),N((65280&k)>>8),N(255&k);return P==2?N(255&(k=A(w.charAt(j))<<2|A(w.charAt(j+1))>>4)):P==1&&(N((k=A(w.charAt(j))<<10|A(w.charAt(j+1))<<4|A(w.charAt(j+2))>>2)>>8&255),N(255&k)),M},h.fromByteArray=function(w){var j,k,P,M,R=w.length%3,$="";function N(F){return"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charAt(F)}for(j=0,P=w.length-R;j<P;j+=3)k=(w[j]<<16)+(w[j+1]<<8)+w[j+2],$+=N((M=k)>>18&63)+N(M>>12&63)+N(M>>6&63)+N(63&M);switch(R){case 1:$=($+=N((k=w[w.length-1])>>2))+N(k<<4&63)+"==";break;case 2:$=($=($+=N((k=(w[w.length-2]<<8)+w[w.length-1])>>10))+N(k>>4&63))+N(k<<2&63)+"="}return $}})(o===void 0?this.base64js={}:o)}).call(this,r("lYpoI2"),typeof self<"u"?self:typeof window<"u"?window:{},r("buffer").Buffer,arguments[3],arguments[4],arguments[5],arguments[6],"/node_modules/gulp-browserify/node_modules/base64-js/lib/b64.js","/node_modules/gulp-browserify/node_modules/base64-js/lib")},{buffer:3,lYpoI2:11}],3:[function(r,n,o){(function(i,a,y,l,c,d,p,f,g){var h=r("base64-js"),_=r("ieee754");function y(C,T,L){if(!(this instanceof y))return new y(C,T,L);var V,U,X,le,ce=typeof C;if(T==="base64"&&ce=="string")for(C=(le=C).trim?le.trim():le.replace(/^\s+|\s+$/g,"");C.length%4!=0;)C+="=";if(ce=="number")V=q(C);else if(ce=="string")V=y.byteLength(C,T);else{if(ce!="object")throw new Error("First argument needs to be a number, array or string.");V=q(C.length)}if(y._useTypedArrays?U=y._augment(new Uint8Array(V)):((U=this).length=V,U._isBuffer=!0),y._useTypedArrays&&typeof C.byteLength=="number")U._set(C);else if(G(le=C)||y.isBuffer(le)||le&&typeof le=="object"&&typeof le.length=="number")for(X=0;X<V;X++)y.isBuffer(C)?U[X]=C.readUInt8(X):U[X]=C[X];else if(ce=="string")U.write(C,0,T);else if(ce=="number"&&!y._useTypedArrays&&!L)for(X=0;X<V;X++)U[X]=0;return U}function S(C,T,L,V){return y._charsWritten=pe((function(U){for(var X=[],le=0;le<U.length;le++)X.push(255&U.charCodeAt(le));return X})(T),C,L,V)}function I(C,T,L,V){return y._charsWritten=pe((function(U){for(var X,le,ce=[],be=0;be<U.length;be++)le=U.charCodeAt(be),X=le>>8,le=le%256,ce.push(le),ce.push(X);return ce})(T),C,L,V)}function m(C,T,L){var V="";L=Math.min(C.length,L);for(var U=T;U<L;U++)V+=String.fromCharCode(C[U]);return V}function b(C,T,L,X){X||(K(typeof L=="boolean","missing or invalid endian"),K(T!=null,"missing offset"),K(T+1<C.length,"Trying to read beyond buffer length"));var U,X=C.length;if(!(X<=T))return L?(U=C[T],T+1<X&&(U|=C[T+1]<<8)):(U=C[T]<<8,T+1<X&&(U|=C[T+1])),U}function E(C,T,L,X){X||(K(typeof L=="boolean","missing or invalid endian"),K(T!=null,"missing offset"),K(T+3<C.length,"Trying to read beyond buffer length"));var U,X=C.length;if(!(X<=T))return L?(T+2<X&&(U=C[T+2]<<16),T+1<X&&(U|=C[T+1]<<8),U|=C[T],T+3<X&&(U+=C[T+3]<<24>>>0)):(T+1<X&&(U=C[T+1]<<16),T+2<X&&(U|=C[T+2]<<8),T+3<X&&(U|=C[T+3]),U+=C[T]<<24>>>0),U}function x(C,T,L,V){if(V||(K(typeof L=="boolean","missing or invalid endian"),K(T!=null,"missing offset"),K(T+1<C.length,"Trying to read beyond buffer length")),!(C.length<=T))return V=b(C,T,L,!0),32768&V?-1*(65535-V+1):V}function A(C,T,L,V){if(V||(K(typeof L=="boolean","missing or invalid endian"),K(T!=null,"missing offset"),K(T+3<C.length,"Trying to read beyond buffer length")),!(C.length<=T))return V=E(C,T,L,!0),2147483648&V?-1*(4294967295-V+1):V}function w(C,T,L,V){return V||(K(typeof L=="boolean","missing or invalid endian"),K(T+3<C.length,"Trying to read beyond buffer length")),_.read(C,T,L,23,4)}function j(C,T,L,V){return V||(K(typeof L=="boolean","missing or invalid endian"),K(T+7<C.length,"Trying to read beyond buffer length")),_.read(C,T,L,52,8)}function k(C,T,L,V,U){if(U||(K(T!=null,"missing value"),K(typeof V=="boolean","missing or invalid endian"),K(L!=null,"missing offset"),K(L+1<C.length,"trying to write beyond buffer length"),ne(T,65535)),U=C.length,!(U<=L))for(var X=0,le=Math.min(U-L,2);X<le;X++)C[L+X]=(T&255<<8*(V?X:1-X))>>>8*(V?X:1-X)}function P(C,T,L,V,U){if(U||(K(T!=null,"missing value"),K(typeof V=="boolean","missing or invalid endian"),K(L!=null,"missing offset"),K(L+3<C.length,"trying to write beyond buffer length"),ne(T,4294967295)),U=C.length,!(U<=L))for(var X=0,le=Math.min(U-L,4);X<le;X++)C[L+X]=T>>>8*(V?X:3-X)&255}function M(C,T,L,V,U){U||(K(T!=null,"missing value"),K(typeof V=="boolean","missing or invalid endian"),K(L!=null,"missing offset"),K(L+1<C.length,"Trying to write beyond buffer length"),se(T,32767,-32768)),C.length<=L||k(C,0<=T?T:65535+T+1,L,V,U)}function R(C,T,L,V,U){U||(K(T!=null,"missing value"),K(typeof V=="boolean","missing or invalid endian"),K(L!=null,"missing offset"),K(L+3<C.length,"Trying to write beyond buffer length"),se(T,2147483647,-2147483648)),C.length<=L||P(C,0<=T?T:4294967295+T+1,L,V,U)}function $(C,T,L,V,U){U||(K(T!=null,"missing value"),K(typeof V=="boolean","missing or invalid endian"),K(L!=null,"missing offset"),K(L+3<C.length,"Trying to write beyond buffer length"),de(T,34028234663852886e22,-34028234663852886e22)),C.length<=L||_.write(C,T,L,V,23,4)}function N(C,T,L,V,U){U||(K(T!=null,"missing value"),K(typeof V=="boolean","missing or invalid endian"),K(L!=null,"missing offset"),K(L+7<C.length,"Trying to write beyond buffer length"),de(T,17976931348623157e292,-17976931348623157e292)),C.length<=L||_.write(C,T,L,V,52,8)}o.Buffer=y,o.SlowBuffer=y,o.INSPECT_MAX_BYTES=50,y.poolSize=8192,y._useTypedArrays=(function(){try{var C=new ArrayBuffer(0),T=new Uint8Array(C);return T.foo=function(){return 42},T.foo()===42&&typeof T.subarray=="function"}catch{return!1}})(),y.isEncoding=function(C){switch(String(C).toLowerCase()){case"hex":case"utf8":case"utf-8":case"ascii":case"binary":case"base64":case"raw":case"ucs2":case"ucs-2":case"utf16le":case"utf-16le":return!0;default:return!1}},y.isBuffer=function(C){return!(C==null||!C._isBuffer)},y.byteLength=function(C,T){var L;switch(C+="",T||"utf8"){case"hex":L=C.length/2;break;case"utf8":case"utf-8":L=ae(C).length;break;case"ascii":case"binary":case"raw":L=C.length;break;case"base64":L=fe(C).length;break;case"ucs2":case"ucs-2":case"utf16le":case"utf-16le":L=2*C.length;break;default:throw new Error("Unknown encoding")}return L},y.concat=function(C,T){if(K(G(C),`Usage: Buffer.concat(list, [totalLength])
list should be an Array.`),C.length===0)return new y(0);if(C.length===1)return C[0];if(typeof T!="number")for(U=T=0;U<C.length;U++)T+=C[U].length;for(var L=new y(T),V=0,U=0;U<C.length;U++){var X=C[U];X.copy(L,V),V+=X.length}return L},y.prototype.write=function(C,T,L,V){isFinite(T)?isFinite(L)||(V=L,L=void 0):(be=V,V=T,T=L,L=be),T=Number(T)||0;var U,X,le,ce,be=this.length-T;switch((!L||be<(L=Number(L)))&&(L=be),V=String(V||"utf8").toLowerCase()){case"hex":U=(function(Fe,Te,te,oe){te=Number(te)||0;var ee=Fe.length-te;(!oe||ee<(oe=Number(oe)))&&(oe=ee),K((ee=Te.length)%2==0,"Invalid hex string"),ee/2<oe&&(oe=ee/2);for(var ze=0;ze<oe;ze++){var it=parseInt(Te.substr(2*ze,2),16);K(!isNaN(it),"Invalid hex string"),Fe[te+ze]=it}return y._charsWritten=2*ze,ze})(this,C,T,L);break;case"utf8":case"utf-8":X=this,le=T,ce=L,U=y._charsWritten=pe(ae(C),X,le,ce);break;case"ascii":case"binary":U=S(this,C,T,L);break;case"base64":X=this,le=T,ce=L,U=y._charsWritten=pe(fe(C),X,le,ce);break;case"ucs2":case"ucs-2":case"utf16le":case"utf-16le":U=I(this,C,T,L);break;default:throw new Error("Unknown encoding")}return U},y.prototype.toString=function(C,T,L){var V,U,X,le,ce=this;if(C=String(C||"utf8").toLowerCase(),T=Number(T)||0,(L=L!==void 0?Number(L):ce.length)===T)return"";switch(C){case"hex":V=(function(be,Fe,Te){var te=be.length;(!Fe||Fe<0)&&(Fe=0),(!Te||Te<0||te<Te)&&(Te=te);for(var oe="",ee=Fe;ee<Te;ee++)oe+=Z(be[ee]);return oe})(ce,T,L);break;case"utf8":case"utf-8":V=(function(be,Fe,Te){var te="",oe="";Te=Math.min(be.length,Te);for(var ee=Fe;ee<Te;ee++)be[ee]<=127?(te+=_e(oe)+String.fromCharCode(be[ee]),oe=""):oe+="%"+be[ee].toString(16);return te+_e(oe)})(ce,T,L);break;case"ascii":case"binary":V=m(ce,T,L);break;case"base64":U=ce,le=L,V=(X=T)===0&&le===U.length?h.fromByteArray(U):h.fromByteArray(U.slice(X,le));break;case"ucs2":case"ucs-2":case"utf16le":case"utf-16le":V=(function(be,Fe,Te){for(var te=be.slice(Fe,Te),oe="",ee=0;ee<te.length;ee+=2)oe+=String.fromCharCode(te[ee]+256*te[ee+1]);return oe})(ce,T,L);break;default:throw new Error("Unknown encoding")}return V},y.prototype.toJSON=function(){return{type:"Buffer",data:Array.prototype.slice.call(this._arr||this,0)}},y.prototype.copy=function(C,T,L,V){if(T=T||0,(V=V||V===0?V:this.length)!==(L=L||0)&&C.length!==0&&this.length!==0){K(L<=V,"sourceEnd < sourceStart"),K(0<=T&&T<C.length,"targetStart out of bounds"),K(0<=L&&L<this.length,"sourceStart out of bounds"),K(0<=V&&V<=this.length,"sourceEnd out of bounds"),V>this.length&&(V=this.length);var U=(V=C.length-T<V-L?C.length-T+L:V)-L;if(U<100||!y._useTypedArrays)for(var X=0;X<U;X++)C[X+T]=this[X+L];else C._set(this.subarray(L,L+U),T)}},y.prototype.slice=function(C,T){var L=this.length;if(C=H(C,L,0),T=H(T,L,L),y._useTypedArrays)return y._augment(this.subarray(C,T));for(var V=T-C,U=new y(V,void 0,!0),X=0;X<V;X++)U[X]=this[X+C];return U},y.prototype.get=function(C){return console.log(".get() is deprecated. Access using array indexes instead."),this.readUInt8(C)},y.prototype.set=function(C,T){return console.log(".set() is deprecated. Access using array indexes instead."),this.writeUInt8(C,T)},y.prototype.readUInt8=function(C,T){if(T||(K(C!=null,"missing offset"),K(C<this.length,"Trying to read beyond buffer length")),!(C>=this.length))return this[C]},y.prototype.readUInt16LE=function(C,T){return b(this,C,!0,T)},y.prototype.readUInt16BE=function(C,T){return b(this,C,!1,T)},y.prototype.readUInt32LE=function(C,T){return E(this,C,!0,T)},y.prototype.readUInt32BE=function(C,T){return E(this,C,!1,T)},y.prototype.readInt8=function(C,T){if(T||(K(C!=null,"missing offset"),K(C<this.length,"Trying to read beyond buffer length")),!(C>=this.length))return 128&this[C]?-1*(255-this[C]+1):this[C]},y.prototype.readInt16LE=function(C,T){return x(this,C,!0,T)},y.prototype.readInt16BE=function(C,T){return x(this,C,!1,T)},y.prototype.readInt32LE=function(C,T){return A(this,C,!0,T)},y.prototype.readInt32BE=function(C,T){return A(this,C,!1,T)},y.prototype.readFloatLE=function(C,T){return w(this,C,!0,T)},y.prototype.readFloatBE=function(C,T){return w(this,C,!1,T)},y.prototype.readDoubleLE=function(C,T){return j(this,C,!0,T)},y.prototype.readDoubleBE=function(C,T){return j(this,C,!1,T)},y.prototype.writeUInt8=function(C,T,L){L||(K(C!=null,"missing value"),K(T!=null,"missing offset"),K(T<this.length,"trying to write beyond buffer length"),ne(C,255)),T>=this.length||(this[T]=C)},y.prototype.writeUInt16LE=function(C,T,L){k(this,C,T,!0,L)},y.prototype.writeUInt16BE=function(C,T,L){k(this,C,T,!1,L)},y.prototype.writeUInt32LE=function(C,T,L){P(this,C,T,!0,L)},y.prototype.writeUInt32BE=function(C,T,L){P(this,C,T,!1,L)},y.prototype.writeInt8=function(C,T,L){L||(K(C!=null,"missing value"),K(T!=null,"missing offset"),K(T<this.length,"Trying to write beyond buffer length"),se(C,127,-128)),T>=this.length||(0<=C?this.writeUInt8(C,T,L):this.writeUInt8(255+C+1,T,L))},y.prototype.writeInt16LE=function(C,T,L){M(this,C,T,!0,L)},y.prototype.writeInt16BE=function(C,T,L){M(this,C,T,!1,L)},y.prototype.writeInt32LE=function(C,T,L){R(this,C,T,!0,L)},y.prototype.writeInt32BE=function(C,T,L){R(this,C,T,!1,L)},y.prototype.writeFloatLE=function(C,T,L){$(this,C,T,!0,L)},y.prototype.writeFloatBE=function(C,T,L){$(this,C,T,!1,L)},y.prototype.writeDoubleLE=function(C,T,L){N(this,C,T,!0,L)},y.prototype.writeDoubleBE=function(C,T,L){N(this,C,T,!1,L)},y.prototype.fill=function(C,T,L){if(T=T||0,L=L||this.length,K(typeof(C=typeof(C=C||0)=="string"?C.charCodeAt(0):C)=="number"&&!isNaN(C),"value is not a number"),K(T<=L,"end < start"),L!==T&&this.length!==0){K(0<=T&&T<this.length,"start out of bounds"),K(0<=L&&L<=this.length,"end out of bounds");for(var V=T;V<L;V++)this[V]=C}},y.prototype.inspect=function(){for(var C=[],T=this.length,L=0;L<T;L++)if(C[L]=Z(this[L]),L===o.INSPECT_MAX_BYTES){C[L+1]="...";break}return"<Buffer "+C.join(" ")+">"},y.prototype.toArrayBuffer=function(){if(typeof Uint8Array>"u")throw new Error("Buffer.toArrayBuffer not supported in this browser");if(y._useTypedArrays)return new y(this).buffer;for(var C=new Uint8Array(this.length),T=0,L=C.length;T<L;T+=1)C[T]=this[T];return C.buffer};var F=y.prototype;function H(C,T,L){return typeof C!="number"?L:T<=(C=~~C)?T:0<=C||0<=(C+=T)?C:0}function q(C){return(C=~~Math.ceil(+C))<0?0:C}function G(C){return(Array.isArray||function(T){return Object.prototype.toString.call(T)==="[object Array]"})(C)}function Z(C){return C<16?"0"+C.toString(16):C.toString(16)}function ae(C){for(var T=[],L=0;L<C.length;L++){var V=C.charCodeAt(L);if(V<=127)T.push(C.charCodeAt(L));else for(var U=L,X=(55296<=V&&V<=57343&&L++,encodeURIComponent(C.slice(U,L+1)).substr(1).split("%")),le=0;le<X.length;le++)T.push(parseInt(X[le],16))}return T}function fe(C){return h.toByteArray(C)}function pe(C,T,L,V){for(var U=0;U<V&&!(U+L>=T.length||U>=C.length);U++)T[U+L]=C[U];return U}function _e(C){try{return decodeURIComponent(C)}catch{return"�"}}function ne(C,T){K(typeof C=="number","cannot write a non-number as a number"),K(0<=C,"specified a negative value for writing an unsigned value"),K(C<=T,"value is larger than maximum value for type"),K(Math.floor(C)===C,"value has a fractional component")}function se(C,T,L){K(typeof C=="number","cannot write a non-number as a number"),K(C<=T,"value larger than maximum allowed value"),K(L<=C,"value smaller than minimum allowed value"),K(Math.floor(C)===C,"value has a fractional component")}function de(C,T,L){K(typeof C=="number","cannot write a non-number as a number"),K(C<=T,"value larger than maximum allowed value"),K(L<=C,"value smaller than minimum allowed value")}function K(C,T){if(!C)throw new Error(T||"Failed assertion")}y._augment=function(C){return C._isBuffer=!0,C._get=C.get,C._set=C.set,C.get=F.get,C.set=F.set,C.write=F.write,C.toString=F.toString,C.toLocaleString=F.toString,C.toJSON=F.toJSON,C.copy=F.copy,C.slice=F.slice,C.readUInt8=F.readUInt8,C.readUInt16LE=F.readUInt16LE,C.readUInt16BE=F.readUInt16BE,C.readUInt32LE=F.readUInt32LE,C.readUInt32BE=F.readUInt32BE,C.readInt8=F.readInt8,C.readInt16LE=F.readInt16LE,C.readInt16BE=F.readInt16BE,C.readInt32LE=F.readInt32LE,C.readInt32BE=F.readInt32BE,C.readFloatLE=F.readFloatLE,C.readFloatBE=F.readFloatBE,C.readDoubleLE=F.readDoubleLE,C.readDoubleBE=F.readDoubleBE,C.writeUInt8=F.writeUInt8,C.writeUInt16LE=F.writeUInt16LE,C.writeUInt16BE=F.writeUInt16BE,C.writeUInt32LE=F.writeUInt32LE,C.writeUInt32BE=F.writeUInt32BE,C.writeInt8=F.writeInt8,C.writeInt16LE=F.writeInt16LE,C.writeInt16BE=F.writeInt16BE,C.writeInt32LE=F.writeInt32LE,C.writeInt32BE=F.writeInt32BE,C.writeFloatLE=F.writeFloatLE,C.writeFloatBE=F.writeFloatBE,C.writeDoubleLE=F.writeDoubleLE,C.writeDoubleBE=F.writeDoubleBE,C.fill=F.fill,C.inspect=F.inspect,C.toArrayBuffer=F.toArrayBuffer,C}}).call(this,r("lYpoI2"),typeof self<"u"?self:typeof window<"u"?window:{},r("buffer").Buffer,arguments[3],arguments[4],arguments[5],arguments[6],"/node_modules/gulp-browserify/node_modules/buffer/index.js","/node_modules/gulp-browserify/node_modules/buffer")},{"base64-js":2,buffer:3,ieee754:10,lYpoI2:11}],4:[function(r,n,o){(function(i,a,h,l,c,d,p,f,g){var h=r("buffer").Buffer,_=4,y=new h(_);y.fill(0),n.exports={hash:function(S,I,m,b){for(var E=I((function(k,P){k.length%_!=0&&(M=k.length+(_-k.length%_),k=h.concat([k,y],M));for(var M,R=[],$=P?k.readInt32BE:k.readInt32LE,N=0;N<k.length;N+=_)R.push($.call(k,N));return R})(S=h.isBuffer(S)?S:new h(S),b),8*S.length),I=b,x=new h(m),A=I?x.writeInt32BE:x.writeInt32LE,w=0;w<E.length;w++)A.call(x,E[w],4*w,!0);return x}}}).call(this,r("lYpoI2"),typeof self<"u"?self:typeof window<"u"?window:{},r("buffer").Buffer,arguments[3],arguments[4],arguments[5],arguments[6],"/node_modules/gulp-browserify/node_modules/crypto-browserify/helpers.js","/node_modules/gulp-browserify/node_modules/crypto-browserify")},{buffer:3,lYpoI2:11}],5:[function(r,n,o){(function(i,a,h,l,c,d,p,f,g){var h=r("buffer").Buffer,_=r("./sha"),y=r("./sha256"),S=r("./rng"),I={sha1:_,sha256:y,md5:r("./md5")},m=64,b=new h(m);function E(k,P){var M=I[k=k||"sha1"],R=[];return M||x("algorithm:",k,"is not yet supported"),{update:function($){return h.isBuffer($)||($=new h($)),R.push($),$.length,this},digest:function($){var N=h.concat(R),N=P?(function(F,H,q){h.isBuffer(H)||(H=new h(H)),h.isBuffer(q)||(q=new h(q)),H.length>m?H=F(H):H.length<m&&(H=h.concat([H,b],m));for(var G=new h(m),Z=new h(m),ae=0;ae<m;ae++)G[ae]=54^H[ae],Z[ae]=92^H[ae];return q=F(h.concat([G,q])),F(h.concat([Z,q]))})(M,P,N):M(N);return R=null,$?N.toString($):N}}}function x(){var k=[].slice.call(arguments).join(" ");throw new Error([k,"we accept pull requests","http://github.com/dominictarr/crypto-browserify"].join(`
`))}b.fill(0),o.createHash=function(k){return E(k)},o.createHmac=E,o.randomBytes=function(k,P){if(!P||!P.call)return new h(S(k));try{P.call(this,void 0,new h(S(k)))}catch(M){P(M)}};var A,w=["createCredentials","createCipher","createCipheriv","createDecipher","createDecipheriv","createSign","createVerify","createDiffieHellman","pbkdf2"],j=function(k){o[k]=function(){x("sorry,",k,"is not implemented yet")}};for(A in w)j(w[A])}).call(this,r("lYpoI2"),typeof self<"u"?self:typeof window<"u"?window:{},r("buffer").Buffer,arguments[3],arguments[4],arguments[5],arguments[6],"/node_modules/gulp-browserify/node_modules/crypto-browserify/index.js","/node_modules/gulp-browserify/node_modules/crypto-browserify")},{"./md5":6,"./rng":7,"./sha":8,"./sha256":9,buffer:3,lYpoI2:11}],6:[function(r,n,o){(function(i,a,s,l,c,d,p,f,g){var h=r("./helpers");function _(x,A){x[A>>5]|=128<<A%32,x[14+(A+64>>>9<<4)]=A;for(var w=1732584193,j=-271733879,k=-1732584194,P=271733878,M=0;M<x.length;M+=16){var R=w,$=j,N=k,F=P,w=S(w,j,k,P,x[M+0],7,-680876936),P=S(P,w,j,k,x[M+1],12,-389564586),k=S(k,P,w,j,x[M+2],17,606105819),j=S(j,k,P,w,x[M+3],22,-1044525330);w=S(w,j,k,P,x[M+4],7,-176418897),P=S(P,w,j,k,x[M+5],12,1200080426),k=S(k,P,w,j,x[M+6],17,-1473231341),j=S(j,k,P,w,x[M+7],22,-45705983),w=S(w,j,k,P,x[M+8],7,1770035416),P=S(P,w,j,k,x[M+9],12,-1958414417),k=S(k,P,w,j,x[M+10],17,-42063),j=S(j,k,P,w,x[M+11],22,-1990404162),w=S(w,j,k,P,x[M+12],7,1804603682),P=S(P,w,j,k,x[M+13],12,-40341101),k=S(k,P,w,j,x[M+14],17,-1502002290),w=I(w,j=S(j,k,P,w,x[M+15],22,1236535329),k,P,x[M+1],5,-165796510),P=I(P,w,j,k,x[M+6],9,-1069501632),k=I(k,P,w,j,x[M+11],14,643717713),j=I(j,k,P,w,x[M+0],20,-373897302),w=I(w,j,k,P,x[M+5],5,-701558691),P=I(P,w,j,k,x[M+10],9,38016083),k=I(k,P,w,j,x[M+15],14,-660478335),j=I(j,k,P,w,x[M+4],20,-405537848),w=I(w,j,k,P,x[M+9],5,568446438),P=I(P,w,j,k,x[M+14],9,-1019803690),k=I(k,P,w,j,x[M+3],14,-187363961),j=I(j,k,P,w,x[M+8],20,1163531501),w=I(w,j,k,P,x[M+13],5,-1444681467),P=I(P,w,j,k,x[M+2],9,-51403784),k=I(k,P,w,j,x[M+7],14,1735328473),w=m(w,j=I(j,k,P,w,x[M+12],20,-1926607734),k,P,x[M+5],4,-378558),P=m(P,w,j,k,x[M+8],11,-2022574463),k=m(k,P,w,j,x[M+11],16,1839030562),j=m(j,k,P,w,x[M+14],23,-35309556),w=m(w,j,k,P,x[M+1],4,-1530992060),P=m(P,w,j,k,x[M+4],11,1272893353),k=m(k,P,w,j,x[M+7],16,-155497632),j=m(j,k,P,w,x[M+10],23,-1094730640),w=m(w,j,k,P,x[M+13],4,681279174),P=m(P,w,j,k,x[M+0],11,-358537222),k=m(k,P,w,j,x[M+3],16,-722521979),j=m(j,k,P,w,x[M+6],23,76029189),w=m(w,j,k,P,x[M+9],4,-640364487),P=m(P,w,j,k,x[M+12],11,-421815835),k=m(k,P,w,j,x[M+15],16,530742520),w=b(w,j=m(j,k,P,w,x[M+2],23,-995338651),k,P,x[M+0],6,-198630844),P=b(P,w,j,k,x[M+7],10,1126891415),k=b(k,P,w,j,x[M+14],15,-1416354905),j=b(j,k,P,w,x[M+5],21,-57434055),w=b(w,j,k,P,x[M+12],6,1700485571),P=b(P,w,j,k,x[M+3],10,-1894986606),k=b(k,P,w,j,x[M+10],15,-1051523),j=b(j,k,P,w,x[M+1],21,-2054922799),w=b(w,j,k,P,x[M+8],6,1873313359),P=b(P,w,j,k,x[M+15],10,-30611744),k=b(k,P,w,j,x[M+6],15,-1560198380),j=b(j,k,P,w,x[M+13],21,1309151649),w=b(w,j,k,P,x[M+4],6,-145523070),P=b(P,w,j,k,x[M+11],10,-1120210379),k=b(k,P,w,j,x[M+2],15,718787259),j=b(j,k,P,w,x[M+9],21,-343485551),w=E(w,R),j=E(j,$),k=E(k,N),P=E(P,F)}return Array(w,j,k,P)}function y(x,A,w,j,k,P){return E((A=E(E(A,x),E(j,P)))<<k|A>>>32-k,w)}function S(x,A,w,j,k,P,M){return y(A&w|~A&j,x,A,k,P,M)}function I(x,A,w,j,k,P,M){return y(A&j|w&~j,x,A,k,P,M)}function m(x,A,w,j,k,P,M){return y(A^w^j,x,A,k,P,M)}function b(x,A,w,j,k,P,M){return y(w^(A|~j),x,A,k,P,M)}function E(x,A){var w=(65535&x)+(65535&A);return(x>>16)+(A>>16)+(w>>16)<<16|65535&w}n.exports=function(x){return h.hash(x,_,16)}}).call(this,r("lYpoI2"),typeof self<"u"?self:typeof window<"u"?window:{},r("buffer").Buffer,arguments[3],arguments[4],arguments[5],arguments[6],"/node_modules/gulp-browserify/node_modules/crypto-browserify/md5.js","/node_modules/gulp-browserify/node_modules/crypto-browserify")},{"./helpers":4,buffer:3,lYpoI2:11}],7:[function(r,n,o){(function(i,a,s,l,c,d,p,f,g){n.exports=function(h){for(var _,y=new Array(h),S=0;S<h;S++)(3&S)==0&&(_=4294967296*Math.random()),y[S]=_>>>((3&S)<<3)&255;return y}}).call(this,r("lYpoI2"),typeof self<"u"?self:typeof window<"u"?window:{},r("buffer").Buffer,arguments[3],arguments[4],arguments[5],arguments[6],"/node_modules/gulp-browserify/node_modules/crypto-browserify/rng.js","/node_modules/gulp-browserify/node_modules/crypto-browserify")},{buffer:3,lYpoI2:11}],8:[function(r,n,o){(function(i,a,s,l,c,d,p,f,g){var h=r("./helpers");function _(I,m){I[m>>5]|=128<<24-m%32,I[15+(m+64>>9<<4)]=m;for(var b,E,x,A=Array(80),w=1732584193,j=-271733879,k=-1732584194,P=271733878,M=-1009589776,R=0;R<I.length;R+=16){for(var $=w,N=j,F=k,H=P,q=M,G=0;G<80;G++){A[G]=G<16?I[R+G]:S(A[G-3]^A[G-8]^A[G-14]^A[G-16],1);var Z=y(y(S(w,5),(Z=j,E=k,x=P,(b=G)<20?Z&E|~Z&x:!(b<40)&&b<60?Z&E|Z&x|E&x:Z^E^x)),y(y(M,A[G]),(b=G)<20?1518500249:b<40?1859775393:b<60?-1894007588:-899497514)),M=P,P=k,k=S(j,30),j=w,w=Z}w=y(w,$),j=y(j,N),k=y(k,F),P=y(P,H),M=y(M,q)}return Array(w,j,k,P,M)}function y(I,m){var b=(65535&I)+(65535&m);return(I>>16)+(m>>16)+(b>>16)<<16|65535&b}function S(I,m){return I<<m|I>>>32-m}n.exports=function(I){return h.hash(I,_,20,!0)}}).call(this,r("lYpoI2"),typeof self<"u"?self:typeof window<"u"?window:{},r("buffer").Buffer,arguments[3],arguments[4],arguments[5],arguments[6],"/node_modules/gulp-browserify/node_modules/crypto-browserify/sha.js","/node_modules/gulp-browserify/node_modules/crypto-browserify")},{"./helpers":4,buffer:3,lYpoI2:11}],9:[function(r,n,o){(function(i,a,s,l,c,d,p,f,g){function h(m,b){var E=(65535&m)+(65535&b);return(m>>16)+(b>>16)+(E>>16)<<16|65535&E}function _(m,b){var E,x=new Array(1116352408,1899447441,3049323471,3921009573,961987163,1508970993,2453635748,2870763221,3624381080,310598401,607225278,1426881987,1925078388,2162078206,2614888103,3248222580,3835390401,4022224774,264347078,604807628,770255983,1249150122,1555081692,1996064986,2554220882,2821834349,2952996808,3210313671,3336571891,3584528711,113926993,338241895,666307205,773529912,1294757372,1396182291,1695183700,1986661051,2177026350,2456956037,2730485921,2820302411,3259730800,3345764771,3516065817,3600352804,4094571909,275423344,430227734,506948616,659060556,883997877,958139571,1322822218,1537002063,1747873779,1955562222,2024104815,2227730452,2361852424,2428436474,2756734187,3204031479,3329325298),A=new Array(1779033703,3144134277,1013904242,2773480762,1359893119,2600822924,528734635,1541459225),w=new Array(64);m[b>>5]|=128<<24-b%32,m[15+(b+64>>9<<4)]=b;for(var j,k,P=0;P<m.length;P+=16){for(var M=A[0],R=A[1],$=A[2],N=A[3],F=A[4],H=A[5],q=A[6],G=A[7],Z=0;Z<64;Z++)w[Z]=Z<16?m[Z+P]:h(h(h((k=w[Z-2],S(k,17)^S(k,19)^I(k,10)),w[Z-7]),(k=w[Z-15],S(k,7)^S(k,18)^I(k,3))),w[Z-16]),E=h(h(h(h(G,S(k=F,6)^S(k,11)^S(k,25)),F&H^~F&q),x[Z]),w[Z]),j=h(S(j=M,2)^S(j,13)^S(j,22),M&R^M&$^R&$),G=q,q=H,H=F,F=h(N,E),N=$,$=R,R=M,M=h(E,j);A[0]=h(M,A[0]),A[1]=h(R,A[1]),A[2]=h($,A[2]),A[3]=h(N,A[3]),A[4]=h(F,A[4]),A[5]=h(H,A[5]),A[6]=h(q,A[6]),A[7]=h(G,A[7])}return A}var y=r("./helpers"),S=function(m,b){return m>>>b|m<<32-b},I=function(m,b){return m>>>b};n.exports=function(m){return y.hash(m,_,32,!0)}}).call(this,r("lYpoI2"),typeof self<"u"?self:typeof window<"u"?window:{},r("buffer").Buffer,arguments[3],arguments[4],arguments[5],arguments[6],"/node_modules/gulp-browserify/node_modules/crypto-browserify/sha256.js","/node_modules/gulp-browserify/node_modules/crypto-browserify")},{"./helpers":4,buffer:3,lYpoI2:11}],10:[function(r,n,o){(function(i,a,s,l,c,d,p,f,g){o.read=function(h,_,y,S,P){var m,b,E=8*P-S-1,x=(1<<E)-1,A=x>>1,w=-7,j=y?P-1:0,k=y?-1:1,P=h[_+j];for(j+=k,m=P&(1<<-w)-1,P>>=-w,w+=E;0<w;m=256*m+h[_+j],j+=k,w-=8);for(b=m&(1<<-w)-1,m>>=-w,w+=S;0<w;b=256*b+h[_+j],j+=k,w-=8);if(m===0)m=1-A;else{if(m===x)return b?NaN:1/0*(P?-1:1);b+=Math.pow(2,S),m-=A}return(P?-1:1)*b*Math.pow(2,m-S)},o.write=function(h,_,y,S,I,M){var b,E,x=8*M-I-1,A=(1<<x)-1,w=A>>1,j=I===23?Math.pow(2,-24)-Math.pow(2,-77):0,k=S?0:M-1,P=S?1:-1,M=_<0||_===0&&1/_<0?1:0;for(_=Math.abs(_),isNaN(_)||_===1/0?(E=isNaN(_)?1:0,b=A):(b=Math.floor(Math.log(_)/Math.LN2),_*(S=Math.pow(2,-b))<1&&(b--,S*=2),2<=(_+=1<=b+w?j/S:j*Math.pow(2,1-w))*S&&(b++,S/=2),A<=b+w?(E=0,b=A):1<=b+w?(E=(_*S-1)*Math.pow(2,I),b+=w):(E=_*Math.pow(2,w-1)*Math.pow(2,I),b=0));8<=I;h[y+k]=255&E,k+=P,E/=256,I-=8);for(b=b<<I|E,x+=I;0<x;h[y+k]=255&b,k+=P,b/=256,x-=8);h[y+k-P]|=128*M}}).call(this,r("lYpoI2"),typeof self<"u"?self:typeof window<"u"?window:{},r("buffer").Buffer,arguments[3],arguments[4],arguments[5],arguments[6],"/node_modules/gulp-browserify/node_modules/ieee754/index.js","/node_modules/gulp-browserify/node_modules/ieee754")},{buffer:3,lYpoI2:11}],11:[function(r,n,o){(function(i,a,s,l,c,d,p,f,g){var h,_,y;function S(){}(i=n.exports={}).nextTick=(_=typeof window<"u"&&window.setImmediate,y=typeof window<"u"&&window.postMessage&&window.addEventListener,_?function(I){return window.setImmediate(I)}:y?(h=[],window.addEventListener("message",function(I){var m=I.source;m!==window&&m!==null||I.data!=="process-tick"||(I.stopPropagation(),0<h.length&&h.shift()())},!0),function(I){h.push(I),window.postMessage("process-tick","*")}):function(I){setTimeout(I,0)}),i.title="browser",i.browser=!0,i.env={},i.argv=[],i.on=S,i.addListener=S,i.once=S,i.off=S,i.removeListener=S,i.removeAllListeners=S,i.emit=S,i.binding=function(I){throw new Error("process.binding is not supported")},i.cwd=function(){return"/"},i.chdir=function(I){throw new Error("process.chdir is not supported")}}).call(this,r("lYpoI2"),typeof self<"u"?self:typeof window<"u"?window:{},r("buffer").Buffer,arguments[3],arguments[4],arguments[5],arguments[6],"/node_modules/gulp-browserify/node_modules/process/browser.js","/node_modules/gulp-browserify/node_modules/process")},{buffer:3,lYpoI2:11}]},{},[1])(1)})})(ms)),ms.exports}var Nw=Fw();const _s=Np(Nw);z();z();z();var Bw=e=>{if(typeof e!="object"||e===null)return!1;const t=Object.getPrototypeOf(e);return t===Object.prototype||t===null},Yd=e=>Array.isArray(e)?[...e]:Bw(e)?D({},e):{};function Ua(e,t,r){const n=t.split("."),o=D({},e);let i=o;for(let a=0;a<n.length;a++){const[s,l]=n[a].replace("]","").split("["),c=a===n.length-1;if(l!==void 0){i[s]=Array.isArray(i[s])?[...i[s]]:[];const d=Number(l);if(c){i[s][d]=r;continue}i[s][d]=Yd(i[s][d]),i=i[s][d];continue}if(c){i[s]=r;continue}i[s]=Yd(i[s]),i=i[s]}return o}z();z();var $w={Button:"_Button_oe4qj_1","Button--medium":"_Button--medium_oe4qj_34","Button--large":"_Button--large_oe4qj_62","Button-icon":"_Button-icon_oe4qj_89","Button--primary":"_Button--primary_oe4qj_93","Button--disabled":"_Button--disabled_oe4qj_123","Button--secondary":"_Button--secondary_oe4qj_135","Button--flush":"_Button--flush_oe4qj_171","Button--fullWidth":"_Button--fullWidth_oe4qj_179","Button-spinner":"_Button-spinner_oe4qj_184"};z();var Hw=/^(data-.*)$/,qw=e=>{let t={};for(const r in e)Object.prototype.hasOwnProperty.call(e,r)&&Hw.test(r)&&(t[r]=e[r]);return t},bs=re("Button",$w),zl=e=>{var t=e,{children:r,href:n,onClick:o,variant:i="primary",type:a,disabled:s,tabIndex:l,newTab:c,fullWidth:d,icon:p,size:f="medium",loading:g=!1}=t,h=Nt(t,["children","href","onClick","variant","type","disabled","tabIndex","newTab","fullWidth","icon","size","loading"]);const[_,y]=v.useState(g);v.useEffect(()=>y(g),[g]);const S=n?"a":a?"button":"span",I=qw(h);return u.jsxs(S,B(D({className:bs({primary:i==="primary",secondary:i==="secondary",disabled:s,fullWidth:d,[f]:!0}),onClick:b=>{o&&(y(!0),Promise.resolve(o(b)).then(()=>{y(!1)}))},type:a,disabled:s||_,tabIndex:l,target:c?"_blank":void 0,rel:c?"noreferrer":void 0,href:n},I),{children:[p&&u.jsx("div",{className:bs("icon"),children:p}),r,_&&u.jsx("div",{className:bs("spinner"),children:u.jsx(cn,{size:14})})]}))};z();z();var Br={InputWrapper:"_InputWrapper_1e4q5_2","Input-label":"_Input-label_1e4q5_21","Input-labelIcon":"_Input-labelIcon_1e4q5_33","Input-disabledIcon":"_Input-disabledIcon_1e4q5_40","Input-labelEndIcon":"_Input-labelEndIcon_1e4q5_45","Input-input":"_Input-input_1e4q5_56","Input-select":"_Input-select_1e4q5_88","Input-selectIcon":"_Input-selectIcon_1e4q5_98",Input:"_Input_1e4q5_2","Input--readOnly":"_Input--readOnly_1e4q5_138","Input-radioGroupItems":"_Input-radioGroupItems_1e4q5_177","Input-radio":"_Input-radio_1e4q5_177","Input-radioInner":"_Input-radioInner_1e4q5_206","Input-radioInput":"_Input-radioInput_1e4q5_288","Input-checkboxGroupItems":"_Input-checkboxGroupItems_1e4q5_318","Input-checkbox":"_Input-checkbox_1e4q5_318","Input-checkboxInput":"_Input-checkboxInput_1e4q5_338"},Lo=re("Input",Br),iu=({children:e,icon:t,endIcon:r,label:n,el:o="label",readOnly:i,className:a})=>{const s=o,l=J("field-readonly");return u.jsxs(s,{className:a,children:[u.jsxs("div",{className:Lo("label"),children:[t?u.jsx("div",{className:Lo("labelIcon"),children:t}):u.jsx(u.Fragment,{}),n,i&&u.jsx("div",{className:Lo("disabledIcon"),title:l,children:u.jsx(ty,{size:"12"})}),r?u.jsx("div",{className:Lo("labelEndIcon"),children:r}):u.jsx(u.Fragment,{})]}),e]})},El=({children:e,icon:t,endIcon:r,label:n,el:o="label",readOnly:i})=>{const a=W(l=>l.overrides),s=v.useMemo(()=>a.fieldLabel||iu,[a]);return n?u.jsx(s,{label:n,icon:t,endIcon:r,className:Lo({readOnly:i}),readOnly:i,el:o,children:e}):u.jsx(u.Fragment,{children:e})};z();z();var Ww=(...e)=>[...e].filter(Boolean).join(" "),au=Ww;z();var ao=()=>{if(typeof tn.useId<"u")return tn.useId();const[e]=v.useState(kt());return e};z();var mg={"FieldGroup-box":"_FieldGroup-box_gwfyv_1","FieldGroup-box--card":"_FieldGroup-box--card_gwfyv_9","FieldGroup-fieldset":"_FieldGroup-fieldset_gwfyv_16","FieldGroup-box--flush":"_FieldGroup-box--flush_gwfyv_42","FieldGroup--collapsed":"_FieldGroup--collapsed_gwfyv_85","FieldGroup--expanded":"_FieldGroup--expanded_gwfyv_90","FieldGroup-toggle":"_FieldGroup-toggle_gwfyv_94","FieldGroup--flush":"_FieldGroup--flush_gwfyv_119","FieldGroup-toggleIcon":"_FieldGroup-toggleIcon_gwfyv_138"};z();var Vw=({fieldGroupKey:e,defaultExpanded:t=!1})=>{const r=W(d=>d.dispatch),n=Ry(),o=W(d=>d.state.ui.expandedFieldGroups[e]),[i,a]=v.useState(t),s=n?o??t:i,l=v.useCallback(()=>{if(!n){a(d=>!d);return}r({type:"setUi",ui:d=>{var p;return{expandedFieldGroups:B(D({},d.expandedFieldGroups),{[e]:!((p=d.expandedFieldGroups[e])!=null?p:t)})}}})},[n,r,e,t]),c=v.useCallback(()=>{n&&r({type:"setUi",ui:d=>{const p=D({},d.expandedFieldGroups);return delete p[e],{expandedFieldGroups:p}}})},[n,r,e]);return{expanded:s,toggleExpanded:l,unsetExpanded:c}},_g=Vw,Tn=re("FieldGroup",mg),Zw=re("FieldGroup-box",mg),Uw=({variant:e="flush",collapsible:t=!1,label:r,icon:n,children:o,Label:i=El,readOnly:a,expanded:s=!1,onToggle:l})=>{const c=ao();if(!v.Children.toArray(o).some(f=>typeof f!="string"||f.trim()!==""))return null;const p=u.jsx("div",{id:c,className:Zw({flush:e==="flush",card:e==="card"}),children:u.jsx("fieldset",{className:Tn("fieldset"),children:o})});if(t){const f=u.jsx("span",{className:Tn("toggleIcon"),children:u.jsx(Bn,{size:16})});return u.jsxs("div",{className:Tn({collapsed:!s,expanded:s,flush:e==="flush"}),"data-puck-field-group-collapsible":!0,children:[u.jsx("button",{type:"button",className:Tn("toggle"),"aria-expanded":s,"aria-controls":s?c:void 0,onClick:()=>l==null?void 0:l(!s),children:r?u.jsx(El,{label:r,icon:n,endIcon:f,el:"div",readOnly:a}):u.jsx(iu,{label:"",icon:n,endIcon:f,el:"div",readOnly:a})}),s&&p]})}return u.jsx("div",{className:Tn({flush:e==="flush"}),children:u.jsx(i,{label:r,icon:n,el:"div",readOnly:a,children:p})})},bg=({children:e,className:t,collapsible:r=!1})=>u.jsx("div",{className:au(Tn("item"),t),"data-puck-field-group-collapsible":r||void 0,children:e});z();z();z();z();z();var yg={ArrayField:"_ArrayField_xob4n_5","ArrayField--isDraggingFrom":"_ArrayField--isDraggingFrom_xob4n_30","ArrayField-addButton":"_ArrayField-addButton_xob4n_38","ArrayField--hasItems":"_ArrayField--hasItems_xob4n_58","ArrayField-inner":"_ArrayField-inner_xob4n_93",ArrayFieldItem:"_ArrayFieldItem_xob4n_101","ArrayFieldItem--isDragging":"_ArrayFieldItem--isDragging_xob4n_110","ArrayFieldItem--isExpanded":"_ArrayFieldItem--isExpanded_xob4n_114","ArrayFieldItem-summary":"_ArrayFieldItem-summary_xob4n_132","ArrayFieldItem--noFields":"_ArrayFieldItem--noFields_xob4n_167","ArrayField--addDisabled":"_ArrayField--addDisabled_xob4n_176","ArrayFieldItem-body":"_ArrayFieldItem-body_xob4n_228","ArrayFieldItem-fieldset":"_ArrayFieldItem-fieldset_xob4n_237","ArrayFieldItem-rhs":"_ArrayFieldItem-rhs_xob4n_253","ArrayFieldItem-actions":"_ArrayFieldItem-actions_xob4n_259"};z();z();function Gt(e,t){const r=v.useContext(e);if(!r)throw new Error("useContextStore must be used inside context");return ci(r,Je(t))}function Gw(e){return({children:r,value:n})=>{const[o]=v.useState(()=>Nr(()=>n));return u.jsx(e.Provider,{value:o,children:r})}}function Yw(e){const t=v.createContext(Nr(Zl(()=>e)));return{ctx:t,Provider:Gw(t)}}var xi=Yw({}),Ga=()=>v.useContext(xi.ctx);function su(e){const t=v.useContext(xi.ctx);if(!t)throw new Error("useContextStore must be used inside context");return ci(t,Je(e))}z();z();var Kw={DragIcon:"_DragIcon_5e515_1","DragIcon--disabled":"_DragIcon--disabled_5e515_10"},Xw=re("DragIcon",Kw),xg=({isDragDisabled:e})=>u.jsx("div",{className:Xw({disabled:e}),children:u.jsx("svg",{viewBox:"0 0 20 20",width:"12",fill:"currentColor",children:u.jsx("path",{d:"M7 2a2 2 0 1 0 .001 4.001A2 2 0 0 0 7 2zm0 6a2 2 0 1 0 .001 4.001A2 2 0 0 0 7 8zm0 6a2 2 0 1 0 .001 4.001A2 2 0 0 0 7 14zm6-8a2 2 0 1 0-.001-4.001A2 2 0 0 0 13 6zm0 2a2 2 0 1 0 .001 4.001A2 2 0 0 0 13 8zm0 6a2 2 0 1 0 .001 4.001A2 2 0 0 0 13 14z"})})});z();z();z();var Jw=e=>{var t;const{event:r,source:n}=e,o=(t=r==null?void 0:r.target)!=null?t:null;return!!(n!=null&&n.handle&&Lr(o)&&n.handle.contains(o))},kg=Jw,{Delay:wg,Distance:Qw}=ir,Kd=[new wg({value:200,tolerance:10})],Xd=[new wg({value:200,tolerance:10}),new Qw({value:5})],lu=({other:e=Xd,mouse:t,touch:r=Kd,activatorElements:n}={touch:Kd,other:Xd})=>{const[o]=v.useState(()=>[jv.configure({activatorElements:n,activationConstraints(i,a){const{pointerType:s}=i;return s==="mouse"&&kg({event:i,source:a})?typeof t=="function"?t(i,a):t:s==="touch"?typeof r=="function"?r(i,a):r:typeof e=="function"?e(i,a):e}})]);return o};z();z();z();var On=(e,t,r,n,o)=>{},ys="increasing",e2=(e,t)=>{var r;const{dragOperation:n,droppable:o}=e,{shape:i}=o,{position:a}=n,s=(r=n.shape)==null?void 0:r.current;if(!s||!i)return null;const l=i.center,c=Math.sqrt(Math.pow(l.x-t.x,2)+Math.pow(l.y-t.y,2)),d=Math.sqrt(Math.pow(l.x-a.current.x,2)+Math.pow(l.y-a.current.y,2));return ys=d===c?ys:d<c?"decreasing":"increasing",On(s.center,l,o.id.toString()),ys==="decreasing"?{id:o.id,value:1,type:lr.Collision}:null};z();var Sg=(e,t)=>e==="dynamic"?Math.abs(t.y)>Math.abs(t.x)?t.y===0?null:t.y>0?"down":"up":t.x===0?null:t.x>0?"right":"left":e==="x"?t.x===0?null:t.x>0?"right":"left":t.y===0?null:t.y>0?"down":"up";z();var t2=(e,t,r,n=0)=>{const o=e.boundingRectangle,i=t.center;if(r==="down"){const s=n*t.boundingRectangle.height;return o.bottom>=i.y+s}else if(r==="up"){const s=n*t.boundingRectangle.height;return o.top<i.y-s}else if(r==="left"){const s=n*t.boundingRectangle.width;return i.x-s>=o.left}const a=n*t.boundingRectangle.width;return o.right-a>=i.x};z();var Jd=10,Ht={current:{x:0,y:0},delta:{x:0,y:0},previous:{x:0,y:0},direction:null},r2=(e,t="dynamic")=>(Ht.current=e,Ht.delta={x:e.x-Ht.previous.x,y:e.y-Ht.previous.y},Ht.direction=Sg(t,Ht.delta)||Ht.direction,(Math.abs(Ht.delta.x)>Jd||Math.abs(Ht.delta.y)>Jd)&&(Ht.previous=ct.from(e)),Ht);z();var Ig=({dragOperation:e,droppable:t})=>{const r=e.position.current;if(!r)return null;const{id:n}=t;if(!t.shape)return null;if(t.shape.containsPoint(r)){const o=ct.distance(t.shape.center,r);return{id:n,value:1/o,type:lr.PointerIntersection,priority:Ot.High}}return null},n2=e=>{const{dragOperation:t,droppable:r}=e,{shape:n,position:o}=t;if(!r.shape)return null;const i=n?Et.from(n.current.boundingRectangle).corners:void 0,s=Et.from(r.shape.boundingRectangle).corners.reduce((l,c,d)=>{var p;return l+ct.distance(ct.from(c),(p=i==null?void 0:i[d])!=null?p:o.current)},0)/4;return{id:r.id,value:1/s,type:lr.Collision,priority:Ot.Normal}};z();var Cl=Nr(()=>({fallbackEnabled:!1})),xs="",cu=(e,t=.05,r=()=>!1)=>n=>{var o,i,a,s,l;const{dragOperation:c,droppable:d}=n,{position:p}=c;let f=(o=c.shape)==null?void 0:o.current;const{shape:g}=d;if(!f||!g)return null;if(r()&&(p!=null&&p.current)){const{x,y:A}=f.center,{left:w,top:j,width:k,height:P}=f.boundingRectangle;f=new Et(w+(p.current.x-x),j+(p.current.y-A),k,P)}const{center:h}=f,{fallbackEnabled:_}=Cl.getState(),y=r2(p.current,e),S={direction:y.direction},{center:I}=g,m=t2(f,g,y.direction,t);if(((i=c.source)==null?void 0:i.id)===d.id){const x=e2(n,y.previous);if(On(h,I,d.id.toString()),x)return B(D({},x),{priority:Ot.Highest,data:S})}const b=f.intersectionArea(g),E=b/g.area;if(b&&m){On(h,I,d.id.toString());const x={id:d.id,value:E,priority:Ot.High,type:lr.Collision},A=xs===d.id;return xs="",B(D({},x),{id:A?"flush":x.id,data:S})}if(_&&((a=c.source)==null?void 0:a.id)!==d.id){const x=g.boundingRectangle.right>f.boundingRectangle.left&&g.boundingRectangle.left<f.boundingRectangle.right,A=g.boundingRectangle.bottom>f.boundingRectangle.top&&g.boundingRectangle.top<f.boundingRectangle.bottom;if(e==="y"&&x||A){const w=n2(n);if(w){const j=Sg(e,{x:f.center.x-(((s=d.shape)==null?void 0:s.center.x)||0),y:f.center.y-(((l=d.shape)==null?void 0:l.center.y)||0)});return S.direction=j,b?(On(h,I,d.id.toString()),xs=d.id,B(D({},w),{priority:Ot.Low,data:S})):(On(h,I,d.id.toString()),B(D({},w),{priority:Ot.Lowest,data:S}))}}}return On(h,I,d.id.toString()),null};z();var uu=(e,t="ltr")=>e==="up"||t==="ltr"&&e==="left"||t==="rtl"&&e==="right"?"before":"after",du=({position:e,sourceIndex:t,targetIndex:r,isSameZone:n})=>{let o=r;return n&&o>=t&&(o=o-1),e==="after"&&(o=o+1),o},o2=({children:e,onDragStart:t,onDragEnd:r,onMove:n})=>{const o=lu({mouse:[new ir.Distance({value:5})]});return u.jsx(Kc,{sensors:o,onDragStart:i=>{var a,s;return t((s=(a=i.operation.source)==null?void 0:a.id.toString())!=null?s:"")},onDragOver:(i,a)=>{var s;i.preventDefault();const{operation:l}=i,{source:c,target:d}=l;if(!c||!d)return;const p=c.data.index,f=d.data.index,g=(s=a.collisionObserver.collisions[0])==null?void 0:s.data;p!==f&&c.id!==d.id&&n({source:p,target:du({position:uu(g==null?void 0:g.direction),sourceIndex:p,targetIndex:f,isSameZone:!0})})},onDragEnd:()=>{setTimeout(()=>{r()},250)},children:e})},i2=({id:e,index:t,disabled:r,children:n,type:o="item"})=>{const{ref:i,isDragging:a,isDropping:s,handleRef:l}=nu({id:e,type:o,index:t,disabled:r,data:{index:t},collisionDetector:cu("y")});return n({isDragging:a,isDropping:s,ref:i,handleRef:l})};z();var Ea=v.createContext({}),pu=()=>{const e=v.useContext(Ea);return B(D({},e),{readOnlyFields:e.readOnlyFields||{}})},a2=({children:e,name:t,subName:r,wildcardName:n=t,readOnlyFields:o})=>{const i=`${t}.${r}`,a=`${n}.${r}`,s=v.useMemo(()=>Object.keys(o).reduce((l,c)=>{if(c.indexOf(i)>-1||c.indexOf(a)>-1){const p=new RegExp(`^(${t}|${n}).`.replace(/\[/g,"\\[").replace(/\]/g,"\\]").replace(/\./g,"\\.").replace(/\*/g,"\\*")),f=c.replace(p,"");return B(D({},l),{[f]:o[c]})}return l},{}),[t,r,n,o]);return u.jsx(Ea.Provider,{value:{readOnlyFields:s,localName:r},children:e})};z();var Ya=(e,t)=>t.split(".").reduce((n,o)=>{if(!n)return;const[i,a]=o.replace("]","").split("["),s=n[i];return a&&s?s[parseInt(a)]:s},e);z();z();var zg=(e,t)=>t?(e==null?void 0:e[t])===null:!1,so=(e,t)=>{var r;return!t||t.type==="slot"||zg(e,t.type)?!1:(r=t.visible)!=null?r:!0};z();var s2=({field:e,id:t,index:r,name:n,subName:o,localName:i,onChange:a,forceReadOnly:s})=>{const l=typeof r<"u"?`${n}[${r}]`:n,c=n?`${l}.${o}`:o,d=typeof r<"u"?`${i}[${r}]`:i??o,p=typeof r<"u"?`${i}[*]`:i,f=`${d}.${o}`,g=`${p}.${o}`,{readOnlyFields:h}=pu(),_=s||(typeof h[c]<"u"?h[f]:h[g]),y=e.label||o;return u.jsx(a2,{name:d,wildcardName:p,subName:o,readOnlyFields:h,children:u.jsx(Ag,{name:c,label:y,id:t,readOnly:_,field:B(D({},e),{label:y}),onChange:(S,I)=>{a(S,I,o)}})})},Eg=v.memo(s2),ks=re("ArrayField",yg),Cr=re("ArrayFieldItem",yg),l2=({index:e,originalIndex:t,field:r,name:n})=>{const o=su(s=>{const l=`${[n]}[${e}]`;return Ya(s,l)}),i=J("field-arrayitem-summary",{index:t});return v.useMemo(()=>o&&r.getItemSummary?r.getItemSummary(o,e):i,[o,r,t,e,i])},c2=v.memo(l2),u2=({id:e,arrayId:t,index:r,dragIndex:n,originalIndex:o,field:i,onChange:a,onToggleExpand:s,readOnly:l,actions:c,name:d,localName:p})=>{const f=W(y=>y.overrides.fieldTypes),g=W(y=>{var S;return((S=y.state.ui.arrayState[t])==null?void 0:S.openId)===e}),h=W(y=>y.permissions.getPermissions({item:y.selectedItem}).edit),_=v.useMemo(()=>i.arrayFields?Object.values(i.arrayFields).some(y=>so(f,y)):!1,[i.arrayFields,f]);return u.jsx(i2,{id:e,index:n,disabled:l,children:({isDragging:y,ref:S,handleRef:I})=>u.jsxs("div",{ref:S,className:Cr({isExpanded:g&&_,isDragging:y,noFields:!_}),children:[u.jsxs("div",{ref:I,onClick:m=>{y||(m.preventDefault(),m.stopPropagation(),_&&s(e,g))},className:Cr("summary"),children:[u.jsx(c2,{index:r,originalIndex:o,field:i,name:d}),u.jsxs("div",{className:Cr("rhs"),children:[!l&&u.jsx("div",{className:Cr("actions"),children:c}),u.jsx("div",{children:u.jsx(xg,{})})]})]}),u.jsx("div",{className:Cr("body"),children:g&&_&&u.jsx("fieldset",{className:Cr("fieldset"),children:Object.keys(i.arrayFields).map(m=>{const b=i.arrayFields[m];return u.jsx(Eg,{id:`${e}_${m}`,name:d,index:r,subName:m,localName:p,field:b,onChange:a,forceReadOnly:!h},`${e}_${m}_${r}`)})})})]})})},d2=v.memo(u2),p2=({field:e,onChange:t,id:r,name:n=r,label:o,labelIcon:i,readOnly:a,Label:s=l=>u.jsx("div",D({},l))})=>{const l=W(N=>N.setUi),c=Ae(),d=Ga(),{localName:p=n}=pu(),f=()=>{var N;return(N=Ya(d.getState(),n))!=null?N:[]},g=v.useCallback(()=>{var N;const{state:F}=c.getState(),H=F.ui.arrayState[r];if((N=H==null?void 0:H.items)!=null&&N.length)return H;const q=f();return{items:Array.from(q||[]).map((G,Z)=>({_originalIndex:Z,_currentIndex:Z,_arrayId:`${r}-${Z}`})),openId:""}},[c,r,f,n]),h=su(()=>f().length),_=v.useMemo(g,[g]),y=W(N=>{const F=N.state.ui.arrayState[r];return F??_}),S=Ae(),I=v.useCallback(N=>{const F=S.getState().state;return{arrayState:B(D({},F.ui.arrayState),{[r]:D(D({},g()),N)})}},[S]),m=v.useCallback(()=>g().items.reduce((N,F)=>F._originalIndex>N?F._originalIndex:N,-1),[]),b=v.useCallback(N=>{let F=m();const H=g(),q=Array.from(N||[]).map((G,Z)=>{var ae,fe,pe;const _e=H.items[Z],ne={_originalIndex:(ae=_e==null?void 0:_e._originalIndex)!=null?ae:F+1,_currentIndex:(fe=_e==null?void 0:_e._currentIndex)!=null?fe:Z,_arrayId:((pe=H.items[Z])==null?void 0:pe._arrayId)||`${r}-${F+1}`};return ne._originalIndex>F&&(F=ne._originalIndex),ne});return B(D({},H),{items:q})},[]),[E,x]=v.useState(""),A=!!E,w=v.useRef([]);v.useEffect(()=>{w.current=f()},[]);const j=v.useCallback(N=>{if(e.type!=="array"||!e.arrayFields)return;const F=S.getState().config;return Wp({value:N,fields:e.arrayFields,mappers:{slot:({value:H})=>H.map(G=>Wl(G,F,!0))},config:F})},[S,e]),k=v.useCallback(()=>{const N=g(),F=N.items.map((G,Z)=>B(D({},G),{_currentIndex:Z})),H=S.getState().state,q={arrayState:B(D({},H.ui.arrayState),{[r]:B(D({},N),{items:F})})};l(q,!1)},[]),P=v.useCallback(N=>{const F=b(N);l(I(F),!1),t(N)},[b,l,I,t]);v.useEffect(()=>{const N=b(f());l(I(N),!1)},[h]);const M=J("field-arrayitem-duplicate"),R=J("field-arrayitem-delete");if(e.type!=="array"||!e.arrayFields)return null;const $=e.max!==void 0&&(y==null?void 0:y.items.length)>=e.max||a;return u.jsx(s,{label:o||n,icon:i||u.jsx(Ma,{size:16}),el:"div",readOnly:a,children:u.jsx(o2,{onDragStart:N=>{w.current=f(),x(N),k()},onDragEnd:()=>{x(""),t(w.current);const N=d.getState();d.setState(Ua(N,n,w.current)),k()},onMove:N=>{const F=g();if(F.items[N.source]._arrayId!==E)return;const H=rd(w.current,N.source,N.target),q=rd(F.items,N.source,N.target),G=S.getState().state,Z={arrayState:B(D({},G.ui.arrayState),{[r]:B(D({},F),{items:q})})};l(Z,!1),w.current=H},children:u.jsxs("div",{className:ks({hasItems:h>0,addDisabled:$}),children:[y.items.length>0&&u.jsx("div",{className:ks("inner"),"data-dnd-container":!0,children:y.items.map((N,F)=>{const{_arrayId:H=`${r}-${F}`,_originalIndex:q=F,_currentIndex:G=F}=N;return u.jsx(d2,{index:G,dragIndex:F,originalIndex:q,arrayId:r,id:H,readOnly:a,field:e,name:n,localName:p,onChange:(Z,ae,fe)=>{const pe=f(),_e=Array.from(pe||[])[F]||{};t(Ny(pe,F,B(D({},_e),{[fe]:Z})),ae)},onToggleExpand:(Z,ae)=>{l(I(ae?{openId:""}:{openId:Z}))},actions:u.jsxs(u.Fragment,{children:[u.jsx("div",{className:Cr("action"),children:u.jsx(nt,{type:"button",disabled:!!$,onClick:Z=>{Z.stopPropagation();const fe=[...f()||[]],pe=j(fe[F]);fe.splice(F,0,pe),P(fe)},title:M,children:u.jsx(Gl,{size:16})})}),u.jsx("div",{className:Cr("action"),children:u.jsx(nt,{type:"button",disabled:e.min!==void 0&&e.min>=y.items.length,onClick:Z=>{Z.stopPropagation();const fe=[...f()||[]];fe.splice(F,1),P(fe)},title:R,children:u.jsx(Yl,{size:16})})})]})},H)})}),!$&&u.jsx("button",{type:"button",className:ks("addButton"),onClick:()=>{var N;if(A)return;const H=f()||[],q=typeof e.defaultItemProps=="function"?e.defaultItemProps(H.length):(N=e.defaultItemProps)!=null?N:{},G=qp(j(q),e.arrayFields),Z=[...H,G];P(Z)},children:u.jsx(sy,{size:21})})]})})})};z();z();var lo=(e,t=!0)=>su(r=>t?Ya(r,e):void 0),Ni=re("Input",Br),f2=({field:e,onChange:t,readOnly:r,id:n,name:o=n,label:i,labelIcon:a,Label:s})=>{const l=lo(o);if(e.type!=="checkbox"||!e.options)return null;const c=Array.isArray(l)?l:[];return u.jsx(s,{icon:a||u.jsx(Qb,{size:16}),label:i||o,readOnly:r,el:"div",children:u.jsx("div",{className:Ni("checkboxGroupItems"),id:n,children:e.options.map(d=>{var p;return u.jsxs("label",{className:Ni("checkbox"),children:[u.jsx("input",{type:"checkbox",className:Ni("checkboxInput"),onChange:f=>{t(e.options.filter(g=>g.value===d.value?f.target.checked:c.includes(g.value)).map(g=>g.value))},disabled:r,checked:c.includes(d.value)}),u.jsx("span",{className:Ni("checkboxLabel"),children:d.label||((p=d.value)==null?void 0:p.toString())})]},d.label+JSON.stringify(d.value))})})})};z();z();z();var h2=e=>W(t=>t.state.ui.field.focus===e),fu=(e,t,{tracked:r=!0,fallback:n}={})=>{const o=lo(e,r),i=h2(e),[a,s]=v.useState(o),l=v.useCallback((c,...d)=>{s(c),t(c,...d)},[t]);return v.useEffect(()=>{r&&(i||s(o))},[r,i,o]),r?[typeof n<"u"&&a==null?n:a,l]:[void 0,t]},v2=re("Input",Br),Qd=({field:e,onChange:t,readOnly:r,id:n,name:o=n,label:i,labelIcon:a,Label:s})=>{const[l,c]=fu(o,t,{fallback:""});return u.jsx(s,{label:i||o,icon:a||u.jsxs(u.Fragment,{children:[e.type==="text"&&u.jsx(Da,{size:16}),e.type==="number"&&u.jsx(Wb,{size:16})]}),readOnly:r,children:u.jsx("input",{className:v2("input"),autoComplete:"off",type:e.type,title:i||o,name:o,value:l,onChange:d=>{if(e.type==="number"){const p=Number(d.currentTarget.value);if(typeof e.min<"u"&&p<e.min||typeof e.max<"u"&&p>e.max)return;c(p)}else c(d.currentTarget.value)},readOnly:r,tabIndex:r?-1:void 0,id:n,min:e.type==="number"?e.min:void 0,max:e.type==="number"?e.max:void 0,placeholder:e.type==="text"||e.type==="number"?e.placeholder:void 0,step:e.type==="number"?e.step:void 0})})};z();z();z();var Cg={"ExternalInput-actions":"_ExternalInput-actions_143vl_1","ExternalInput-button":"_ExternalInput-button_143vl_5","ExternalInput--dataSelected":"_ExternalInput--dataSelected_143vl_34","ExternalInput--readOnly":"_ExternalInput--readOnly_143vl_41","ExternalInput-detachButton":"_ExternalInput-detachButton_143vl_48",ExternalInput:"_ExternalInput_143vl_1",ExternalInputModal:"_ExternalInputModal_143vl_118","ExternalInputModal-grid":"_ExternalInputModal-grid_143vl_128","ExternalInputModal--filtersToggled":"_ExternalInputModal--filtersToggled_143vl_139","ExternalInputModal-filters":"_ExternalInputModal-filters_143vl_144","ExternalInputModal-masthead":"_ExternalInputModal-masthead_143vl_164","ExternalInputModal-tableWrapper":"_ExternalInputModal-tableWrapper_143vl_173","ExternalInputModal-table":"_ExternalInputModal-table_143vl_173","ExternalInputModal-thead":"_ExternalInputModal-thead_143vl_189","ExternalInputModal-th":"_ExternalInputModal-th_143vl_189","ExternalInputModal-td":"_ExternalInputModal-td_143vl_204","ExternalInputModal-tr":"_ExternalInputModal-tr_143vl_210","ExternalInputModal-tbody":"_ExternalInputModal-tbody_143vl_217","ExternalInputModal--hasData":"_ExternalInputModal--hasData_143vl_244","ExternalInputModal-loadingBanner":"_ExternalInputModal-loadingBanner_143vl_248","ExternalInputModal--isLoading":"_ExternalInputModal--isLoading_143vl_265","ExternalInputModal-searchForm":"_ExternalInputModal-searchForm_143vl_269","ExternalInputModal-search":"_ExternalInputModal-search_143vl_269","ExternalInputModal-searchIcon":"_ExternalInputModal-searchIcon_143vl_306","ExternalInputModal-searchIconText":"_ExternalInputModal-searchIconText_143vl_333","ExternalInputModal-searchInput":"_ExternalInputModal-searchInput_143vl_343","ExternalInputModal-searchActions":"_ExternalInputModal-searchActions_143vl_358","ExternalInputModal-searchActionIcon":"_ExternalInputModal-searchActionIcon_143vl_371","ExternalInputModal-footerContainer":"_ExternalInputModal-footerContainer_143vl_375","ExternalInputModal-footer":"_ExternalInputModal-footer_143vl_375","ExternalInputModal-field":"_ExternalInputModal-field_143vl_388"};z();z();var g2={Modal:"_Modal_g5xob_1","Modal--isOpen":"_Modal--isOpen_g5xob_15","Modal-inner":"_Modal-inner_g5xob_19"},ep=re("Modal",g2),m2=({children:e,onClose:t,isOpen:r})=>{const[n,o]=v.useState(null);return v.useEffect(()=>{o(document.getElementById("puck-portal-root"))},[]),n?an.createPortal(u.jsx("div",{className:ep({isOpen:r}),onClick:t,children:u.jsx("div",{className:ep("inner"),onClick:i=>i.stopPropagation(),children:e})}),n):u.jsx("div",{})};z();z();var _2={Heading:"_Heading_97eh4_1","Heading--xxxxl":"_Heading--xxxxl_97eh4_12","Heading--xxxl":"_Heading--xxxl_97eh4_18","Heading--xxl":"_Heading--xxl_97eh4_22","Heading--xl":"_Heading--xl_97eh4_26","Heading--l":"_Heading--l_97eh4_30","Heading--m":"_Heading--m_97eh4_34","Heading--s":"_Heading--s_97eh4_38","Heading--xs":"_Heading--xs_97eh4_42"},b2=re("Heading",_2),Ka=({children:e,rank:t,size:r="m"})=>{const n=t?`h${t}`:"span";return u.jsx(n,{className:b2({[r]:!0}),children:e})};z();var Bi=re("ExternalInput",Cg),Re=re("ExternalInputModal",Cg),y2=({count:e})=>{const t=J("field-external-result-singular",{count:e}),r=J("field-external-result-plural",{count:e});return u.jsx("span",{className:Re("footer"),children:e===1?t:r})},ws={},x2=({field:e,onChange:t,value:r=null,name:n,id:o,readOnly:i})=>{var a;const{mapProp:s=F=>F,mapRow:l=F=>F,filterFields:c}=e||{},{enabled:d}=(a=e.cache)!=null?a:{enabled:!0},[p,f]=v.useState([]),[g,h]=v.useState(!1),[_,y]=v.useState(!0),S=!!c,[I,m]=v.useState(e.initialFilters||{}),[b,E]=v.useState(S),x=v.useMemo(()=>p.map(l),[p]),A=v.useMemo(()=>{const F=new Set;for(const H of x)for(const q of Object.keys(H))(typeof H[q]=="string"||typeof H[q]=="number"||v.isValidElement(H[q]))&&F.add(q);return Array.from(F)},[x]),[w,j]=v.useState(e.initialQuery||""),k=v.useCallback((F,H)=>Oe(null,null,function*(){y(!0);const q=`${o}-${F}-${JSON.stringify(H)}`;let G;d&&ws[q]?G=ws[q]:G=yield e.fetchList({query:F,filters:H}),G&&(f(G),y(!1),d&&(ws[q]=G))}),[o,e]),P=v.useCallback(F=>e.renderFooter?e.renderFooter(F):u.jsx(y2,{count:F.items.length}),[e.renderFooter]);v.useEffect(()=>{k(w,I)},[]);const M=J("field-external-item"),R=J("field-external-search"),$=J("field-external-togglefilters"),N=J("field-external-selectdata");return u.jsxs("div",{className:Bi({dataSelected:!!r,modalVisible:g,readOnly:i}),id:o,children:[u.jsxs("div",{className:Bi("actions"),children:[u.jsx("button",{type:"button",onClick:()=>h(!0),className:Bi("button"),disabled:i,children:r?e.getItemSummary?e.getItemSummary(r):M:u.jsxs(u.Fragment,{children:[u.jsx(cf,{size:"16"}),u.jsx("span",{children:e.placeholder})]})}),r&&u.jsx("button",{type:"button",className:Bi("detachButton"),onClick:()=>{t(null)},disabled:i,children:u.jsx(ey,{size:16})})]}),u.jsx(m2,{onClose:()=>h(!1),isOpen:g,children:u.jsxs("form",{className:Re({isLoading:_,loaded:!_,hasData:x.length>0,filtersToggled:b}),onSubmit:F=>{F.preventDefault(),F.stopPropagation(),k(w,I)},children:[u.jsx("div",{className:Re("masthead"),children:e.showSearch?u.jsxs("div",{className:Re("searchForm"),children:[u.jsxs("label",{className:Re("search"),children:[u.jsx("span",{className:Re("searchIconText"),children:R}),u.jsx("div",{className:Re("searchIcon"),children:u.jsx(dy,{size:"18"})}),u.jsx("input",{className:Re("searchInput"),name:"q",type:"search",placeholder:e.placeholder,onChange:F=>{j(F.currentTarget.value)},autoComplete:"off",value:w})]}),u.jsxs("div",{className:Re("searchActions"),children:[u.jsx(zl,{type:"submit",loading:_,fullWidth:!0,children:R}),S&&u.jsx("div",{className:Re("searchActionIcon"),children:u.jsx(nt,{type:"button",title:$,onClick:F=>{F.preventDefault(),F.stopPropagation(),E(!b)},children:u.jsx(py,{size:20})})})]})]}):u.jsx(Ka,{rank:"2",size:"xs",children:e.placeholder||N})}),u.jsxs("div",{className:Re("grid"),children:[S&&u.jsx("div",{className:Re("filters"),children:S&&Object.keys(c).map(F=>{const H=c[F];return u.jsx("div",{className:Re("field"),children:u.jsx(iu,{label:H.label||F,children:u.jsx(D2,{field:H,id:`external_field_${F}_filter`,value:I[F],onChange:q=>{m(G=>{const Z=B(D({},G),{[F]:q});return k(w,Z),Z})}})})},F)})}),u.jsxs("div",{className:Re("tableWrapper"),children:[u.jsxs("table",{className:Re("table"),children:[u.jsx("thead",{className:Re("thead"),children:u.jsx("tr",{className:Re("tr"),children:A.map(F=>u.jsx("th",{className:Re("th"),style:{textAlign:"left"},children:F},F))})}),u.jsx("tbody",{className:Re("tbody"),children:x.map((F,H)=>u.jsx("tr",{style:{whiteSpace:"nowrap"},className:Re("tr"),onClick:()=>{t(s(p[H])),h(!1)},children:A.map(q=>u.jsx("td",{className:Re("td"),children:F[q]},q))},H))})]}),u.jsx("div",{className:Re("loadingBanner"),children:u.jsx(cn,{size:24})})]})]}),u.jsx("div",{className:Re("footerContainer"),children:u.jsx(P,{items:x})})]})})]})},k2=({field:e,onChange:t,id:r,name:n=r,label:o,labelIcon:i,Label:a,readOnly:s})=>{var l,c,d;const p=lo(n),f=e,g=e,h=J("field-external-selectdata");return v.useEffect(()=>{g.adaptor&&console.error("Warning: The `adaptor` API is deprecated. Please use updated APIs on the `external` field instead. This will be a breaking change in a future release.")},[]),e.type!=="external"?null:u.jsx(a,{label:o||n,icon:i||u.jsx(cf,{size:16}),el:"div",children:u.jsx(x2,{name:n,field:B(D({},f),{placeholder:(l=g.adaptor)!=null&&l.name?`Select from ${g.adaptor.name}`:f.placeholder||h,mapProp:((c=g.adaptor)==null?void 0:c.mapProp)||f.mapProp,mapRow:f.mapRow,fetchList:(d=g.adaptor)!=null&&d.fetchList?()=>Oe(null,null,function*(){return yield g.adaptor.fetchList(g.adaptorParams)}):f.fetchList}),onChange:t,value:p,id:r,readOnly:s})})};z();var $i=re("Input",Br),w2=({field:e,onChange:t,readOnly:r,id:n,name:o=n,label:i,labelIcon:a,Label:s})=>{const l=lo(o);return e.type!=="radio"||!e.options?null:u.jsx(s,{icon:a||u.jsx(Rb,{size:16}),label:i||o,readOnly:r,el:"div",children:u.jsx("div",{className:$i("radioGroupItems"),id:n,children:e.options.map(c=>{var d;return u.jsxs("label",{className:$i("radio"),children:[u.jsx("input",{type:"radio",className:$i("radioInput"),value:JSON.stringify({value:c.value}),name:o,onChange:p=>{t(JSON.parse(p.target.value).value)},disabled:r,checked:l===c.value}),u.jsx("div",{className:$i("radioInner"),children:c.label||((d=c.value)==null?void 0:d.toString())})]},c.label+c.value)})})})};z();var Ss=re("Input",Br),S2=({field:e,onChange:t,label:r,labelIcon:n,Label:o,id:i,name:a=i,readOnly:s})=>{const l=lo(a);return e.type!=="select"||!e.options?null:u.jsx(o,{label:r||a,icon:n||u.jsx(Bn,{size:16}),readOnly:s,children:u.jsxs("div",{className:Ss("select"),children:[u.jsx("select",{id:i,title:r||a,className:Ss("input"),disabled:s,onChange:c=>{t(JSON.parse(c.target.value).value)},value:JSON.stringify({value:l}),children:e.options.map(c=>u.jsx("option",{label:c.label,value:JSON.stringify({value:c.value})},c.label+JSON.stringify(c.value)))}),u.jsx(Bn,{size:18,className:Ss("selectIcon")})]})})};z();var I2=re("Input",Br),z2=({field:e,onChange:t,readOnly:r,id:n,name:o=n,label:i,labelIcon:a,Label:s})=>{const[l,c]=fu(o,t,{fallback:""});return u.jsx(s,{label:i||o,icon:a||u.jsx(Da,{size:16}),readOnly:r,children:u.jsx("textarea",{id:n,className:I2("input"),autoComplete:"off",name:o,value:l,onChange:d=>c(d.currentTarget.value),readOnly:r,tabIndex:r?-1:void 0,rows:5,placeholder:e.type==="textarea"?e.placeholder:void 0})})};z();z();var hu=v.memo(e=>{var t;return u.jsx(Cf,B(D({},e),{editor:null,menu:u.jsx(Ef,{field:e.field,editor:null,editorState:null,readOnly:(t=e.readOnly)!=null?t:!1}),children:u.jsx("div",{className:"rich-text",dangerouslySetInnerHTML:{__html:e.content},contentEditable:!0})}))});hu.displayName="EditorFallback";var E2=v.lazy(()=>gr(()=>import("./Editor-4RMHJRBF-EIrwk_XT.js"),__vite__mapDeps([13,12,4,5,2,3,1,6,7])).then(e=>({default:e.Editor}))),C2=({onChange:e,readOnly:t=!1,id:r,name:n=r,label:o,labelIcon:i,Label:a,field:s})=>{const l=lo(n),c={onChange:e,content:l,readOnly:t,field:s,id:r,name:n};return u.jsx(u.Fragment,{children:u.jsx(a,{label:o||n,icon:i||u.jsx(Da,{size:16}),readOnly:t,el:"div",children:u.jsx(v.Suspense,{fallback:u.jsx(hu,D({},c)),children:u.jsx(E2,D({},c))})})})};z();z();var vu=(e,t)=>{var r;return e.type==="object"&&!!e.collapsible&&!(t!=null&&t.object)&&Object.values((r=e.objectFields)!=null?r:{}).some(n=>so(t,n))},j2=({field:e,onChange:t,id:r,name:n,label:o,labelIcon:i,Label:a,readOnly:s,expanded:l,onToggle:c})=>{var d;const p=n??r,{localName:f=p}=pu(),g=Ga(),h=W(m=>m.permissions.getPermissions({item:m.selectedItem}).edit),_=W(m=>m.overrides.fieldTypes),y=()=>{var m;return(m=Ya(g.getState(),p))!=null?m:{}};if(e.type!=="object"||!e.objectFields)return null;const S=Object.keys(e.objectFields).filter(m=>so(_,e.objectFields[m])),I={label:o||n,icon:i||u.jsx(Bb,{size:16}),readOnly:s};return S.length===0?u.jsx(a,B(D({},I),{el:"div"})):u.jsx(Uw,B(D({},I),{Label:a,variant:(d=e.variant)!=null?d:"card",collapsible:e.collapsible,expanded:l,onToggle:c,children:S.map(m=>{const b=e.objectFields[m],E=`${f}.${m}`;return u.jsx(bg,{collapsible:vu(b,_),children:u.jsx(Eg,{id:`${r}_${m}`,name:p,subName:m,localName:f,field:b,forceReadOnly:!h,onChange:(x,A,w)=>{const j=y();j[w]!==x&&t(B(D({},j),{[w]:x}),A)}})},E)})}))},A2=re("Input",Br),P2=re("InputWrapper",Br),qt={array:p2,external:k2,object:j2,select:S2,textarea:z2,radio:w2,checkbox:f2,text:Qd,number:Qd,richtext:C2};function jg(e){var t,r,n;const o=W(M=>M.dispatch),i=W(M=>M.overrides),a=W(Je(M=>{var R;return(R=M.selectedItem)==null?void 0:R.readOnly})),s=v.useContext(Ea),{id:l,Label:c=El}=e,d=e.field,p=d.label,f=d.labelIcon,g=ao(),h=l||g,_=v.useMemo(()=>{var M,R,$,N,F,H,q,G,Z,ae,fe;return B(D({},i.fieldTypes),{custom:(M=i.fieldTypes)==null?void 0:M.custom,array:((R=i.fieldTypes)==null?void 0:R.array)||qt.array,external:(($=i.fieldTypes)==null?void 0:$.external)||qt.external,object:((N=i.fieldTypes)==null?void 0:N.object)||qt.object,select:((F=i.fieldTypes)==null?void 0:F.select)||qt.select,textarea:((H=i.fieldTypes)==null?void 0:H.textarea)||qt.textarea,radio:((q=i.fieldTypes)==null?void 0:q.radio)||qt.radio,checkbox:((G=i.fieldTypes)==null?void 0:G.checkbox)||qt.checkbox,text:((Z=i.fieldTypes)==null?void 0:Z.text)||qt.text,number:((ae=i.fieldTypes)==null?void 0:ae.number)||qt.number,richtext:((fe=i.fieldTypes)==null?void 0:fe.richtext)||qt.richtext})},[i]),y=d.type==="custom"||!!((t=i.fieldTypes)!=null&&t[d.type]),S=(r=e.name)!=null?r:h,I=Ga(),m=v.useMemo(()=>y?(M,R)=>{var $;($=e.onChange)==null||$.call(e,M,R),I.setState(Ua(I.getState(),S,M))}:e.onChange,[y,e.onChange,S,I]),[b,E]=fu(S,m,{tracked:y}),x=v.useMemo(()=>B(D({},e),{field:d,label:p,labelIcon:f,Label:c,id:h,value:b,onChange:E}),[e,d,p,f,c,h,b,E]),A=v.useCallback(M=>{x.name&&(M.target.nodeName==="INPUT"||M.target.nodeName==="TEXTAREA")&&(M.stopPropagation(),o({type:"setUi",ui:{field:{focus:x.name}}}))},[x.name]),w=v.useCallback(M=>{"name"in M.target&&o({type:"setUi",ui:{field:{focus:null}}})},[]);let j=v.useMemo(()=>d.type!=="custom"&&d.type!=="slot"?qt[d.type]:M=>null,[d.type]);const k=d.type==="custom"?d.key:void 0;let P=v.useMemo(()=>{if(d.type==="custom"&&!_[d.type])return d.render?d.render:null;if(d.type!=="slot")return _[d.type]},[d.type,k,_]);if(!so(i.fieldTypes,d))return null;if(!P)throw new Error(`Field type for ${d.type} did not exist.`);return u.jsx(Ea.Provider,{value:{readOnlyFields:s.readOnlyFields||a||{},localName:(n=s.localName)!=null?n:x.name},children:u.jsx("div",{className:P2(),"data-puck-field-group-collapsible":vu(d,i.fieldTypes)||void 0,onFocus:A,onBlur:w,onClick:M=>{M.stopPropagation()},children:u.jsx(P,B(D({},x),{children:u.jsx(j,D({},x))}))})})}function Ag(e){const t=W(a=>{var s;return`${((s=a.selectedItem)==null?void 0:s.type)||"root"}.${e.name}`}),r=e.field,{expanded:n,toggleExpanded:o}=_g({fieldGroupKey:t,defaultExpanded:r.type==="object"?r.defaultExpanded:void 0}),i=D({},e);return r.type==="object"&&(i.expanded=n,i.onToggle=o),u.jsx(jg,D({},i))}function M2(e){var t=e,{value:r}=t,n=Nt(t,["value"]);const o=v.useMemo(()=>g=>u.jsx("div",B(D({},g),{className:A2({readOnly:n.readOnly})})),[n.readOnly]),i=Ga(),a=n.field,{expanded:s,toggleExpanded:l,unsetExpanded:c}=_g({fieldGroupKey:n.id,defaultExpanded:a.type==="object"?a.defaultExpanded:void 0});v.useEffect(()=>()=>c(),[c,n.id]);const d=v.useCallback(f=>{n.id&&(i.setState({[n.id]:f}),n.onChange(f))},[i,n.onChange,n.id]);v.useEffect(()=>{n.id&&i.setState({[n.id]:r})},[n.id,r,i]);const p=B(D({},n),{onChange:d,Label:o});return n.field.type==="object"&&(p.expanded=s,p.onToggle=l),u.jsx(jg,D({},p))}function D2(e){const t=ao();return e.field.type==="slot"?null:u.jsx(xi.Provider,{value:{[t]:e.value},children:u.jsx(M2,B(D({},e),{id:t}))})}z();z();var tp=(e,t)=>!!(e.compareDocumentPosition(t)&Node.DOCUMENT_POSITION_FOLLOWING),T2=(e,t)=>e.every((n,o)=>o===0||tp(t(e[o-1]),t(n)))?e:[...e].sort((n,o)=>tp(t(n),t(o))?-1:1),Is=T2;z();var O2=(e,t)=>{var r,n,o;return e instanceof((o=(n=(r=e.ownerDocument)==null?void 0:r.defaultView)==null?void 0:n.Element)!=null?o:Element)&&(e.matches(`[${t}]`)||!!e.querySelector(`[${t}]`))},L2=O2;z();var Pg={"Tabs-list":"_Tabs-list_x7mqh_1","Tabs-tab":"_Tabs-tab_x7mqh_14","Tabs-tab--selected":"_Tabs-tab--selected_x7mqh_32"},R2=re("Tabs",Pg),F2=re("Tabs-tab",Pg),N2=v.createContext(null),B2=({value:e,onChange:t,children:r})=>{var n;const o=ao(),[i,a]=v.useState([]),s=v.useRef([]),l=v.useRef(null),c=v.useCallback(b=>(s.current=[...s.current,b],a(E=>Is([...E,b],x=>x.marker)),()=>{s.current=s.current.filter(E=>E!==b),a(E=>E.filter(x=>x!==b))}),[]),d=i.length>1;v.useLayoutEffect(()=>{if(!d||!l.current)return;const b=new MutationObserver(E=>{E.some(x=>Array.from(x.addedNodes).some(A=>L2(A,"data-puck-tab-marker")))&&an.flushSync(()=>a(x=>Is(x,A=>A.marker)))});return b.observe(l.current,{childList:!0,subtree:!0}),()=>b.disconnect()},[d]);const p=i.findIndex(b=>b.value===e),f=Math.max(p,0),g=(n=i[f])==null?void 0:n.value;v.useLayoutEffect(()=>{const b=s.current;if(b.length===0||b.some(x=>x.value===e))return;const E=Is(b,x=>x.marker)[0];t(E.value,{reason:"missing"})},[i,e,t]),v.useEffect(()=>{const b=i.map(E=>E.value);new Set(b).size!==b.length&&console.warn("Each `FieldTab` needs a unique `value`, which defaults to its `label`")},[i]);const h=b=>t(b,{reason:"selected"}),_=b=>{var E;const x=i.length,A={ArrowRight:(f+1)%x,ArrowLeft:(f-1+x)%x,Home:0,End:x-1}[b.key];A!==void 0&&(b.preventDefault(),h(i[A].value),(E=b.currentTarget.querySelectorAll('[role="tab"]')[A])==null||E.focus())},y=v.useMemo(()=>({selected:g,register:c}),[g,c]),S=i.length>0,I=`${o}-panel`,m=b=>`${o}-tab-${b}`;return u.jsxs(N2.Provider,{value:y,children:[S&&u.jsx("div",{role:"tablist","data-puck-tablist":!0,className:R2("list"),onKeyDown:_,children:i.map((b,E)=>{const x=E===f;return u.jsx("button",{id:m(E),type:"button",role:"tab","aria-selected":x,"aria-controls":I,tabIndex:x?0:-1,className:F2({selected:x}),onClick:()=>h(b.value),children:b.label},b.value)})}),u.jsx("div",{ref:l,id:I,role:S?"tabpanel":void 0,"aria-labelledby":S?m(f):void 0,"data-puck-tabpanel":!0,children:r})]})};z();z();z();z();function rp(e){let t={x:0,y:0},r=e;for(;r&&r!==document.documentElement;){const n=r.parentElement;n&&(t.x+=n.scrollLeft,t.y+=n.scrollTop),r=n}return t}z();var Mg=(e,t=[])=>{const r=Ae();return v.useCallback(()=>{let n=()=>{};const o=a=>{a?e(!1):(setTimeout(()=>{e(!0)},0),n&&n())},i=r.getState().state.ui.isDragging;return o(i),i&&(n=r.subscribe(a=>a.state.ui.isDragging,a=>{o(a)})),n},[r,...t])};z();var $2=e=>{let t=e;for(;t&&t!==document.documentElement;){if(getComputedStyle(t).position==="fixed")return!0;t=t.parentElement}return!1},H2=$2;z();function q2(e,t){typeof e=="function"?e(t):e&&typeof e=="object"&&"current"in e&&(e.current=t)}function jl(e,t){e.forEach(r=>{q2(r,t)})}z();var co=v.createContext(null),Xe=v.createContext(Nr(()=>({zoneDepthIndex:{},nextZoneDepthIndex:{},areaDepthIndex:{},nextAreaDepthIndex:{},draggedItem:null,previewIndex:{},enabledIndex:{},hoveringComponent:null,draggingFromHandle:!1,staticDrag:!1,registerRootVirtualizer:()=>{},unregisterRootVirtualizer:()=>{},scrollToComponent:()=>!1}))),W2=({children:e,store:t})=>u.jsx(Xe.Provider,{value:t,children:e}),ai=({children:e,value:t})=>{const r=W(i=>i.dispatch),n=v.useCallback(i=>{r({type:"registerZone",zone:i})},[r]),o=v.useMemo(()=>D({registerZone:n},t),[t]);return u.jsx(u.Fragment,{children:o&&u.jsx(co.Provider,{value:o,children:e})})};z();z();z();var xt=()=>{if(typeof window>"u")return;let e=document.querySelector("#preview-frame");return(e==null?void 0:e.tagName)==="IFRAME"?e.contentDocument||document:(e==null?void 0:e.ownerDocument)||document};z();z();var Dg=e=>typeof CSS<"u"&&typeof CSS.escape=="function"?CSS.escape(e):e,Gn=e=>`[data-puck-component="${Dg(e)}"]`,si=e=>`[data-puck-dropzone="${Dg(e)}"]`,Al="data-puck-drag-handle",V2=`[${Al}]`,gu={duration:250,easing:"ease"},Z2=10,mu=e=>{var t,r;return(r=(t=e.defaultView)==null?void 0:t.matchMedia("(prefers-reduced-motion: reduce)").matches)!=null?r:!1},Tg=(e,{zones:t,itemId:r,targetZone:n,getExpectedOrder:o,initialExpectedOrder:i=[]},a)=>{const s=new Set(i);let l=0;const c=()=>{var d;const p=e.querySelector(si(n)),f=o(),g=r??f.find(b=>!s.has(b)),h=g&&(d=p==null?void 0:p.querySelector(`:scope > ${Gn(g)}:not([data-dnd-dragging]):not([data-dnd-placeholder])`))!=null?d:null,_=p?Array.from(p.querySelectorAll(":scope > [data-puck-component]:not([data-dnd-dragging]):not([data-dnd-placeholder])")).map(b=>b.getAttribute("data-puck-component")):[],y=new Set(_),S=f.filter(b=>y.has(b)),I=_.length===S.length&&_.every((b,E)=>b===S[E]),m=t.every(b=>b===n||!g||!e.querySelector(`${si(b)} > ${Gn(g)}`));if((!h||!I||!m)&&l<Z2){l++,requestAnimationFrame(c);return}a(h)};requestAnimationFrame(c)},U2=(e,t)=>{var r,n;const o={x:0,y:0,scaleX:1,scaleY:1};let i=(r=e.ownerDocument.defaultView)==null?void 0:r.frameElement;for(;i&&i!==t;){const a=i.getBoundingClientRect(),s=i.offsetWidth?a.width/i.offsetWidth:1,l=i.offsetHeight?a.height/i.offsetHeight:1;o.x+=a.left,o.y+=a.top,o.scaleX*=s,o.scaleY*=l,i=(n=i.ownerDocument.defaultView)==null?void 0:n.frameElement}return o},G2=(e,t)=>{var r,n;const o=e.getBoundingClientRect();if(e.ownerDocument===t)return o;const i=U2(e,(n=(r=t.defaultView)==null?void 0:r.frameElement)!=null?n:null);return{left:o.left*i.scaleX+i.x,top:o.top*i.scaleY+i.y,width:o.width*i.scaleX,height:o.height*i.scaleY}},Y2=({element:e,feedbackElement:t,placeholder:r,translate:n})=>{var o;if(mu(t.ownerDocument))return;const i=r??e,s={frameTransform:t.ownerDocument===i.ownerDocument?null:void 0},l=new Ft(t,s),c=new Ft(i,s),d=(o=Vn(Kt(t).translate))!=null?o:n,p={x:d.x-(l.center.x-c.center.x),y:d.y-(l.center.y-c.center.y)};return t.setAttribute("data-dnd-dropping",""),t.animate({translate:[`${d.x}px ${d.y}px 0`,`${p.x}px ${p.y}px 0`]},gu).finished.catch(()=>{}).then(()=>{t.removeAttribute("data-dnd-dropping")})},K2=({feedbackElement:e,itemId:t,targetZone:r,getExpectedOrder:n})=>{var o;const i=e.ownerDocument,a=(o=xt())!=null?o:i;if(mu(i))return;const s=e.getBoundingClientRect(),l=n(),c=e.cloneNode(!0);c.removeAttribute("id"),c.removeAttribute("popover"),c.removeAttribute("data-puck-component"),c.removeAttribute("data-puck-dnd"),c.removeAttribute("data-dnd-dragging"),c.setAttribute("inert","true"),Object.assign(c.style,{position:"fixed",left:`${s.left}px`,top:`${s.top}px`,width:`${s.width}px`,height:`${s.height}px`,margin:"0",overflow:"hidden",pointerEvents:"none",transform:"none",transition:"none",translate:"none",zIndex:"2147483647"});const d=a.createElement("style");d.textContent=`
    ${t?`${Gn(t)} { visibility: hidden !important; }`:""}
    [data-puck-overlay] { opacity: 0 !important; }
  `,a.head.appendChild(d),i.body.appendChild(c);const p=()=>{c.remove(),d.remove()};Tg(a,{zones:[r],itemId:t,targetZone:r,getExpectedOrder:n,initialExpectedOrder:l},f=>{if(!f){p();return}const g=f.getAttribute("data-puck-component");!t&&g&&(d.textContent+=`
          ${Gn(g)} { visibility: hidden !important; }
        `);const h=G2(f,i);c.animate({left:[`${s.left}px`,`${h.left}px`],top:[`${s.top}px`,`${h.top}px`],width:[`${s.width}px`,`${h.width}px`],height:[`${s.height}px`,`${h.height}px`]},B(D({},gu),{fill:"forwards"})).finished.catch(()=>{}).then(p)})},X2=(e,t)=>{var r,n,o;const i=(r=e.source.manager)==null?void 0:r.dragOperation;if(!(((n=i==null?void 0:i.canceled)!=null?n:!1)||((o=i==null?void 0:i.target)==null?void 0:o.type)==="void")&&t){K2(B(D({},t),{feedbackElement:e.feedbackElement}));return}return Y2(e)};z();var Ca=(e,t)=>{var r,n;return(n=(r=e.indexes.zones[t])==null?void 0:r.contentIds)!=null?n:[]},Og=(e,t)=>{const r=Ae();return v.useCallback(n=>{var o;const i=Object.values((o=e.getState().previewIndex)!=null?o:{}),a=t?i.find(l=>(l==null?void 0:l.props.id)===t&&!l.ghost):i.find(l=>(l==null?void 0:l.type)==="insert"),s=t?(a==null?void 0:a.linePlaceholder)||(a==null?void 0:a.type)==="insert":!!a;return X2(n,a&&s?{itemId:a.type==="move"?t:void 0,targetZone:a.zone,getExpectedOrder:()=>Ca(r.getState().state,a.zone)}:void 0)},[r,e,t])};z();z();var J2=({componentRef:e,getComponentStyle:t,draggingFromHandle:r})=>{const n=v.useRef(null),o=v.useRef(null),i=v.useCallback(a=>{var s;(s=o.current)==null||s.removeAttribute(Al),o.current=a,a==null||a.setAttribute(Al,"")},[]);return v.useEffect(()=>{if(!r)return;const a=e==null?void 0:e.current,s=a==null?void 0:a.ownerDocument.defaultView;if(!a||!s)return;const l=()=>{const d=n.current;if(a.hasAttribute("data-dnd-dragging")&&d){const p=a.getBoundingClientRect();Object.assign(d.style,{left:`${p.left}px`,top:`${p.top}px`,height:`${p.height}px`,width:`${p.width}px`,position:"fixed"}),ei(d)&&(d.setAttribute("popover","manual"),rn(d))}},c=new s.MutationObserver(()=>{l()});return c.observe(a,{attributes:!0,attributeFilter:["style","data-dnd-dropping"]}),l(),()=>{var d;c.disconnect();const p=n.current,f=t();p&&(Yk(p),p.removeAttribute("popover")),p&&f&&(Object.assign(p.style,f),p.style.position=(d=f.position)!=null?d:"")}},[t,r,e.current]),{handleRef:o,assignHandleRef:i,overlayRef:n}},Q2=J2;z();var eS=()=>{const e=W(n=>n.status),t=v.useRef(!1);return v.useEffect(()=>{const n=xt();if(!n)return;const o=s=>{var l;const c=s.target;t.current=!!((l=c==null?void 0:c.closest)!=null&&l.call(c,V2))},i=()=>{t.current=!1},a={capture:!0};return n.addEventListener("pointerdown",o,a),n.addEventListener("pointerup",i,a),n.addEventListener("pointercancel",i,a),()=>{n.removeEventListener("pointerdown",o,a),n.removeEventListener("pointerup",i,a),n.removeEventListener("pointercancel",i,a)}},[e]),{getIsDraggingFromHandle:v.useCallback(()=>t.current,[])}};z();var tS={DraggableComponent:"_DraggableComponent_ckmoo_1","DraggableComponent-overlayWrapper":"_DraggableComponent-overlayWrapper_ckmoo_19","DraggableComponent-overlay":"_DraggableComponent-overlay_ckmoo_19","DraggableComponent-loadingOverlay":"_DraggableComponent-loadingOverlay_ckmoo_51","DraggableComponent--hover":"_DraggableComponent--hover_ckmoo_67","DraggableComponent--isSelected":"_DraggableComponent--isSelected_ckmoo_85","DraggableComponent-actionsOverlay":"_DraggableComponent-actionsOverlay_ckmoo_102","DraggableComponent-actions":"_DraggableComponent-actions_ckmoo_102","DraggableComponent-actionsAction":"_DraggableComponent-actionsAction_ckmoo_124"},wr=re("DraggableComponent",tS),rS=100,Lg=8,nS=Lg*6.5,oS=-44,np=Lg,iS=({label:e,children:t,parentAction:r,dragHandle:n})=>u.jsxs(lt,{children:[u.jsxs(lt.Group,{children:[r,e&&u.jsx(lt.Label,{label:e})]}),u.jsx(lt.Group,{children:t}),n&&u.jsx(lt.Group,{children:n})]}),aS=({children:e})=>u.jsx(u.Fragment,{children:e}),sS=({children:e,depth:t,componentType:r,id:n,index:o,zoneCompound:i,isLoading:a=!1,isSelected:s=!1,debug:l,label:c,autoDragAxis:d,userDragAxis:p,inDroppableZone:f=!0,itemRef:g})=>{const h=W(O=>{var Y;return((Y=O.selectedItem)==null?void 0:Y.props.id)===n?O.zoomConfig.zoom:1}),_=W(O=>O._experimentalFullScreenCanvas),y=W(O=>O.overrides),S=W(O=>{var Y,Q;return(Q=(Y=O.dnd)==null?void 0:Y.enableDragHandle)!=null?Q:!1}),I=W(O=>O.dispatch),m=W(O=>O.iframe),b=v.useRef(0),E=v.useContext(co),[x,A]=v.useState({}),w=v.useCallback((O,Y)=>{var Q;(Q=E==null?void 0:E.registerLocalZone)==null||Q.call(E,O,Y),A(ue=>B(D({},ue),{[O]:Y}))},[A]),j=v.useCallback(O=>{var Y;(Y=E==null?void 0:E.unregisterLocalZone)==null||Y.call(E,O),A(Q=>{const ue=D({},Q);return delete ue[O],ue})},[A]),k=Object.values(x).filter(Boolean).length>0,P=W(Je(O=>{var Y;return(Y=O.state.indexes.nodes[n])==null?void 0:Y.path})),M=W(Je(O=>{const Y=ut({index:o,zone:i},O.state);return O.permissions.getPermissions({item:Y})})),R=v.useContext(Xe),$=Ae(),[N,F]=v.useState(p||d),H=v.useMemo(()=>cu(N,.05,()=>R.getState().staticDrag||R.getState().draggingFromHandle),[N,R]),q=v.useRef(null),G=v.useCallback(()=>{var O,Y;if(!q.current)return;const Q=q.current,ue=Q.getBoundingClientRect(),ye=m.enabled?null:Q.closest("[data-puck-preview]"),Ue=H2(Q),me=ye==null?void 0:ye.getBoundingClientRect(),pt=ye?rp(ye):{x:0,y:0},Me=Ue?{x:0,y:0}:rp(Q),ke=Ue?{x:0,y:0}:{x:Me.x-pt.x-((O=me==null?void 0:me.left)!=null?O:0),y:Me.y-pt.y-((Y=me==null?void 0:me.top)!=null?Y:0)};return{left:`${ue.left+ke.x}px`,top:`${ue.top+ke.y}px`,height:`${ue.height}px`,width:`${ue.width}px`,position:Ue?"fixed":void 0}},[m.enabled]),Z=Og(R,n),ae=Gt(Xe,O=>{var Y;return O.draggingFromHandle&&((Y=O.draggedItem)==null?void 0:Y.id)===n}),{handleRef:fe,assignHandleRef:pe,overlayRef:_e}=Q2({componentRef:q,getComponentStyle:G,draggingFromHandle:ae}),{ref:ne,isDragging:se,sortable:de}=nu({id:n,index:o,handle:fe,group:i,type:"component",data:{areaId:E==null?void 0:E.areaId,zone:i,index:o,componentType:r,containsActiveZone:k,depth:t,path:P||[],inDroppableZone:f},collisionPriority:t,collisionDetector:H,transition:{duration:200,easing:"cubic-bezier(0.2, 0, 0, 1)"},plugins:O=>[...O,gi.configure({feedback:"clone",dropAnimation:Z})]}),K=v.useCallback(O=>{ne(O),q.current!==O&&(q.current=O,C(Y=>Y+1),g&&jl([g],O))},[g,ne]);v.useEffect(()=>{const O=R.getState().enabledIndex[i];de.droppable.disabled=!O,de.draggable.disabled=!M.drag;const Y=R.subscribe(Q=>{de.droppable.disabled=!Q.enabledIndex[i]});return q.current&&!M.drag?(q.current.setAttribute("data-puck-disabled",""),()=>{var Q;(Q=q.current)==null||Q.removeAttribute("data-puck-disabled"),Y()}):Y},[M.drag,i]);const[,C]=v.useState(0),[T,L]=v.useState();v.useEffect(()=>{var O,Y,Q;L(m.enabled?(O=q.current)==null?void 0:O.ownerDocument.body:(Q=(Y=q.current)==null?void 0:Y.closest("[data-puck-preview]"))!=null?Q:document.body)},[m.enabled]);const[V,U]=v.useState(),X=v.useRef(null),le=v.useRef(null),ce=v.useCallback(()=>{U(G()),g&&jl([g],q.current)},[G,g]),be=v.useCallback(()=>{le.current==null&&(le.current=requestAnimationFrame(()=>{le.current=null,ce()}))},[ce]);v.useEffect(()=>()=>{le.current!=null&&(cancelAnimationFrame(le.current),le.current=null)},[]),v.useEffect(()=>{if(q.current){const O=new ResizeObserver(()=>{be()});return O.observe(q.current),()=>{O.disconnect()}}},[be,g]);const Fe=W(O=>O.nodes.registerNode),Te=W(O=>O.nodes.unregisterNode),te=v.useCallback(()=>{_t(!1)},[]),oe=v.useCallback(()=>{_t(!0)},[]),ee=v.useRef({sync:()=>null,hideOverlay:()=>null,showOverlay:()=>null});v.useLayoutEffect(()=>{ee.current.sync=ce,ee.current.hideOverlay=te,ee.current.showOverlay=oe},[te,oe,ce]),v.useEffect(()=>(Fe(n,ee.current),()=>{Te(n)}),[n,Fe,Te]);const ze=v.useMemo(()=>y.actionBar||iS,[y.actionBar]),it=v.useMemo(()=>y.componentOverlay||aS,[y.componentOverlay]),jt=v.useCallback(O=>{if(!!R.getState().draggedItem)return;O.target.closest("[data-puck-overlay-portal]")||O.stopPropagation(),I(_?{type:"setUi",ui:{itemSelector:s?null:{index:o,zone:i}}}:{type:"setUi",ui:{itemSelector:{index:o,zone:i}}})},[o,i,n,s,_]),_r=v.useCallback(()=>{const{nodes:O,zones:Y}=$.getState().state.indexes,Q=O[n],ue=Q!=null&&Q.parentId?O[Q==null?void 0:Q.parentId]:null;if(!ue||!Q.parentId)return;const ye=`${ue.parentId}:${ue.zone}`,Ue=Y[ye].contentIds.indexOf(Q.parentId);I({type:"setUi",ui:{itemSelector:{zone:ye,index:Ue}}})},[E,P]),At=v.useCallback(()=>{I({type:"duplicate",sourceIndex:o,sourceZone:i})},[o,i]),cr=v.useCallback(()=>{I({type:"remove",index:o,zone:i})},[o,i]),[Pt,Xt]=v.useState(!1),Ee=Gt(Xe,O=>O.hoveringComponent===n);v.useEffect(()=>{if(!q.current)return;const O=q.current,Y=ue=>{const ye=!!R.getState().draggedItem;Xt(ye?!!se:!0),ue.stopPropagation()},Q=ue=>{ue.stopPropagation(),Xt(!1)};return O.setAttribute("data-puck-component",n),O.setAttribute("data-puck-dnd",n),O.style.position="relative",O.addEventListener("click",jt),O.addEventListener("mouseover",Y),O.addEventListener("mouseout",Q),()=>{O.removeAttribute("data-puck-component"),O.removeAttribute("data-puck-dnd"),O.removeEventListener("click",jt),O.removeEventListener("mouseover",Y),O.removeEventListener("mouseout",Q)}},[q.current,jt,k,i,n,se,f]);const[br,_t]=v.useState(!1),[bt,Jt]=v.useState(!0),[wi,yr]=v.useTransition();v.useEffect(()=>{yr(()=>{Pt||Ee||s?(be(),_t(!0),Qt(!1)):_t(!1)})},[Pt,Ee,s,m]);const[ur,Qt]=v.useState(!1),dt=Mg(O=>{O?yr(()=>{ce(),Jt(!0)}):Jt(!1)});v.useEffect(()=>{se&&Qt(!0)},[se]),v.useEffect(()=>{if(ur)return dt()},[ur,dt]),v.useEffect(()=>{if(!bt||!(s||se))return;const O=q.current;if(!O)return;const Y=O.ownerDocument,Q=Y.defaultView;if(!Q)return;b.current=0,be();const ue=()=>be(),ye=()=>be();Y.addEventListener("scroll",ue,!0),Q.addEventListener("resize",ye);let Ue=0;const me=pt=>{if(pt-b.current>=rS){b.current=pt;const Me=q.current;if(Me){const ke=Me.getBoundingClientRect(),Qe=X.current;(!Qe||Math.abs(ke.x-Qe.x)>.5||Math.abs(ke.y-Qe.y)>.5||Math.abs(ke.width-Qe.width)>.5||Math.abs(ke.height-Qe.height)>.5)&&(X.current=ke,be())}}Ue=requestAnimationFrame(me)};return Ue=requestAnimationFrame(me),()=>{Y.removeEventListener("scroll",ue,!0),Q.removeEventListener("resize",ye),cancelAnimationFrame(Ue)}},[bt,s,se,be]);const xe=v.useCallback(O=>{if(O&&O.ownerDocument.defaultView){const Q=O.getBoundingClientRect(),ye=Q.x<0,me=Q.y<0;ye&&(O.style.transformOrigin="left top",O.style.left="0px"),me&&(O.style.top="12px",ye||(O.style.transformOrigin="right top"))}},[h]),Pe=v.useRef(null);v.useEffect(()=>{xe(Pe.current)},[Pe.current,xe]),v.useEffect(()=>{if(p){F(p);return}if(q.current){const O=window.getComputedStyle(q.current);if(O.display==="inline"||O.display==="inline-block"){F("x");return}}F(d)},[q,p,d]);const he=J("action-selectparent"),$e=J("action-drag"),$t=J("action-duplicate"),xr=J("action-delete"),kr=v.useMemo(()=>(E==null?void 0:E.areaId)&&(E==null?void 0:E.areaId)!=="root"&&u.jsx(lt.Action,{onClick:_r,label:he,children:u.jsx(Nb,{size:16})}),[E==null?void 0:E.areaId,he]),vn=v.useMemo(()=>S&&M.drag?u.jsx(lt.DragHandle,{ref:pe,label:$e}):void 0,[S,M.drag,pe,$e]),po=v.useMemo(()=>S&&M.drag?pe:void 0,[S,M.drag,pe]),er=v.useMemo(()=>B(D({},E),{areaId:n,zoneCompound:i,index:o,depth:t+1,registerLocalZone:w,unregisterLocalZone:j}),[E,n,i,o,t,w,j]),Mt=W(O=>{var Y;return((Y=O.currentRichText)==null?void 0:Y.inlineComponentId)===n?O.currentRichText:null}),$r=M.duplicate||M.delete;return u.jsxs(ai,{value:er,children:[(bt&&br||ae)&&an.createPortal(u.jsxs("div",{className:`${wr({isSelected:s||ae,hover:Pt||Ee})} notranslate`,style:D({},V),"data-puck-overlay":!0,translate:"no",ref:_e,children:[!ae&&u.jsxs(u.Fragment,{children:[l,a&&u.jsx("div",{className:wr("loadingOverlay"),children:u.jsx(cn,{})})]}),u.jsx("div",{className:wr("actionsOverlay"),style:{top:nS/h,pointerEvents:ae?"none":void 0},children:u.jsx("div",{className:wr("actions"),style:{transform:`scale(${1/h}`,top:oS/h,right:0,paddingLeft:np,paddingRight:np},ref:Pe,children:u.jsxs(ze,{parentAction:kr,label:c,dragHandle:vn,dragHandleRef:po,children:[Mt&&u.jsxs(u.Fragment,{children:[u.jsx(zx,{editor:Mt.editor,field:Mt.field,inline:!0,readOnly:!1}),$r&&u.jsx(lt.Separator,{})]}),M.duplicate&&u.jsx(lt.Action,{onClick:At,label:$t,children:u.jsx(Gl,{className:wr("actionsAction")})}),M.delete&&u.jsx(lt.Action,{onClick:cr,label:xr,children:u.jsx(Yl,{className:wr("actionsAction")})})]})})}),!ae&&u.jsx("div",{className:wr("overlayWrapper"),children:u.jsx(it,{componentId:n,componentType:r,hover:Pt,isSelected:s,children:u.jsx("div",{className:wr("overlay")})})})]}),T||document.body),e(K)]})};z();var Rg={DropZone:"_DropZone_wc2ks_1","DropZone--hasChildren":"_DropZone--hasChildren_wc2ks_11","DropZone--isAreaSelected":"_DropZone--isAreaSelected_wc2ks_24","DropZone--hoveringOverArea":"_DropZone--hoveringOverArea_wc2ks_25","DropZone--isRootZone":"_DropZone--isRootZone_wc2ks_25","DropZone-item":"_DropZone-item_wc2ks_39","DropZone-linePlaceholder":"_DropZone-linePlaceholder_wc2ks_43","DropZone-hitbox":"_DropZone-hitbox_wc2ks_55","DropZone--isEnabled":"_DropZone--isEnabled_wc2ks_63","DropZone--isAnimating":"_DropZone--isAnimating_wc2ks_74"};z();var Fg=(e,{allow:t,disallow:r})=>{if(!e)return!0;const n=new Set(t),o=new Set(r);return r?(o.has(e)&&n.has(e)&&o.delete(e),!o.has(e)):t?n.has(e):!0};z();z();var Ng={Drawer:"_Drawer_1n90m_1","Drawer-draggable":"_Drawer-draggable_1n90m_8","Drawer-draggableBg":"_Drawer-draggableBg_1n90m_12","DrawerItem-draggable":"_DrawerItem-draggable_1n90m_22","DrawerItem--disabled":"_DrawerItem--disabled_1n90m_38",DrawerItem:"_DrawerItem_1n90m_22","Drawer--isDraggingFrom":"_Drawer--isDraggingFrom_1n90m_48","DrawerItem-name":"_DrawerItem-name_1n90m_72"};z();z();z();function lS(e,t){const r=setTimeout(e,t);return()=>clearTimeout(r)}function cS(e,t){const r=()=>performance.now();let n,o=0;return function(...i){const a=r(),s=this;a-o>=t?(e.apply(s,i),o=a):(n==null||n(),n=lS(()=>{e.apply(s,i),o=r()},t-(a-o)))}}z();var uS=class{constructor(e,t){this.scaleFactor=1,this.frameEl=null,this.frameRect=null;var r;this.target=e,this.original=t,this.frameEl=document.querySelector("iframe#preview-frame"),this.frameEl&&(this.frameRect=this.frameEl.getBoundingClientRect(),this.scaleFactor=this.frameRect.width/(((r=this.frameEl.contentWindow)==null?void 0:r.innerWidth)||1))}get x(){return this.original.x}get y(){return this.original.y}get global(){return document!==this.target.ownerDocument&&this.frameRect?{x:this.x*this.scaleFactor+this.frameRect.left,y:this.y*this.scaleFactor+this.frameRect.top}:this.original}get frame(){return document===this.target.ownerDocument&&this.frameRect?{x:(this.x-this.frameRect.left)/this.scaleFactor,y:(this.y-this.frameRect.top)/this.scaleFactor}:this.original}};z();var dS=typeof PointerEvent<"u"?PointerEvent:Event,Bg=class extends dS{constructor(e,t){super(e,t),this._originalTarget=null,this.originalTarget=t.originalTarget}set originalTarget(e){this._originalTarget=e}get originalTarget(){return this._originalTarget}},pS=e=>e.sort((t,r)=>{const n=t.data,o=r.data;return n.depth>o.depth?1:o.depth>n.depth?-1:0}),fS=e=>{let t=e==null?void 0:e.id;if(!e)return null;if(e.type==="component"){const r=e.data;r.containsActiveZone?t=null:t=r.zone}else if(e.type==="void")return"void";return t},hS=e=>{if(!e)return null;const t=e;return t.nodeType===Node.DOCUMENT_NODE?t.documentElement:t.ownerDocument?e:null},Hi=6,vS=(e,t)=>{const r=[];let n=e.target.ownerDocument.elementsFromPoint(e.x,e.y);const o=n.find(a=>a.getAttribute("data-puck-preview")),i=n.find(a=>a.getAttribute("data-puck-drawer"));if(i&&(n=[i]),o){const a=xt();a&&(n=a.elementsFromPoint(e.frame.x,e.frame.y))}if(n)for(let a=0;a<n.length;a++){const s=n[a],l=s.getAttribute("data-puck-dropzone"),c=s.getAttribute("data-puck-dnd"),d=s.hasAttribute("data-puck-dnd-void");if((l||c)&&!d){const p=s.getBoundingClientRect(),f={left:p.left+Hi,right:p.right-Hi,top:p.top+Hi,bottom:p.bottom-Hi};if(e.frame.x<f.left||e.frame.x>f.right||e.frame.y>f.bottom||e.frame.y<f.top)continue}if(l){const p=t.registry.droppables.get(l);p&&r.push(p)}if(c){const p=t.registry.droppables.get(c);p&&r.push(p)}}return r},gS=(e,t)=>{var r;const n=vS(e,t);if(n.length>0){const o=pS(n),i=t.dragOperation.source,a=o.findIndex(h=>h.id===(i==null?void 0:i.id)),s=i==null?void 0:i.id;let l=[...o];s&&a>-1&&l.splice(a,1),l=l.filter(h=>{const _=h.data;if(s&&a>-1&&_.path.indexOf(s)>-1)return!1;if(h.type==="dropzone"){const y=h.data;if(!y.isDroppableTarget||y.areaId===s)return!1}else if(h.type==="component"&&!h.data.inDroppableZone)return!1;return!0}),l.reverse();const c=l[0];if(!c)return{zone:null,area:null};const d=c.data,p="containsActiveZone"in d,f=fS(c),g=p&&d.containsActiveZone?l[0].id:(r=l[0])==null?void 0:r.data.areaId;return{zone:f,area:g}}return{zone:st,area:nn}},mS=({onChange:e},t)=>class extends ot{constructor(n,o){super(n),!(typeof window>"u")&&this.registerEffect(()=>{const a=cS(c=>{const d=hS(c instanceof Bg&&c.originalTarget||c.target);if(!d)return;const p=new uS(d,{x:c.clientX,y:c.clientY});document.elementsFromPoint(p.global.x,p.global.y).some(h=>h.id===t)&&e(gS(p,n),n)},50),s=c=>{a(c)};return document.body.addEventListener("pointermove",s,{capture:!0}),()=>{document.body.removeEventListener("pointermove",s,{capture:!0})}})}};z();var _S=({zones:e,itemId:t,targetZone:r,getExpectedOrder:n})=>{const o=xt();if(!o||mu(o))return()=>{};const i=Array.from(new Set(e)).map(c=>`${si(c)} > [data-puck-component]:not([data-dnd-dragging]):not([data-dnd-placeholder])`).join(", "),a=()=>{const c=new Map;return o.querySelectorAll(i).forEach(d=>{const p=d.getAttribute("data-puck-component");p&&p!==t&&c.set(p,{el:d,rect:d.getBoundingClientRect()})}),c},s=a(),l=n();return()=>{Tg(o,{zones:e,itemId:t,targetZone:r,getExpectedOrder:n,initialExpectedOrder:l},()=>{a().forEach(({el:c,rect:d},p)=>{var f;const g=(f=s.get(p))==null?void 0:f.rect;if(!g)return;const h=g.x-d.x,_=g.y-d.y;Math.abs(h)<1&&Math.abs(_)<1||c.animate({translate:[`${h}px ${_}px 0`,"0px 0px 0"]},gu)})})}};z();var zs=(e,{isDraggingBetweenSlots:t=!1,isNewComponent:r=!1,isDraggingFromHandle:n=!1}={})=>e==="auto"?t||r||n?"static":"fluid":e;z();z();z();var ki=(e,t)=>{const r=e.indexes.nodes[t];if(!r||r.data.type==="root"||t==="root")return;const o=`${r.parentId}:${r.zone}`,i=e.indexes.zones[o].contentIds.indexOf(t);return{zone:o,index:i}};function uo(e,t,r="force",n=!1,o){return Oe(this,null,function*(){const i=yield t().resolveComponentData(e,r);if(!i.didChange&&!n)return;if(i.node.type==="root"||i.node.props.id==="root"){t().dispatch({type:"replaceRoot",root:vf(i.node),ui:o});return}const s=ki(t().state,i.node.props.id);if(!s){console.warn(`Warning: Could not find component with id "${e.props.id}" to resolve its data. Component may have been removed or the id is invalid.`);return}t().dispatch({type:"replace",data:Yn(i.node),destinationIndex:s.index,destinationZone:s.zone,ui:o})})}var bS=(e,t,r,n)=>Oe(null,null,function*(){const{getState:o}=n,i=kt(e),a={type:"insert",componentType:e,destinationIndex:r,destinationZone:t,id:i},s=o().state,l=Kp(s,a,o()),c=o().dispatch;c(B(D({},a),{recordHistory:!0}));const d={index:r,zone:t};c({type:"setUi",ui:{itemSelector:d}});const p=ut(d,l);p&&(yield uo(p,o,"insert"))});z();var $g=(e,t,r,n)=>Oe(null,null,function*(){var o,i,a;const s=n.getState().dispatch;s({type:"move",sourceIndex:t.index,sourceZone:(o=t.zone)!=null?o:st,destinationIndex:r.index,destinationZone:(i=r.zone)!=null?i:st,recordHistory:!1});const l=(a=n.getState().state.indexes.nodes[e])==null?void 0:a.data;l&&(yield uo(l,n.getState,"move"))});z();function Hg(e){function t(r){return r?r.getAttribute("dir")||t(r.parentElement):"ltr"}return e?t(e):"ltr"}z();z();z();var ja=(e,t,r)=>Math.max(t,Math.min(r,e)),yS=(e,t)=>{const r=ja(e.x,Math.min(t.x1,t.x2),Math.max(t.x1,t.x2)),n=ja(e.y,Math.min(t.y1,t.y2),Math.max(t.y1,t.y2));return Math.hypot(e.x-r,e.y-n)};z();var xS=e=>{const t=e.replace(/\[[^\]]*\]/g," ").trim();return t&&t!=="none"?t.split(/\s+/).length:0},qg=(e,t,r=t.getComputedStyle(e))=>{const n=r.display,o=Hg(e)==="rtl";if(n==="flex"||n==="inline-flex"){const i=r.flexDirection;if(i.startsWith("row")){const a=i==="row-reverse";return{axis:"x",reversed:o?!a:a}}return{axis:"y",reversed:i==="column-reverse"}}return n==="grid"||n==="inline-grid"?r.gridAutoFlow.startsWith("column")||xS(r.gridTemplateColumns)>1?{axis:"x",reversed:o}:{axis:"y",reversed:!1}:{axis:"y",reversed:!1}},Wg=({axis:e,reversed:t})=>{const r=e==="x",n=t?-1:1;return{horizontal:r,reversed:t,forward:n,start:s=>r?t?s.right:s.left:t?s.bottom:s.top,end:s=>r?t?s.left:s.right:t?s.top:s.bottom,isBefore:(s,l)=>n>0?s<=l:s>=l}},op=(e,t,r)=>{var n,o;const i=e.ownerDocument.defaultView;if(!i)return null;const a=new Map(r.map((E,x)=>[E,x])),s=Array.from(e.querySelectorAll(":scope > [data-puck-component]:not([data-dnd-dragging]):not([data-dnd-placeholder])")).map(E=>{var x,A;return{index:(A=a.get((x=E.getAttribute("data-puck-component"))!=null?x:""))!=null?A:-1,el:E}}).filter(E=>E.index!==-1).sort((E,x)=>E.index-x.index).map(({index:E,el:x})=>({index:E,rect:x.getBoundingClientRect()}));if(s.length===0)return 0;const l=qg(e,i),{horizontal:c,reversed:d,start:p,end:f}=Wg(l),g=(E,x,A,w=[A])=>{let j=1/0,k=-1/0;for(const P of w)j=Math.min(j,c?P.top:P.left),k=Math.max(k,c?P.bottom:P.right);return c?{index:E,x1:x,x2:x,y1:A.top,y2:A.bottom,laneStart:j,laneEnd:k}:{index:E,x1:A.left,x2:A.right,y1:x,y2:x,laneStart:j,laneEnd:k}},h=[],_=(E,x,A)=>{const w=A==="before"?p(x):f(x);return g(E,w,x)};for(let E=0;E<=s.length;E++){const x=s[E-1],A=s[E];if(!A)h.push(_(x.index+1,x.rect,"after"));else if(!x)h.push(_(A.index,A.rect,"before"));else if(A.index-x.index>1)h.push(_(x.index+1,x.rect,"after")),h.push(_(A.index,A.rect,"before"));else if(d?f(x.rect)<p(A.rect):f(x.rect)>p(A.rect))h.push(_(A.index,A.rect,"before")),h.push(_(A.index,x.rect,"after"));else{const w=(f(x.rect)+p(A.rect))/2;h.push(g(A.index,w,A.rect,[x.rect,A.rect]))}}const y=c?t.y:t.x;let S=null,I=1/0,m=null,b=1/0;for(const E of h){const x=yS(t,E);x<I&&(I=x,S=E),y>=E.laneStart&&y<=E.laneEnd&&x<b&&(b=x,m=E)}return(o=(n=m??S)==null?void 0:n.index)!=null?o:null};z();var ip=(e,t)=>{var r;const n=document.querySelector("iframe#preview-frame");if(!n||e.ownerDocument!==n.contentDocument)return t;const o=n.getBoundingClientRect(),i=o.width/(((r=n.contentWindow)==null?void 0:r.innerWidth)||1);return i>0?{x:(t.x-o.left)/i,y:(t.y-o.top)/i}:t},kS=e=>{const t=Ae(),r=v.useRef(null),n=v.useCallback(l=>{var c;const d=(c=xt())==null?void 0:c.querySelector("[data-puck-entry]");l?d==null||d.setAttribute("data-puck-line-drag","true"):d==null||d.removeAttribute("data-puck-line-drag"),e.setState({staticDrag:l})},[e]),o=v.useCallback((l,c)=>{var d;const p=(d=xt())==null?void 0:d.querySelector(si(l));if(!p)return null;const f=ip(p,c.dragOperation.position.current),g=Ca(t.getState().state,l);return op(p,f,g)},[t]),i=v.useCallback(l=>{var c;const{previewIndex:d={}}=e.getState(),p=Object.values(d).find(S=>S==null?void 0:S.linePlaceholder);if(!p)return;const f=(c=xt())==null?void 0:c.querySelector(si(p.zone));if(!f)return;const g=ip(f,l.dragOperation.position.current),h=f.getBoundingClientRect();if(!(g.x>=h.left&&g.x<=h.right&&g.y>=h.top&&g.y<=h.bottom))return;const y=op(f,g,Ca(t.getState().state,p.zone));y!==null&&y!==p.index&&e.setState({previewIndex:B(D({},d),{[p.zone]:B(D({},p),{index:y})})})},[t,e]),a=v.useCallback(()=>{var l;(l=r.current)==null||l.call(r),r.current=null},[]),s=v.useCallback(l=>{a();const c=xt();if(!c)return;let d=null;const p=()=>{d===null&&(d=requestAnimationFrame(()=>{d=null,i(l)}))};c.addEventListener("scroll",p,{capture:!0,passive:!0}),r.current=()=>{d!==null&&cancelAnimationFrame(d),c.removeEventListener("scroll",p,{capture:!0})}},[a,i]);return v.useEffect(()=>a,[a]),{getTargetIndex:o,setActive:n,startScrollTracking:s,stopScrollTracking:a,update:i}},Vg=v.createContext({dragListeners:{}});function wS(e,t,r=[]){const{setDragListeners:n}=v.useContext(Vg);v.useEffect(()=>{n&&n(o=>B(D({},o),{[e]:[...o[e]||[],t]}))},r)}var SS=100,IS=e=>{const t=v.useRef(null);return v.useCallback(r=>{Cl.setState({fallbackEnabled:!1});const n=kt();t.current=n,setTimeout(()=>{t.current===n&&(Cl.setState({fallbackEnabled:!0}),r.collisionObserver.forceUpdate(!0))},e)},[])},zS=({children:e,disableAutoScroll:t,behavior:r="auto"})=>{const n=W(k=>k.dispatch),o=W(k=>k.instanceId),i=Ae(),a=v.useRef(null),s=IS(100),{getIsDraggingFromHandle:l}=eS(),[c]=v.useState(()=>{const k=new Map;return Nr(()=>({zoneDepthIndex:{},nextZoneDepthIndex:{},areaDepthIndex:{},nextAreaDepthIndex:{},draggedItem:null,draggingFromHandle:!1,staticDrag:!1,previewIndex:{},enabledIndex:{},hoveringComponent:null,registerRootVirtualizer:(P,M)=>{k.set(P,M)},unregisterRootVirtualizer:P=>{k.delete(P)},scrollToComponent:P=>{const M=Array.from(k.values());if(M.length>0)for(const R of M){const $=R.resolveIndex(P);$<0||R.virtualizer.scrollToIndex($,{behavior:"auto",align:"auto"})}else{const R=xt(),$=R==null?void 0:R.querySelector(Gn(P));$==null||$.scrollIntoView({behavior:"smooth"})}}}))}),d=v.useCallback(k=>{const{zoneDepthIndex:P={},areaDepthIndex:M={}}=c.getState()||{},R=Object.keys(P).length>0,$=Object.keys(M).length>0;let N=!1,F=!1;return(k.zone&&!P[k.zone]||!k.zone&&R)&&(N=!0),(k.area&&!M[k.area]||!k.area&&$)&&(F=!0),{zoneChanged:N,areaChanged:F}},[c]),p=v.useCallback((k,P)=>{const{zoneChanged:M,areaChanged:R}=d(k);!M&&!R||(c.setState({zoneDepthIndex:k.zone?{[k.zone]:!0}:{},areaDepthIndex:k.area?{[k.area]:!0}:{}}),s(P),setTimeout(()=>{P.collisionObserver.forceUpdate(!0)},50),a.current=null)},[c]),f=lg(p,SS),g=()=>{f.cancel(),a.current=null};v.useEffect(()=>{},[]);const[h]=v.useState(()=>[...t?Dr.plugins.filter(k=>k!==Wc):Dr.plugins,mS({onChange:(k,P)=>{const M=c.getState(),{zoneChanged:R,areaChanged:$}=d(k),N=P.dragOperation.status.dragging;if($||R){let F={},H={};k.zone&&(F={[k.zone]:!0}),k.area&&(H={[k.area]:!0}),c.setState({nextZoneDepthIndex:F,nextAreaDepthIndex:H})}if(k.zone!=="void"&&(M!=null&&M.zoneDepthIndex.void)){p(k,P);return}if($){if(N){const F=a.current;F&&F.area===k.area&&F.zone===k.zone||(g(),f(k,P),a.current=k)}else g(),p(k,P);return}R&&p(k,P),g()}},o)]),_=lu({activatorElements:k=>k.handle&&k.handle!==k.element?[k.element,k.handle]:[k.element],mouse:(k,P)=>kg({event:k,source:P})?[new ir.Distance({value:5})]:void 0}),[y,S]=v.useState({}),I=v.useRef(null),m=v.useRef(void 0),{getTargetIndex:b,setActive:E,startScrollTracking:x,stopScrollTracking:A,update:w}=kS(c),j=v.useMemo(()=>({mode:"edit",areaId:"root",depth:0}),[]);return u.jsx(Vg.Provider,{value:{dragListeners:y,setDragListeners:S},children:u.jsx(Kc,{plugins:h,sensors:_,onDragEnd:(k,P)=>{var M,R;A();const $=(M=xt())==null?void 0:M.querySelector("[data-puck-entry]");$==null||$.removeAttribute("data-puck-dragging");const{source:N,target:F}=k.operation;if(!N){E(!1),c.setState({draggedItem:null,draggingFromHandle:!1});return}const{zone:H,index:q}=N.data,{previewIndex:G={}}=c.getState()||{},Z=(R=Object.values(G).find(_e=>(_e==null?void 0:_e.props.id)===N.id&&!_e.ghost))!=null?R:null,ae=!k.canceled&&(F==null?void 0:F.type)!=="void"&&(Z!=null&&Z.linePlaceholder)?_S({zones:m.current?[m.current.zone,Z.zone]:[Z.zone],itemId:Z.type==="move"?Z.props.id:void 0,targetZone:Z.zone,getExpectedOrder:()=>Ca(i.getState().state,Z.zone)}):null,fe=()=>{var _e,ne,se,de,K;if(E(!1),c.setState({draggedItem:null,draggingFromHandle:!1}),k.canceled||(F==null?void 0:F.type)==="void"){c.setState({previewIndex:{}}),(_e=y.dragend)==null||_e.forEach(L=>{L(k,P)}),n({type:"setUi",ui:{itemSelector:null,isDragging:!1}});return}const C=Z&&Z.linePlaceholder&&m.current&&Z.zone===m.current.zone&&Z.index>m.current.index?Z.index-1:(ne=Z==null?void 0:Z.index)!=null?ne:q;Z&&(c.setState({previewIndex:{}}),Z.type==="insert"?bS(Z.componentType,Z.zone,Z.index,i):m.current&&$g(Z.props.id,m.current,B(D({},Z),{index:C}),i),ae==null||ae());const T=((se=m.current)==null?void 0:se.zone)!==(Z==null?void 0:Z.zone)||((de=m.current)==null?void 0:de.index)!==C;n({type:"setUi",ui:{itemSelector:Z?{index:C,zone:Z.zone}:{index:q,zone:H},isDragging:!1},recordHistory:T}),(K=y.dragend)==null||K.forEach(L=>{L(k,P)})};let pe;pe=wt(()=>{N.status==="idle"&&(fe(),pe==null||pe())})},onDragMove:(k,P)=>{var M;w(P),(M=y.dragmove)==null||M.forEach(R=>{R(k,P)})},onDragOver:(k,P)=>{var M,R,$,N,F,H;if(k.preventDefault(),!((M=c.getState())==null?void 0:M.draggedItem))return;g();const{source:G,target:Z}=k.operation;if(!Z||!G||Z.type==="void")return;const[ae]=G.id.split(":"),[fe]=Z.id.split(":"),pe=G.data;let _e=pe.zone,ne=pe.index,se="",de=0;if(Z.type==="component"){const C=Z.data;se=C.zone;const T=(R=P.collisionObserver.collisions[0])==null?void 0:R.data,L=uu(T==null?void 0:T.direction,Hg(Z.element));de=du({position:L,sourceIndex:ne,targetIndex:C.index,isSameZone:_e===se})}else se=Z.id.toString(),de=0;const K=(($=i.getState().state.indexes.nodes[Z.id])==null?void 0:$.path)||[];if(!(fe===ae||K.find(C=>{const[T]=C.split(":");return T===ae}))){if(I.current==="new"){const C=zs(r,{isNewComponent:!0})==="static";C&&(de=(N=b(se,P))!=null?N:de),E(C),c.setState({previewIndex:{[se]:{componentType:pe.componentType,type:"insert",index:de,zone:se,element:G.element,props:{id:G.id.toString()},linePlaceholder:C}}})}else{m.current||(m.current={zone:pe.zone,index:pe.index});const C=ut(m.current,i.getState().state);if(C){const T=m.current.zone,L=T!==se,V=zs(r,{isDraggingBetweenSlots:L,isDraggingFromHandle:c.getState().draggingFromHandle})==="static";V&&(de=(F=b(se,P))!=null?F:de),E(V);const U={[se]:{componentType:pe.componentType,type:"move",index:de,zone:se,props:C.props,element:G.element,linePlaceholder:V}};if(V&&L){const X=c.getState().previewIndex[T];let le=m.current.index;X&&!X.linePlaceholder&&(le=X.index),U[T]={componentType:pe.componentType,type:"move",index:le,zone:T,props:C.props,element:G.element,ghost:!0}}c.setState({previewIndex:U})}}(H=y.dragover)==null||H.forEach(C=>{C(k,P)})}},onDragStart:(k,P)=>{var M;r!=="fluid"&&x(P);const{source:R}=k.operation;if((R==null?void 0:R.type)==="component"){const $=R.data,N={zone:$.zone,index:$.index};m.current=N;const F=ut(N,i.getState().state);if(F){const H=zs(r,{isDraggingFromHandle:c.getState().draggingFromHandle})==="static";E(H),c.setState({previewIndex:{[$.zone]:{componentType:$.componentType,type:"move",index:$.index,zone:$.zone,props:F.props,element:R.element,linePlaceholder:H}}})}}(M=y.dragstart)==null||M.forEach($=>{$(k,P)})},onBeforeDragStart:k=>{var P,M,R,$;const N=((P=k.operation.source)==null?void 0:P.type)==="drawer";I.current=N?"new":"existing",m.current=void 0,c.setState({draggedItem:k.operation.source,draggingFromHandle:l()}),((M=i.getState().selectedItem)==null?void 0:M.props.id)!==((R=k.operation.source)==null?void 0:R.id)?n({type:"setUi",ui:{itemSelector:null,isDragging:!0},recordHistory:!1}):n({type:"setUi",ui:{isDragging:!0},recordHistory:!1});const F=($=xt())==null?void 0:$.querySelector("[data-puck-entry]");F==null||F.setAttribute("data-puck-dragging","true"),E(!1)},children:u.jsx(W2,{store:c,children:u.jsx(ai,{value:j,children:e})})})})},ES=({children:e,disableAutoScroll:t,behavior:r})=>W(o=>o.status)==="LOADING"?e:u.jsx(zS,{disableAutoScroll:t,behavior:r,children:e}),aa=re("Drawer",Ng),wn=re("DrawerItem",Ng),Pl=({children:e,name:t,label:r,dragRef:n,isDragDisabled:o})=>{const i=v.useMemo(()=>e||(({children:a})=>u.jsx("div",{className:wn("default"),children:a})),[e]);return u.jsx("div",{className:wn({disabled:o}),ref:n,onMouseDown:a=>a.preventDefault(),"data-testid":n?`drawer-item:${t}`:"","data-puck-drawer-item":!0,children:u.jsx(i,{name:t,children:u.jsx("div",{className:wn("draggableWrapper"),children:u.jsxs("div",{className:wn("draggable"),children:[u.jsx("div",{className:wn("name"),children:r??t}),u.jsx("div",{className:wn("icon"),children:u.jsx(xg,{})})]})})})})},CS=({children:e,name:t,label:r,id:n,isDragDisabled:o})=>{const i=v.useContext(Xe),a=Og(i),{ref:s}=I0({id:n,data:{componentType:t},disabled:o,type:"drawer",plugins:[gi.configure({dropAnimation:a})]});return u.jsxs("div",{className:aa("draggable"),children:[u.jsx("div",{className:aa("draggableBg"),children:u.jsx(Pl,{name:t,label:r,children:e})}),u.jsx("div",{className:aa("draggableFg"),children:u.jsx(Pl,{name:t,label:r,dragRef:s,isDragDisabled:o,children:e})})]})},jS=({name:e,children:t,id:r,label:n,index:o,isDragDisabled:i})=>{const a=r||e,[s,l]=v.useState(kt(a));return typeof o<"u"&&console.error("Warning: The `index` prop on Drawer.Item is deprecated and no longer required."),wS("dragend",()=>{l(kt(a))},[a]),u.jsx("div",{children:u.jsx(CS,{name:e,label:n,id:s,isDragDisabled:i,children:t})},s)},li=({children:e,droppableId:t,direction:r})=>{t&&console.error("Warning: The `droppableId` prop on Drawer is deprecated and no longer required."),r&&console.error("Warning: The `direction` prop on Drawer is deprecated and no longer required to achieve multi-directional dragging.");const n=ao(),{ref:o}=Qc({id:n,type:"void",collisionPriority:0});return u.jsx("div",{className:aa(),ref:o,"data-puck-dnd":n,"data-puck-drawer":!0,"data-puck-dnd-void":!0,children:e})};li.Item=jS;z();var ap=(e,t)=>e.getState().state.indexes.zones[t].contentIds.length,AS=({zoneCompound:e,userMinEmptyHeight:t,ref:r})=>{const n=Ae(),[o,i]=v.useState(0),[a,s]=v.useState(!1),{draggedItem:l,isZone:c}=Gt(Xe,g=>{var h,_;return{draggedItem:((h=g.draggedItem)==null?void 0:h.data.zone)===e?g.draggedItem:null,isZone:((_=g.draggedItem)==null?void 0:_.data.zone)===e}}),d=v.useRef(0),p=Mg(g=>{if(g){const h=ap(n,e);if(i(0),h||d.current===0){s(!1);return}const _=n.getState().selectedItem,y=n.getState().state.indexes.zones,S=n.getState().nodes;S.setOverlayVisible(_==null?void 0:_.props.id,!1),setTimeout(()=>{var I;const m=((I=y[e])==null?void 0:I.contentIds)||[];S.syncNodes(m),_&&setTimeout(()=>{S.syncNode(_.props.id),S.setOverlayVisible(_.props.id,!0)},200),s(!1)},100)}},[n,o,e]);v.useEffect(()=>{if(l&&r.current&&c){const g=r.current.getBoundingClientRect();return d.current=ap(n,e),i(g.height),s(!0),p()}},[r.current,l,p]);const f=isNaN(Number(t))?t:`${t}px`;return[o?`${o}px`:f,a]};z();z();function PS(e,t){const r=Hv();return v.useCallback((...n)=>Oe(null,null,function*(){return yield r==null?void 0:r.renderer.rendering,e(...n)}),[...t,r])}var MS=(e,t)=>{const r=v.useContext(Xe),n=Gt(Xe,d=>d.previewIndex[t]),o=W(d=>d.state.ui.isDragging),[i,a]=v.useState(e),[s,l]=v.useState(n),c=PS((d,p,f,g,h,_)=>{f&&!h||(p&&!p.linePlaceholder?a(Vo(d.filter(y=>y!==p.props.id),p.index,p.props.id)):a(h&&!_?d.filter(y=>y!==g):d),l(p))},[]);return v.useEffect(()=>{var d;const p=r.getState(),f=(d=p.draggedItem)==null?void 0:d.id,g=Object.values(p.previewIndex||{}),h=g.length>0,_=g.some(y=>y==null?void 0:y.linePlaceholder);c(e,n,o,f,h,_)},[e,n,o]),[i,s]};z();var DS="dynamic",TS="x",sp="y",OS=(e,t)=>{const r=W(a=>a.status),[n,o]=v.useState(t||sp),i=v.useCallback(()=>{if(e.current){const a=window.getComputedStyle(e.current);a.display==="grid"?o(DS):a.display==="flex"&&a.flexDirection==="row"?o(TS):o(sp)}},[e.current]);return v.useEffect(()=>{const a=()=>{i()};return window.addEventListener("viewportchange",a),()=>{window.removeEventListener("viewportchange",a)}},[]),v.useEffect(i,[r,t]),[n,i]};z();var LS=({componentId:e,zone:t})=>{const r=W(i=>i.config),n=W(i=>i.metadata),o=W(Je(i=>{var a,s;const l=i.state.indexes;return((s=(a=l.zones[`${e}:${t}`])==null?void 0:a.contentIds)!=null?s:[]).map(d=>l.nodes[d].flatData)}));return u.jsx(Ql,{content:o,zone:t,config:r,metadata:n})};z();z();function RS(e,t,r,n,o){const i=v.useRef(null),a=v.useRef(null),s=v.useRef(t.props),l=v.useMemo(()=>jf(r,n,o),[r,n,o]),c=v.useMemo(()=>{var p,f,g,h;const _=t.type==="root"?e.root:(p=e.components)==null?void 0:p[t.type],y=(f=_==null?void 0:_.fields)!=null?f:{},S=i.current!==l;let I,m=!1;if(!a.current||S)for(const E in t.props)((g=y[E])==null?void 0:g.type)==="slot"&&(m=!0);else{I=["id"];const E=new Set([...Object.keys(t.props),...Object.keys(a.current)]);for(const x of E)t.props[x]!==a.current[x]&&(I.push(x),((h=y[x])==null?void 0:h.type)==="slot"&&(m=!0))}const b=sn(t,l,e,!1,m,I).props;return a.current=t.props,i.current=l,s.current=I?D(D({},s.current),b):b,s.current},[e,t,l]);return v.useMemo(()=>D(D({},t.props),c),[t.props,c])}z();z();z();var Zg=(e,t={})=>{if(!e)return;const{disableDrag:r=!1,disableDragOnFocus:n=!0}=t,o=s=>{s.stopPropagation()};e.addEventListener("mouseover",o,{capture:!0});const i=()=>{setTimeout(()=>{e.addEventListener("pointerdown",o,{capture:!0})},200)},a=()=>{e.removeEventListener("pointerdown",o,{capture:!0})};return r?e.addEventListener("pointerdown",o,{capture:!0}):n&&(e.addEventListener("focus",i,{capture:!0}),e.addEventListener("blur",a,{capture:!0})),e.setAttribute("data-puck-overlay-portal","true"),()=>{e.removeEventListener("mouseover",o,{capture:!0}),r?e.removeEventListener("pointerdown",o,{capture:!0}):n&&(e.removeEventListener("focus",i,{capture:!0}),e.removeEventListener("blur",a,{capture:!0})),e.removeAttribute("data-puck-overlay-portal")}};z();var FS={InlineTextField:"_InlineTextField_blawx_1"},NS=re("InlineTextField",FS),BS=({placeholder:e,propPath:t,componentId:r,value:n,isReadOnly:o,opts:i={}})=>{var a;const s=v.useRef(null),l=Ae(),c=(a=i.disableLineBreaks)!=null?a:!1;v.useEffect(()=>{const h=l.getState(),_=h.state.indexes.nodes[r].data;if(!h.getComponentConfig(_.type))throw new Error(`InlineTextField Error: No config defined for ${_.type}`);if(s.current){const S=n??"";(!S||S!==s.current.innerText)&&s.current.replaceChildren(S);const I=Zg(s.current),m=b=>Oe(null,null,function*(){const x=l.getState().state.indexes.nodes[r];let A=b.target.innerText;c&&(A=A.replaceAll(/\n/gm,""));const w=Ua(x.data.props,t,A);yield uo(B(D({},x.data),{props:w}),l.getState,"replace",!0)});return s.current.addEventListener("input",m),()=>{var b;(b=s.current)==null||b.removeEventListener("input",m),I==null||I()}}},[l,s.current,n,c]);const[d,p]=v.useState(!1),[f,g]=v.useState(!1);return u.jsx("span",{className:NS(),"data-placeholder":e,ref:s,contentEditable:d||f?"plaintext-only":"false",onClick:h=>{h.preventDefault(),h.stopPropagation()},onClickCapture:h=>{h.preventDefault(),h.stopPropagation();const _=ki(l.getState().state,r);l.getState().setUi({itemSelector:_})},onKeyDown:h=>{h.stopPropagation(),(c&&h.key==="Enter"||o)&&h.preventDefault()},onKeyUp:h=>{h.stopPropagation(),h.preventDefault()},onMouseOverCapture:()=>p(!0),onMouseOutCapture:()=>p(!1),onFocus:()=>g(!0),onBlur:()=>g(!1)})},Es=v.memo(BS),$S=()=>({text:({value:e,componentId:t,field:r,propPath:n,isReadOnly:o})=>r.contentEditable?u.jsx(Es,{propPath:n,componentId:t,value:e,opts:{disableLineBreaks:!0},isReadOnly:o,placeholder:r.placeholder}):e,textarea:({value:e,componentId:t,field:r,propPath:n,isReadOnly:o})=>r.contentEditable?u.jsx(Es,{propPath:n,componentId:t,value:e,isReadOnly:o,placeholder:r.placeholder}):e,custom:({value:e,componentId:t,field:r,propPath:n,isReadOnly:o})=>r.contentEditable&&typeof e=="string"?u.jsx(Es,{propPath:n,componentId:t,value:e,isReadOnly:o}):e});z();var HS=v.lazy(()=>gr(()=>import("./Editor-4RMHJRBF-EIrwk_XT.js"),__vite__mapDeps([13,12,4,5,2,3,1,6,7])).then(e=>({default:e.Editor}))),Ug=v.lazy(()=>gr(()=>import("./Render-H3USS5FU-C1t58Qzh.js"),__vite__mapDeps([11,12,4,5,2,3,6,7])).then(e=>({default:e.RichTextRender}))),Gg=v.memo(({value:e,componentId:t,propPath:r,field:n,id:o})=>{const i=v.useRef(null),a=Ae(),s=f=>{f.preventDefault(),f.stopPropagation()},l=f=>{f.preventDefault(),f.stopPropagation();const g=ki(a.getState().state,t);a.getState().setUi({itemSelector:g})};v.useEffect(()=>{if(!i.current)return;const f=Zg(i.current,{disableDragOnFocus:!0});return()=>f==null?void 0:f()},[i.current]);const c=v.useCallback((f,g)=>Oe(null,null,function*(){const _=a.getState().state.indexes.nodes[t],y=Ua(_.data.props,r,f);yield uo(B(D({},_.data),{props:y}),a.getState,"replace",!0,g)}),[a,t,r]),d=v.useCallback(f=>{a.setState({currentRichText:{inlineComponentId:t,inline:!0,field:n,editor:f,id:o}})},[n,t]);if(!n.contentEditable)return u.jsx(v.Suspense,{fallback:u.jsx(Pf,{content:e}),children:u.jsx(Ug,{content:e,field:n})});const p={content:e,onChange:c,field:n,inline:!0,onFocus:d,id:o,name:r};return u.jsx("div",{ref:i,onClick:s,onClickCapture:l,children:u.jsx(v.Suspense,{fallback:u.jsx(hu,D({},p)),children:u.jsx(HS,D({},p))})})});Gg.displayName="InlineEditorWrapper";var qS=()=>({richtext:({value:e,componentId:t,field:r,propPath:n,isReadOnly:o})=>{const{contentEditable:i=!0,tiptap:a}=r;if(i===!1||o)return u.jsx(Ug,{content:e,field:r});const s=`${t}_${r.type}_${n}`;return u.jsx(Gg,{value:e,componentId:t,propPath:n,field:r,id:s},s)}}),WS=({component:e})=>{const t=W(l=>l.config),r=W(l=>l.plugins),n=W(l=>l.fieldTransforms),o=e.props.id,i=W(l=>{var c;return((c=l.componentState[o])==null?void 0:c.loadingCount)>0}),a=W(Je(l=>{var c;return(c=l.state.indexes.nodes[o])==null?void 0:c.data.readOnly})),s=v.useMemo(()=>D(D(D(D(D({},Af(Jg,l=>u.jsx(LS,{componentId:o,zone:l.zone}))),$S()),qS()),r.reduce((l,c)=>(c.fieldTransforms&&Object.keys(c.fieldTransforms).forEach(d=>{l[d]=c.fieldTransforms[d]}),l),{})),n),[r,n,o]);return RS(t,e,s,a,i)},Yg=WS;z();z();function VS(e,t,r=[]){if(Object.is(e,t))return!0;if(typeof e!="object"||e===null||typeof t!="object"||t===null||Object.getPrototypeOf(e)!==Object.getPrototypeOf(t))return!1;const n=new Set(r),o=Object.keys(e).filter(a=>!n.has(a)),i=Object.keys(t).filter(a=>!n.has(a));if(o.length!==i.length)return!1;for(let a=0;a<o.length;a++){const s=o[a];if(!Object.prototype.hasOwnProperty.call(t,s))return!1;const l=e[s],c=t[s];if(!Object.is(l,c))return!1}return!0}var ZS=({Component:e,componentProps:t})=>u.jsx(e,D({},t)),lp=v.memo(ZS,(e,t)=>{let r=!0;return"puck"in e.componentProps&&"puck"in t.componentProps&&(r=Go(e.componentProps.puck,t.componentProps.puck)),e.Component===t.Component&&VS(e.componentProps,t.componentProps,["puck"])&&r});z();var US=5,Kg=320,Xg=new Map,GS=e=>{var t;return(t=Xg.get(e))!=null?t:Kg},YS=(e,t)=>{t<=0||Xg.set(e,t)},KS=({contentIds:e,zoneCompound:t,renderItem:r})=>{const n=W(m=>{var b,E;return(E=(b=m.selectedItem)==null?void 0:b.props.id)!=null?E:null}),o=xt(),i=v.useContext(Xe),a=Gt(Xe,m=>{var b;const E=(b=m.draggedItem)==null?void 0:b.id;return E?String(E):null}),s=Gt(Xe,m=>{var b,E,x;if((b=m.draggedItem)!=null&&b.id){const[A]=(x=Object.entries((E=m.previewIndex)!=null?E:{}).find(([,w])=>!(w!=null&&w.ghost)))!=null?x:[];return A==null?void 0:A.split(":")[0]}return null}),l=o==null?void 0:o.defaultView,c=v.useRef(new Map),d=Ae(),p=v.useCallback(m=>{var b,E,x,A;if(!m||m==="root")return-1;const w=e.indexOf(m);if(w>-1)return w;const j=(x=(E=(b=d.getState().state.indexes.nodes)==null?void 0:b[m])==null?void 0:E.path)!=null?x:[];for(let k=j.length-1;k>=0;k-=1){const P=(A=j[k])==null?void 0:A.split(":")[0];if(!P||P==="root")continue;const M=e.indexOf(P);if(M>-1)return M}return-1},[d,e]),f=v.useMemo(()=>{const m=new Set;return[n,a,s].forEach(b=>{const E=p(b);E>-1&&m.add(E)}),Array.from(m).sort((b,E)=>b-E)},[s,a,p,n]),g=v.useCallback(m=>{const b=ou(m);return f.forEach(E=>{b.includes(E)||b.push(E)}),b.sort((E,x)=>E-x),b},[f]),h=gg({count:e.length,getItemKey:m=>e[m],estimateSize:m=>GS(e[m]),getScrollElement:()=>l??null,overscan:US,observeElementRect:(m,b)=>l?Cw(m,b):ug(m,b),observeElementOffset:(m,b)=>l?Aw(m,b):pg(m,b),scrollToFn:(m,b,E)=>l?Mw(m,b,E):hg(m,b,E),rangeExtractor:g,initialOffset:()=>l?l.scrollY:0});v.useEffect(()=>(i.getState().registerRootVirtualizer(t,{resolveIndex:m=>p(m),virtualizer:h}),()=>{i.getState().unregisterRootVirtualizer(t)}),[p,h,t,i]);const _=v.useCallback(m=>{const b=c.current.get(m);if(b)return b;const E=x=>{if(!x)return;const A=Math.ceil(x.getBoundingClientRect().height)||Kg;typeof A=="number"&&A>0&&YS(m,A)};return c.current.set(m,E),E},[]);v.useEffect(()=>{const m=new Set(e);Array.from(c.current.keys()).forEach(b=>{m.has(b)||c.current.delete(b)})},[e]);const y=h.getVirtualItems(),S=h.getTotalSize(),I=v.useMemo(()=>{const m=[];let b=0,E=-1;y.forEach(A=>{if(!A)return;const w=e[A.index],j=Math.max(A.start-b,0);j>0&&m.push(u.jsx("div",{style:{height:`${j}px`}},`gap:${E}:${A.index}`)),m.push(r({componentId:w,index:A.index,measureRef:_(w)})),b=A.end,E=A.index});const x=Math.max(S-b,0);return x>0&&m.push(u.jsx("div",{style:{height:`${x}px`}},`gap:${E}:end`)),m},[S,y,_]);return u.jsx(u.Fragment,{children:I})};z();var XS=re("DropZone",Rg),cp="var(--puck-line-placeholder-width, 2px)",JS=({zoneRef:e,contentIds:t,index:r})=>{const[n,o]=v.useState();return v.useLayoutEffect(()=>{var i,a,s,l;const c=e.current,d=c==null?void 0:c.ownerDocument.defaultView;if(!c||!d)return;const p=H=>H?d.getComputedStyle(H):void 0,f=H=>parseFloat(H??"")||0,g=H=>{const q=t[H];if(typeof q>"u")return;const G=c.querySelector(`:scope > ${Gn(q)}:not([data-dnd-dragging])`);if(G)return{el:G,rect:G.getBoundingClientRect()}},h=c.getBoundingClientRect(),_=d.getComputedStyle(c),y=g(r-1),S=g(r),I=S??y,m=qg(c,d,_),{horizontal:b,reversed:E,forward:x,start:A,end:w,isBefore:j}=Wg(m),k=f(b?_.columnGap:_.rowGap),P=(H,q)=>{var G;const Z=q==="start"==!E?b?"marginLeft":"marginTop":b?"marginRight":"marginBottom";return f((G=p(H))==null?void 0:G[Z])},M=f(_.borderLeftWidth),R=f(_.borderTopWidth),$=f(_.borderRightWidth),N=f(_.borderBottomWidth);let F;S?y&&j(w(y.rect),A(S.rect))?F=(w(y.rect)+A(S.rect))/2:F=A(S.rect)-x*(Math.max(P(S.el,"start"),k)/2):y?F=w(y.rect)+x*(Math.max(P(y.el,"end"),k)/2):F=b?E?h.right-$-f(_.paddingRight):h.left+M+f(_.paddingLeft):E?h.bottom-N-f(_.paddingBottom):h.top+R+f(_.paddingTop),o(b?{top:((i=I==null?void 0:I.rect.top)!=null?i:h.top+R+f(_.paddingTop))-h.top+c.scrollTop-R,height:(a=I==null?void 0:I.rect.height)!=null?a:h.height-R-N-f(_.paddingTop)-f(_.paddingBottom),left:ja(F-h.left+c.scrollLeft-M,0,c.scrollWidth),width:cp,transform:"translateX(-50%)"}:{left:((s=I==null?void 0:I.rect.left)!=null?s:h.left+M+f(_.paddingLeft))-h.left+c.scrollLeft-M,width:(l=I==null?void 0:I.rect.width)!=null?l:h.width-M-$-f(_.paddingLeft)-f(_.paddingRight),top:ja(F-h.top+c.scrollTop-R,0,c.scrollHeight),height:cp,transform:"translateY(-50%)"})},[e,t,r]),n?u.jsx("div",{className:XS("linePlaceholder"),style:n,"data-puck-line-placeholder":!0}):null},QS=re("DropZone",Rg),eI=({element:e,label:t,override:r})=>e?u.jsx("div",{dangerouslySetInnerHTML:{__html:e.outerHTML}}):u.jsx(Pl,{name:t,children:r}),Jg=e=>u.jsx(Qg,D({},e)),tI=({zoneCompound:e,componentId:t,index:r,dragAxis:n,collisionAxis:o,inDroppableZone:i,itemRef:a})=>{var s,l,c,d;const p=W(H=>H.metadata),f=v.useContext(co),{depth:g=1}=f??{},h=v.useContext(Xe),_=W(Je(H=>{var q;return(q=H.state.indexes.nodes[t])==null?void 0:q.flatData.props})),y=W(H=>{var q;return(q=H.state.indexes.nodes[t])==null?void 0:q.data.type}),S=Ae(),I=v.useMemo(()=>{if(_)return Gp({type:y,props:_});const H=h.getState().previewIndex[e];return t===(H==null?void 0:H.props.id)?{type:H.componentType,props:H.props,previewType:H.type,element:H.element}:null},[S,t,e,y,_]),m=W(H=>I!=null&&I.type?H.config.components[I.type]:null),b=v.useMemo(()=>({renderDropZone:Jg,isEditing:!0,dragRef:null,metadata:D(D({},p),m==null?void 0:m.metadata)}),[p,m==null?void 0:m.metadata]),E=W(H=>H.overrides),x=W(H=>{var q;return((q=H.componentState[t])==null?void 0:q.loadingCount)>0}),A=W(H=>{var q;return((q=H.selectedItem)==null?void 0:q.props.id)===t||!1}),w=J("label-component"),j=J("canvas-noconfig",{type:(l=(s=I==null?void 0:I.type)==null?void 0:s.toString())!=null?l:""});let k=(d=(c=m==null?void 0:m.label)!=null?c:I==null?void 0:I.type.toString())!=null?d:w;const P=v.useMemo(()=>B(D(D({},m==null?void 0:m.defaultProps),I==null?void 0:I.props),{puck:b,editMode:!0}),[m==null?void 0:m.defaultProps,I==null?void 0:I.props,b]),M=v.useMemo(()=>{var H;return{type:(H=I==null?void 0:I.type)!=null?H:y,props:P}},[I==null?void 0:I.type,y,P]),R=Yg({component:M});if(!I)return;const $=m?m.render:()=>u.jsx("div",{style:{padding:48,textAlign:"center"},children:j});let N=I.type;const F="previewType"in I?I.previewType==="insert":!1;return u.jsx(sS,{id:t,componentType:N,zoneCompound:e,depth:g+1,index:r,isLoading:x,isSelected:A,label:k,autoDragAxis:n,userDragAxis:o,inDroppableZone:i,itemRef:a,children:H=>{var q;return m!=null&&m.inline&&!F?u.jsx(lp,{Component:$,componentProps:B(D({},R),{puck:B(D({},R.puck),{dragRef:H})})}):u.jsx("div",{ref:H,children:F?u.jsx(eI,{label:k,override:(q=E.componentItem)!=null?q:E.drawerItem,element:"element"in I&&I.element?I.element:void 0}):u.jsx(lp,{Component:$,componentProps:R})})}})},up=v.memo(tI),Qg=v.forwardRef(function(t,r){const{props:{zone:n,allow:o,disallow:i,style:a,className:s,minEmptyHeight:l="128px",collisionAxis:c,as:d},forwardableProps:p}=Xl(t),f=v.useContext(co),g=Ae(),{areaId:h,depth:_=0,registerLocalZone:y,unregisterLocalZone:S}=f??{},I=W(Je(L=>{var V;return h?(V=L.state.indexes.nodes[h])==null?void 0:V.path:null}));let m=st;h&&n!==st&&(m=`${h}:${n}`);const b=m===st||n===st||h==="root",E=Gt(Xe,L=>L.nextAreaDepthIndex[h||""]),x=W(Je(L=>{var V;return(V=L.state.indexes.zones[m])==null?void 0:V.contentIds})),A=W(Je(L=>{var V;return(V=L.state.indexes.zones[m])==null?void 0:V.type}));v.useEffect(()=>{(!A||A==="dropzone")&&f!=null&&f.registerZone&&(f==null||f.registerZone(m))},[A,g]),v.useEffect(()=>{A==="dropzone"&&m!==st&&console.warn("DropZones have been deprecated in favor of slot fields and will be removed in a future version of Puck. Please see the migration guide: https://www.puckeditor.com/docs/guides/migrations/dropzones-to-slots")},[A]);const w=v.useMemo(()=>x||[],[x]),j=v.useRef(null),k=v.useCallback(L=>Fg(L,{allow:o,disallow:i}),[o,i]),P=Gt(Xe,L=>{var V;const U=(V=L.draggedItem)==null?void 0:V.data.componentType;return k(U)}),M=E||b,R=Gt(Xe,L=>{var V;let U=!0;return U=(V=L.zoneDepthIndex[m])!=null?V:!1,U&&(U=P),U});v.useEffect(()=>(y&&y(m,P||R),()=>{S&&S(m)}),[P,R,m]);const[$,N]=MS(w,m),F=N&&!N.linePlaceholder?1:0,H=$.length===F,q=R&&H,G=v.useContext(Xe);v.useEffect(()=>{const{enabledIndex:L}=G.getState();G.setState({enabledIndex:B(D({},L),{[m]:R})})},[R,G,m]);const Z={id:m,collisionPriority:R?_:0,disabled:!q,collisionDetector:Ig,type:"dropzone",data:{areaId:h,depth:_,isDroppableTarget:P,path:I||[]}},{ref:ae}=Qc(Z),fe=W(L=>(L==null?void 0:L.selectedItem)&&h===(L==null?void 0:L.selectedItem.props.id)),[pe]=OS(j,c),[_e,ne]=AS({zoneCompound:m,userMinEmptyHeight:l,ref:j}),se=v.useCallback(L=>{jl([j,ae,r],L)},[ae]),de=W(L=>L._experimentalVirtualization),K=d??"div",T=de&&((h??nn)===nn&&_===0);return u.jsxs(K,B(D({},p),{className:`${QS({isRootZone:b,hoveringOverArea:M,isEnabled:R,isAreaSelected:fe,hasChildren:w.length>0,isAnimating:ne})}${s?` ${s}`:""}`,ref:se,"data-testid":`dropzone:${m}`,"data-puck-dropzone":m,style:B(D({},a),{"--puck-slot-min-empty-height":_e,backgroundColor:a==null?void 0:a.backgroundColor}),children:[T?u.jsx(KS,{contentIds:$,zoneCompound:m,renderItem:L=>u.jsx(up,{zoneCompound:m,componentId:L.componentId,dragAxis:pe,index:L.index,collisionAxis:c,inDroppableZone:P,itemRef:L.measureRef},L.componentId)}):$.map((L,V)=>u.jsx(up,{zoneCompound:m,componentId:L,dragAxis:pe,index:V,collisionAxis:c,inDroppableZone:P},L)),(N==null?void 0:N.linePlaceholder)&&u.jsx(JS,{zoneRef:j,contentIds:w,index:N.index})]}))}),rI=({config:e,item:t,metadata:r,fieldTransforms:n})=>{const o=e.components[t.type],i=Jl(e,t,s=>u.jsx(Ql,B(D({},s),{config:e,metadata:r,fieldTransforms:n})),n),a=v.useMemo(()=>({areaId:i.id,depth:1}),[i.id]);return u.jsx(ai,{value:a,children:u.jsx(o.render,B(D({},i),{puck:B(D({},i.puck),{renderDropZone:Ml,metadata:D(D({},r),o.metadata)})}))},i.id)},Ml=e=>u.jsx(em,D({},e)),em=v.forwardRef(function(t,r){const{props:{className:n,style:o,zone:i,as:a},forwardableProps:s}=Xl(t),l=v.useContext(co),{areaId:c="root"}=l||{},{config:d,data:p,metadata:f,fieldTransforms:g}=v.useContext(Tl);let h=`${c}:${i}`,_=(p==null?void 0:p.content)||[];v.useEffect(()=>{_||l!=null&&l.registerZone&&(l==null||l.registerZone(h))},[_]);const y=a??"div";return!p||!d?null:(h!==st&&(_=Yp(p,h).zones[h]),u.jsx(y,B(D({},s),{className:n,style:o,ref:r,children:_.map(S=>d.components[S.type]?u.jsx(rI,{config:d,item:S,metadata:f,fieldTransforms:g},S.props.id):null)})))}),Dl=e=>u.jsx(oI,D({},e)),nI=v.forwardRef(function(t,r){const n=v.useContext(co);return(n==null?void 0:n.mode)==="edit"?u.jsx(u.Fragment,{children:u.jsx(Qg,B(D({},t),{ref:r}))}):u.jsx(u.Fragment,{children:u.jsx(em,B(D({},t),{ref:r}))})}),oI=nI,Tl=tn.createContext({config:{components:{}},data:{root:{},content:[]},metadata:{}});function tm({config:e,data:t,metadata:r={},fieldTransforms:n}){var o;const i=n,a=B(D({},t),{root:t.root||{},content:t.content||[]}),s="props"in a.root?a.root.props:a.root,l=(s==null?void 0:s.title)||"",c=B(D({},s),{puck:{renderDropZone:Dl,isEditing:!1,dragRef:null,metadata:r},title:l,editMode:!1,id:"puck-root"}),d=Jl(e,{type:"root",props:c},f=>u.jsx(Mf,B(D({},f),{config:e,metadata:r,fieldTransforms:i})),i),p=v.useMemo(()=>({mode:"render",depth:0}),[]);return(o=e.root)!=null&&o.render?u.jsx(Tl.Provider,{value:{config:e,data:a,metadata:r,fieldTransforms:i},children:u.jsx(ai,{value:p,children:u.jsx(e.root.render,B(D({},d),{children:u.jsx(Ml,{zone:Rs})}))})}):u.jsx(Tl.Provider,{value:{config:e,data:a,metadata:r,fieldTransforms:i},children:u.jsx(ai,{value:p,children:u.jsx(Ml,{zone:Rs})})})}z();z();function iI(e,t,r){return Oe(this,null,function*(){const n=t().state.indexes.nodes[e];if(!n){console.warn(`Warning: Could not find component with id "${e}" to resolve its data. Component may have been removed or the id is invalid.`);return}yield uo(n.data,t,r)})}z();function aI(e,t,r){return Oe(this,null,function*(){const n=ut(e,t().state);if(!n){console.warn(`Warning: Could not find component for selector "${JSON.stringify(e)}" to resolve its data. Component may have been removed or the selector is invalid.`);return}const o=Yn(n);yield uo(o,t,r)})}var dp=(e,t)=>{const r={back:e.history.back,forward:e.history.forward,setHistories:e.history.setHistories,setHistoryIndex:e.history.setHistoryIndex,hasPast:e.history.hasPast(),hasFuture:e.history.hasFuture(),histories:e.history.histories,index:e.history.index},n={appState:Uo(e.state),config:e.config,dispatch:e.dispatch,getPermissions:e.permissions.getPermissions,refreshPermissions:e.permissions.refreshPermissions,resolveDataById:(o,i)=>iI(o,t,i),resolveDataBySelector:(o,i)=>aI(o,t,i),history:r,selectedItem:e.selectedItem||null,getItemBySelector:o=>ut(o,e.state),getItemById:o=>e.state.indexes.nodes[o].data,getSelectorForId:o=>ki(e.state,o),getParentById:o=>{const a=e.state.indexes.nodes[o].parentId;if(a===null)return;const s=e.state.indexes.nodes[a];if(s)return s.data},dictionary:e.dictionary};return n.__private={appState:e.state},n},_u=v.createContext(null),pp=e=>({state:e.state,config:e.config,dispatch:e.dispatch,permissions:e.permissions,history:e.history,selectedItem:e.selectedItem,dictionary:e.dictionary}),sI=e=>{const[t]=v.useState(()=>Nr(()=>dp(pp(e.getState()),e.getState)));return v.useEffect(()=>e.subscribe(r=>pp(r),r=>{t.setState(dp(r,e.getState))}),[]),t};function lI(){return function(t){const r=v.useContext(_u);if(!r)throw new Error("usePuck must be used inside <Puck>.");return ci(r,t??(o=>o))}}function cI(){const e=v.useContext(_u);if(!e)throw new Error("usePuckGet must be used inside <Puck>.");return e.getState}z();z();z();z();z();var uI={ComponentList:"_ComponentList_htktj_1","ComponentList--isExpanded":"_ComponentList--isExpanded_htktj_5","ComponentList-content":"_ComponentList-content_htktj_9","ComponentList-title":"_ComponentList-title_htktj_17","ComponentList-titleIcon":"_ComponentList-titleIcon_htktj_63"},qi=re("ComponentList",uI),rm=({name:e,label:t})=>{var r;const n=W(i=>i.overrides),o=W(i=>i.permissions.getPermissions({type:e}).insert);return v.useEffect(()=>{n.componentItem&&console.warn("The `componentItem` override has been deprecated and renamed to `drawerItem`")},[n]),u.jsx(li.Item,{label:t,name:e,isDragDisabled:!o,children:(r=n.componentItem)!=null?r:n.drawerItem})},Fn=({children:e,title:t,id:r})=>{const n=W(d=>d.config),o=W(d=>d.setUi),i=W(d=>d.state.ui.componentList),{expanded:a=!0}=i[r]||{},s=`puck-drawer-category-${r}`,l=J("drawer-category-collapse",{title:t??""}),c=J("drawer-category-expand",{title:t??""});return u.jsxs("div",{className:qi({isExpanded:a}),children:[t&&u.jsxs("button",{type:"button",className:qi("title"),"aria-expanded":a,"aria-controls":s,onClick:()=>o({componentList:B(D({},i),{[r]:B(D({},i[r]),{expanded:!a})})}),title:a?l:c,children:[u.jsx("div",{children:t}),u.jsx("div",{className:qi("titleIcon"),children:a?u.jsx(sf,{size:12}):u.jsx(Bn,{size:12})})]}),u.jsx("div",{className:qi("content"),id:s,children:u.jsx(li,{children:e||Object.keys(n.components).map(d=>{var p;return u.jsx(rm,{label:(p=n.components[d].label)!=null?p:d,name:d},d)})})})]})};Fn.Item=rm;var dI=()=>{const[e,t]=v.useState(),r=W(i=>i.config),n=W(i=>i.state.ui.componentList),o=J("drawer-category-other");return v.useEffect(()=>{var i,a,s;if(Object.keys(n).length>0){const l=[];let c;c=Object.entries(n).map(([p,f])=>{var g,h;return!f.components||(f.components.forEach(_=>{l.push(_)}),f.visible===!1)?null:u.jsx(Fn,{id:p,title:((h=(g=r.categories)==null?void 0:g[p])==null?void 0:h.title)||f.title||p,children:f.components.map((_,y)=>{var S;const I=r.components[_]||{};return u.jsx(Fn.Item,{label:(S=I.label)!=null?S:_,name:_,index:y},_)})},p)});const d=Object.keys(r.components).filter(p=>l.indexOf(p)===-1);d.length>0&&!((i=n.other)!=null&&i.components)&&((a=n.other)==null?void 0:a.visible)!==!1&&c.push(u.jsx(Fn,{id:"other",title:((s=n.other)==null?void 0:s.title)||o,children:d.map((p,f)=>{var g;const h=r.components[p]||{};return u.jsx(Fn.Item,{name:p,label:(g=h.label)!=null?g:p,index:f},p)})},"other")),t(c)}},[r.categories,r.components,n,o]),e},nm=()=>{const e=W(n=>n.overrides),t=dI(),r=v.useMemo(()=>(e.components&&console.warn("The `components` override has been deprecated and renamed to `drawer`"),e.components||e.drawer||"div"),[e]);return u.jsx(r,{children:t||u.jsx(Fn,{id:"all"})})};z();var pI={BlocksPlugin:"_BlocksPlugin_9af19_1"},fI=re("BlocksPlugin",pI),hI=(e={})=>{var t,r;return{name:"blocks",label:(t=e.label)!=null?t:"Blocks",render:()=>u.jsx("div",{className:fI(),children:u.jsx(nm,{})}),icon:(r=e.icon)!=null?r:u.jsx(qb,{})}};z();z();z();var vI=(e,t)=>Object.keys(e.indexes.zones).filter(r=>r.split(":")[0]===t);z();z();z();z();z();z();z();function gI(e,t){if(typeof e!="string")throw new Error(`Can't get field definition for path (${e}): Path should be a string`);if(!t||typeof t!="object")return;const r=e.split(/\.|\[\d+\]/).filter(Boolean);let n=t,o;for(let i=0;i<r.length;i++){const a=r[i];if(o=n[a],i===r.length-1)return o;if(!o||(o.type!=="object"||!o.objectFields)&&(o.type!=="array"||!o.arrayFields))return;o.type==="object"&&(n=o.objectFields),o.type==="array"&&(n=o.arrayFields)}}var om=(e,t,r)=>{var n;const[o,i]=e.split(":");if(!i)return;const a=(n=r[o])==null?void 0:n.data.type,s=a&&a!==nn?t.components[a]:t.root;return gI(i,s==null?void 0:s.fields)},fp={},mI=(e,t,r)=>{var n;if(((n=r.zones[e])==null?void 0:n.type)!=="slot")return fp;const o=om(e,t,r.nodes);return(o==null?void 0:o.type)!=="slot"?fp:{allow:o.allow,disallow:o.disallow}},im="outline-item",_I="outline-zone",bu=(e,t,r)=>{const n=e.get(t);if(n!==void 0)return n;const o=r();return e.set(t,o),o},Aa=(e,t,r,n,o)=>bu(e,`zone:${t}`,()=>{const i=mI(t,n,o);return Fg(r,i)}),bI=(e,t,r,n,o)=>bu(e,`childZones:${t}`,()=>Object.keys(o.zones).some(i=>i.startsWith(`${t}:`)&&Aa(e,i,r,n,o))),yI=(e,t,r,n)=>bu(e,`subtree:${t}`,()=>{var o;return t===r?!0:(((o=n[t])==null?void 0:o.path)||[]).some(a=>a.split(":")[0]===r)}),am=(e,t)=>r=>{if(r.type!==im)return!1;const n=r.data,o=e.outlineStore.getState().acceptCache,{config:i,state:a}=e.appStore.getState(),s=a.indexes,l=t.kind==="row"?t.itemId:t.zoneCompound.split(":")[0];return yI(o,l,n.itemId,s.nodes)?!1:t.kind==="zone"?Aa(o,t.zoneCompound,n.componentType,i,s):Aa(o,t.zoneCompound,n.componentType,i,s)||bI(o,t.itemId,n.componentType,i,s)};z();var xI=600,sm=()=>{let e=null,t=null;const r=()=>{e!==null&&(clearTimeout(e),e=null),t=null};return Nr((n,o)=>({status:"idle",draggedRow:null,tempExpandedIds:new Set,expandCandidateId:null,indicator:null,drop:null,acceptCache:new Map,startDrag:i=>n({status:"dragging",draggedRow:i,acceptCache:new Map}),setTarget:(i,a)=>{var s,l,c,d;const p=o();((s=p.indicator)==null?void 0:s.targetId)===i.targetId&&((l=p.indicator)==null?void 0:l.position)===i.position&&((c=p.drop)==null?void 0:c.zone)===a.zone&&((d=p.drop)==null?void 0:d.index)===a.index||n({indicator:i,drop:a})},clearTarget:()=>{o().indicator===null&&o().drop===null||n({indicator:null,drop:null})},scheduleExpand:(i,a)=>{t===i||o().tempExpandedIds.has(i)||(r(),t=i,n({expandCandidateId:i}),e=setTimeout(()=>{e=null,t=null,n(s=>({tempExpandedIds:new Set(s.tempExpandedIds).add(i),expandCandidateId:null})),a()},xI))},cancelPendingExpand:()=>{r(),o().expandCandidateId!==null&&n({expandCandidateId:null})},endDrag:()=>{r(),n({status:"dropping",indicator:null,drop:null,expandCandidateId:null})},reset:()=>{r(),n({status:"idle",draggedRow:null,tempExpandedIds:new Set,expandCandidateId:null,indicator:null,drop:null,acceptCache:new Map})}}))},yu=v.createContext(sm()),Xa=()=>v.useContext(yu),xu=e=>Gt(yu,e),kI=({kind:e,zoneCompound:t})=>{const r=Ae(),n=Xa(),o=`${e}:${t}`,i=v.useMemo(()=>am({appStore:r,outlineStore:n},{kind:"zone",zoneCompound:t}),[r,n,t]),{ref:a}=Qc({id:o,type:_I,accept:i,collisionDetector:Ig,data:{kind:"zone",zoneCompound:t}}),s=xu(c=>{var d;return((d=c.indicator)==null?void 0:d.targetId)===o});return v.useMemo(()=>({isDropTarget:s,ref:a}),[s,a])},lm=kI;z();z();var wI={DropLine:"_DropLine_eyz3q_2","DropLine--top":"_DropLine--top_eyz3q_12","DropLine--bottom":"_DropLine--bottom_eyz3q_16","DropLine--outset":"_DropLine--outset_eyz3q_20"},SI=re("DropLine",wI),ku=({edge:e,outset:t})=>u.jsx("div",{className:SI({top:e==="top",bottom:e==="bottom",outset:!!t})});z();z();z();z();var II={"LayerTree-helper":"_LayerTree-helper_1m7e4_2","LayerTree-helperRoot":"_LayerTree-helperRoot_1m7e4_11"},hp=re("LayerTree",II),cm=({zoneCompound:e})=>{const{ref:t,isDropTarget:r}=lm({kind:"empty",zoneCompound:e}),n=J("outline-empty"),[o]=e.split(":"),i=o===nn;return u.jsxs("li",{className:au(hp("helper"),i?hp("helperRoot"):void 0),"data-puck-drop-target":r||void 0,ref:t,children:[n,r&&u.jsx(ku,{edge:"top"})]})};z();z();var zI=({componentType:e,index:t,itemId:r,zoneCompound:n})=>{const o=Ae(),i=Xa(),a=v.useMemo(()=>am({appStore:o,outlineStore:i},{kind:"row",itemId:r,zoneCompound:n}),[o,i,r,n]),s=v.useMemo(()=>cu("y"),[]),{handleRef:l,ref:c,isDragSource:d}=nu({id:r,index:t,group:n,type:im,accept:a,data:{kind:"row",itemId:r,zoneCompound:n,index:t,componentType:e},collisionPriority:1,collisionDetector:s,transition:{duration:0},plugins:_=>[..._,gi.configure({feedback:"clone",dropAnimation:null})]}),{indicatorPosition:p,isExpandCandidate:f,isTempExpanded:g}=xu(_=>{var y;return{indicatorPosition:((y=_.indicator)==null?void 0:y.targetId)===r?_.indicator.position:null,isExpandCandidate:_.expandCandidateId===r,isTempExpanded:_.tempExpandedIds.has(r)}});return{rowRef:v.useCallback(_=>{c(_),l(_)},[c,l]),isDragSource:d,indicatorPosition:p,isExpandCandidate:f,isTempExpanded:g}};z();var EI={Layer:"_Layer_onfgu_1","Layer-inner":"_Layer-inner_onfgu_8","Layer--isSortable":"_Layer--isSortable_onfgu_18","Layer-content":"_Layer-content_onfgu_22","Layer-clickable":"_Layer-clickable_onfgu_29","Layer-caret":"_Layer-caret_onfgu_57","Layer--containsZone":"_Layer--containsZone_onfgu_68","Layer-title":"_Layer-title_onfgu_76","Layer-name":"_Layer-name_onfgu_85","Layer-icon":"_Layer-icon_onfgu_91","Layer-zones":"_Layer-zones_onfgu_101","Layer--isExpanded":"_Layer--isExpanded_onfgu_106","Layer--isSelected":"_Layer--isSelected_onfgu_115","Layer--isExpandCandidate":"_Layer--isExpandCandidate_onfgu_138","Layer--isDragSource":"_Layer--isDragSource_onfgu_143"};z();z();var CI={LayerActions:"_LayerActions_d90t9_2","LayerActions--visible":"_LayerActions--visible_d90t9_18"},jI=re("LayerActions",CI),AI=({node:e,visible:t})=>{const r=W(c=>c.dispatch),n=Xa(),o=W(Je(c=>{const d=ut({index:e.index,zone:e.zoneCompound},c.state),p=c.permissions.getPermissions({item:d});return{delete:p.delete,duplicate:p.duplicate}})),i=J("outline-item-duplicate"),a=J("outline-item-delete"),s=v.useCallback(c=>{c.stopPropagation(),n.getState().status==="idle"&&r({type:"remove",index:e.index,zone:e.zoneCompound})},[r,n,e]),l=v.useCallback(c=>{c.stopPropagation(),n.getState().status==="idle"&&r({type:"duplicate",sourceIndex:e.index,sourceZone:e.zoneCompound})},[r,n,e.index,e.zoneCompound]);return!o.delete&&!o.duplicate?null:u.jsxs("div",{className:jI({visible:t}),children:[o.duplicate&&u.jsx(nt,{onClick:l,title:i,type:"button",children:u.jsx(Gl,{})}),o.delete&&u.jsx(nt,{onClick:s,title:a,type:"button",children:u.jsx(Yl,{})})]})},dr=re("Layer",EI),um=v.forwardRef(function({dataIndex:t,depth:r,isSelected:n,node:o,selectedId:i},a){const s=W(j=>j.dispatch),l=W(j=>{var k,P;return(P=(k=j.state.ui.itemExpanded)==null?void 0:k[o.itemId])!=null?P:!1}),c=Gt(Xe,j=>j.hoveringComponent===o.itemId),d=W(j=>{var k;const P=ut({index:o.index,zone:o.zoneCompound},j.state);return(k=j.permissions.getPermissions({item:P}))==null?void 0:k.drag}),{indicatorPosition:p,isDragSource:f,isExpandCandidate:g,isTempExpanded:h,rowRef:_}=zI({componentType:o.componentType,index:o.index,itemId:o.itemId,zoneCompound:o.zoneCompound}),y=v.useContext(Xe),S=Xa(),I=J("outline-item-collapse"),m=J("outline-item-expand"),b=o.childZones.length>0,E=v.useCallback(j=>{s({type:"setUi",ui:{itemSelector:j}})},[s]),x=l||h,A=p!==null,w=o.childZones.length!==1;return u.jsxs("li",{ref:a,className:dr({containsZone:b,isDragSource:f,isExpandCandidate:g,isExpanded:x,isHovering:c,isSelected:n,isSortable:d}),"data-index":t,"data-puck-layer-tree-id":o.itemId,children:[A&&u.jsx(ku,{edge:p==="before"?"top":"bottom",outset:!0}),u.jsxs("div",{className:dr("inner"),ref:_,onMouseEnter:j=>{j.stopPropagation(),S.getState().status==="idle"&&y.setState({hoveringComponent:o.itemId})},onMouseLeave:j=>{j.stopPropagation(),y.setState({hoveringComponent:null})},children:[u.jsx("div",{className:dr("caret"),children:u.jsx(nt,{onClick:j=>{j.stopPropagation(),S.getState().status==="idle"&&s({type:"setUi",ui:k=>{var P;const M=D({},k.itemExpanded);return(P=k.itemExpanded)!=null&&P[o.itemId]?delete M[o.itemId]:M[o.itemId]=!0,{itemExpanded:M}},recordHistory:!1})},title:l?I:m,type:"button",children:u.jsx(af,{})})}),u.jsxs("div",{className:dr("content"),children:[u.jsx("button",{type:"button",className:dr("clickable"),onClick:()=>{S.getState().status==="idle"&&(E({index:o.index,zone:o.zoneCompound}),y.getState().scrollToComponent(o.itemId))},children:u.jsxs("div",{className:dr("title"),children:[u.jsx("div",{className:dr("icon"),children:o.componentType==="Text"||o.componentType==="Heading"?u.jsx(Da,{}):u.jsx(Jb,{})}),u.jsx("div",{className:dr("name"),children:o.label})]})}),u.jsx(AI,{node:o,visible:c&&!f})]})]}),b&&x&&o.childZones.map(j=>u.jsx("div",{className:dr("zones"),children:u.jsx(hm,{depth:w?r+1:r,selectedId:i,tree:w?j:B(D({},j),{label:void 0})})},j.zoneCompound))]})});z();var dm={LayerTree:"_LayerTree_o5tyt_1","LayerTree--nested":"_LayerTree--nested_o5tyt_12"},PI=re("LayerTree",dm),MI=({depth:e,selectedId:t,tree:r})=>u.jsxs("ul",{className:PI({nested:e>0}),children:[r.items.length===0&&u.jsx(cm,{zoneCompound:r.zoneCompound}),r.items.map(n=>u.jsx(um,{depth:e,isSelected:t===n.itemId,node:n,selectedId:t},n.itemId))]});z();var DI=re("LayerTree",dm),pm=32,TI=8,fm=new Map,OI=e=>{var t;return(t=fm.get(e))!=null?t:pm},LI=(e,t)=>{t<=0||fm.set(e,t)},RI=e=>{var t;let r=(t=e==null?void 0:e.parentElement)!=null?t:null;for(;r;){const{overflow:n,overflowY:o}=getComputedStyle(r);if([n,o].some(i=>/auto|scroll/.test(i)))return r;r=r.parentElement}return null},FI=({depth:e,selectedId:t,tree:r})=>{const n=v.useRef(null),o=xu(g=>{var h;return((h=g.draggedRow)==null?void 0:h.zoneCompound)===r.zoneCompound?g.draggedRow.index:null}),i=v.useCallback(g=>{const h=ou(g);return o!==null&&!h.includes(o)&&(h.push(o),h.sort((_,y)=>_-y)),h},[o]),a=gg({count:r.items.length,estimateSize:g=>OI(r.items[g].itemId),getItemKey:g=>r.items[g].itemId,getScrollElement:()=>RI(n.current),overscan:TI,rangeExtractor:i,measureElement:g=>{const h=Math.ceil(g.getBoundingClientRect().height),_=g.dataset.puckLayerTreeId;return _&&LI(_,h),h||pm}}),s=a.getVirtualItems(),l=a.getTotalSize(),c=[];let d=0,p=-1;s.forEach(g=>{const h=r.items[g.index],_=Math.max(g.start-d,0);_>0&&c.push(u.jsx("li",{"aria-hidden":"true",style:{height:`${_}px`}},`gap:${r.zoneCompound}:${p}:${g.index}`)),c.push(u.jsx(um,{dataIndex:g.index,depth:e,isSelected:t===h.itemId,node:h,ref:a.measureElement,selectedId:t},h.itemId)),d=g.end,p=g.index});const f=Math.max(l-d,0);return f>0&&c.push(u.jsx("li",{"aria-hidden":"true",style:{height:`${f}px`}},`gap:${r.zoneCompound}:${p}:end`)),u.jsxs("ul",{className:DI({nested:e>0}),ref:n,children:[r.items.length===0&&u.jsx(cm,{zoneCompound:r.zoneCompound}),c]})};z();var NI={"LayerTree-zoneTitle":"_LayerTree-zoneTitle_fvhlh_2","LayerTree-zoneIcon":"_LayerTree-zoneIcon_fvhlh_19"},vp=re("LayerTree",NI),BI=25,$I=({label:e,zoneCompound:t})=>{const{ref:r,isDropTarget:n}=lm({kind:"label",zoneCompound:t});return u.jsxs("div",{className:vp("zoneTitle"),"data-puck-drop-target":n||void 0,ref:r,children:[u.jsx("div",{className:vp("zoneIcon"),children:u.jsx(lf,{})}),e,n&&u.jsx(ku,{edge:"bottom"})]})},hm=({depth:e,selectedId:t,tree:r})=>{const n=e===0&&r.items.length>=BI;return u.jsxs(u.Fragment,{children:[r.label&&u.jsx($I,{label:r.label,zoneCompound:r.zoneCompound}),n?u.jsx(FI,{depth:e,selectedId:t,tree:r}):u.jsx(MI,{depth:e,selectedId:t,tree:r})]})};z();z();z();function HI(e,t){return Object.keys(t).some(r=>r.startsWith(`${e}:`))}var qI=2,WI=60,VI=(e,t)=>{let r,n=0,o=0;const i=()=>{var a;const s=(a=xt())==null?void 0:a.querySelector(`[data-puck-component="${e}"]`),l=s?s.getBoundingClientRect().top:null;if(n=l===r?n+1:0,r=l,o+=1,n>=qI||o>=WI){t(e);return}requestAnimationFrame(i)};requestAnimationFrame(i)},vm=e=>{if(typeof document>"u")return;const t=document.getElementById("preview-frame");e?t==null||t.setAttribute("data-puck-outline-dragging","true"):t==null||t.removeAttribute("data-puck-outline-dragging")},ZI=(e,t)=>{const r=e.operation.source,n=r==null?void 0:r.data;if(!r||!n)return;const o=t.appStore.getState(),i=ut({zone:n.zoneCompound,index:n.index},o.state);if(!i||!o.permissions.getPermissions({item:i}).drag){e.preventDefault();return}t.outlineDndStore.getState().startDrag({itemId:n.itemId,zoneCompound:n.zoneCompound,index:n.index,componentType:n.componentType}),vm(!0),o.dispatch({type:"setUi",ui:{isDragging:!0},recordHistory:!1})},gp=(e,t,r)=>{var n,o;const i=r.outlineDndStore.getState(),a=i.draggedRow;if(!a)return;const s=e.operation.target;if(!s){i.cancelPendingExpand(),i.clearTarget();return}const l=s.data;if(l.kind==="zone"){i.cancelPendingExpand(),i.setTarget({targetId:s.id.toString(),position:"inside"},{zone:l.zoneCompound,index:0});return}const{config:c,state:d}=r.appStore.getState(),p=d.indexes,f=i.acceptCache;if(Aa(f,l.zoneCompound,a.componentType,c,p)){const _=(n=t.collisionObserver.collisions[0])==null?void 0:n.data,y=uu(_==null?void 0:_.direction);i.setTarget({targetId:s.id.toString(),position:y},{zone:l.zoneCompound,index:du({position:y,sourceIndex:a.index,targetIndex:l.index,isSameZone:l.zoneCompound===a.zoneCompound})})}else i.clearTarget();const g=!!((o=d.ui.itemExpanded)!=null&&o[l.itemId])||i.tempExpandedIds.has(l.itemId),h=HI(l.itemId,p.zones);!g&&h?i.scheduleExpand(l.itemId,()=>{requestAnimationFrame(()=>t.collisionObserver.forceUpdate(!0))}):i.cancelPendingExpand()},UI=(e,t)=>{const{source:r}=e.operation,n=t.outlineDndStore.getState(),o=n.draggedRow,i=e.canceled?null:n.drop,a=t.appStore.getState().dispatch;if(vm(!1),o&&i){$g(o.itemId,{zone:o.zoneCompound,index:o.index},{zone:i.zone,index:i.index},t.appStore);const l=i.zone!==o.zoneCompound||i.index!==o.index;a({type:"setUi",ui:{itemSelector:{zone:i.zone,index:i.index},isDragging:!1},recordHistory:l}),VI(o.itemId,t.scrollToComponent)}else a({type:"setUi",ui:{isDragging:!1},recordHistory:!1});n.endDrag();const s=()=>t.outlineDndStore.getState().reset();if(!r||r.status==="idle")s();else{const l=wt(()=>{r.status==="idle"&&(s(),l==null||l())})}},GI=[],YI=({children:e})=>{const t=Ae(),r=v.useContext(Xe),[n]=v.useState(()=>sm()),o=W(s=>{var l,c;return(c=(l=s.dnd)==null?void 0:l.disableOutlineDrag)!=null?c:!1}),i=lu({mouse:[new ir.Distance({value:5})]}),a=v.useMemo(()=>({outlineDndStore:n,appStore:t,scrollToComponent:s=>r.getState().scrollToComponent(s)}),[n,t,r]);return u.jsx(yu.Provider,{value:n,children:u.jsx(Kc,{sensors:o?GI:i,onBeforeDragStart:s=>{ZI(s,a)},onDragOver:(s,l)=>{s.preventDefault(),gp(s,l,a)},onDragMove:(s,l)=>{gp(s,l,a)},onDragEnd:s=>{UI(s,a)},children:e})})};z();var KI={LayerTreeRoot:"_LayerTreeRoot_1qowl_1"};z();var XI=e=>{const t={};return Object.keys(e).forEach(r=>{const[n]=r.split(":");n&&(t[n]||(t[n]=[]),t[n].push(r))}),t},JI=(e,t,r,n)=>{var o,i;if(n!==void 0)return n;const[,a]=e.split(":");if(a)return(i=(o=om(e,r,t))==null?void 0:o.label)!=null?i:a},QI=({config:e,itemId:t,index:r,nodes:n,zoneCompound:o,zones:i,zonesByParent:a,componentFallbackLabel:s})=>{var l,c,d,p;const f=n[t],g=(c=(l=f==null?void 0:f.data.type)==null?void 0:l.toString())!=null?c:s,h=(p=(d=e.components[g])==null?void 0:d.label)!=null?p:g;return{childZones:(a[t]||[]).map(y=>gm({config:e,nodes:n,zoneCompound:y,zones:i,zonesByParent:a})),componentType:g,index:r,itemId:t,label:h,zoneCompound:o}},gm=({config:e,label:t,nodes:r,zoneCompound:n,zones:o,zonesByParent:i=XI(o),componentFallbackLabel:a})=>{var s,l;return{items:((l=(s=o[n])==null?void 0:s.contentIds)!=null?l:[]).map((d,p)=>QI({config:e,itemId:d,index:p,nodes:r,zoneCompound:n,zones:o,zonesByParent:i})),label:JI(n,r,e,t),zoneCompound:n}},ez=re("LayerTreeRoot",KI),tz=({selectedId:e,trees:t})=>{const r=W(n=>{var o,i;return(i=(o=n.dnd)==null?void 0:o.disableOutlineDrag)!=null?i:!1});return u.jsx(YI,{children:u.jsx("div",{className:ez(),"data-puck-dnd-disabled":r||void 0,children:t.map(n=>u.jsx(hm,{depth:0,selectedId:e,tree:n},n.zoneCompound))})})};z();z();var rz={CollapseAll:"_CollapseAll_1r4cy_1","CollapseAll-icon":"_CollapseAll-icon_1r4cy_5","CollapseAll--visible":"_CollapseAll--visible_1r4cy_10"},mp=re("CollapseAll",rz);function nz({className:e}){const t=W(i=>{var a;return Object.keys((a=i.state.ui.itemExpanded)!=null?a:{}).length>0}),r=W(i=>i.dispatch),n=J("outline-header-collapseall"),o=()=>{r({type:"setUi",ui:{itemExpanded:{}}})};return u.jsx("div",{className:au(mp({visible:t}),e),children:u.jsx(nt,{title:n,onClick:o,children:u.jsx(Lb,{className:mp("icon")})})})}var oz=nz;z();z();var iz={OutlineHeader:"_OutlineHeader_ntv8r_1"},az=re("OutlineHeader",iz),sz=({children:e,title:t})=>{const r=J("outline-header-title");return u.jsxs("div",{className:az(),children:[u.jsx(Ka,{rank:"2",size:"xs",children:r??t}),e]})},lz=sz;z();var cz={OutlineWrapper:"_OutlineWrapper_b9ln0_1","OutlineWrapper-collapseAll":"_OutlineWrapper-collapseAll_b9ln0_9","OutlineWrapper-layers":"_OutlineWrapper-layers_b9ln0_15"},Ol=re("OutlineWrapper",cz),uz=({children:e})=>u.jsx("div",{className:Ol(),children:e}),mm=()=>{const e=W(c=>c.overrides.outline),t=W(c=>c.config),r=W(c=>c.state.indexes.nodes),n=W(c=>c.state.indexes.zones),o=W(c=>{var d;return((d=c.selectedItem)==null?void 0:d.props.id)||null}),i=J("label-component"),a=W(Je(c=>vI(c.state,"root"))),s=v.useMemo(()=>a.map(c=>gm({config:t,label:a.length===1?"":c.split(":")[1],nodes:r,zoneCompound:c,zones:n,componentFallbackLabel:i})),[t,r,a,n,i]),l=v.useMemo(()=>e||uz,[e]);return u.jsxs(l,{children:[u.jsx(lz,{children:u.jsx(oz,{className:Ol("collapseAll")})}),u.jsx("div",{className:Ol("layers"),children:u.jsx(tz,{selectedId:o,trees:s})})]})};z();var dz={OutlinePlugin:"_OutlinePlugin_1ylsc_1"},pz=re("OutlinePlugin",dz),fz=(e={})=>{var t,r;return{name:"outline",label:(t=e.label)!=null?t:"Outline",render:()=>u.jsx("div",{className:pz(),children:u.jsx(mm,{})}),icon:(r=e.icon)!=null?r:u.jsx(lf,{})}};z();z();z();var hz={Breadcrumbs:"_Breadcrumbs_8c6w5_1","Breadcrumbs-breadcrumbLabel":"_Breadcrumbs-breadcrumbLabel_8c6w5_7","Breadcrumbs-breadcrumb":"_Breadcrumbs-breadcrumb_8c6w5_7"};z();var vz=e=>{const t=W(s=>{var l;return(l=s.selectedItem)==null?void 0:l.props.id}),r=W(s=>s.config),n=W(s=>{var l;return(l=s.state.indexes.nodes[t])==null?void 0:l.path}),o=Ae(),i=J("label-page"),a=J("label-component");return v.useMemo(()=>{const s=(n==null?void 0:n.map(l=>{var c,d,p,f;const[g]=l.split(":");if(g==="root")return{label:((c=r==null?void 0:r.root)==null?void 0:c.label)||i,selector:null};const h=o.getState().state.indexes.nodes[g],_=h.path[h.path.length-1],S=(((d=o.getState().state.indexes.zones[_])==null?void 0:d.contentIds)||[]).indexOf(g);return{label:h?(f=(p=r.components[h.data.type])==null?void 0:p.label)!=null?f:h.data.type:a,selector:h?{index:S,zone:h.path[h.path.length-1]}:null}}))||[];return e?s.slice(s.length-e):s},[n,e,i,a])},Cs=re("Breadcrumbs",hz),_m=({children:e,numParents:t=1})=>{const r=W(o=>o.setUi),n=vz(t);return n.length===0?null:u.jsxs("div",{className:Cs(),children:[n.map((o,i)=>u.jsxs("div",{className:Cs("breadcrumb"),children:[u.jsx("button",{type:"button",className:Cs("breadcrumbLabel"),onClick:()=>r({itemSelector:o.selector}),children:o.label}),u.jsx(af,{size:16})]},i)),e]})};z();z();var gz={PuckFields:"_PuckFields_1tz2l_1","PuckFields--isLoading":"_PuckFields--isLoading_1tz2l_6","PuckFields-loadingOverlay":"_PuckFields-loadingOverlay_1tz2l_10","PuckFields-loadingOverlayInner":"_PuckFields-loadingOverlayInner_1tz2l_25","PuckFields-field":"_PuckFields-field_1tz2l_32","PuckFields-rows":"_PuckFields-rows_1tz2l_37","PuckFields--wrapFields":"_PuckFields--wrapFields_1tz2l_41"},Wo=re("PuckFields",gz),wu=e=>{var t;return e.fields.id===(((t=e.selectedItem)==null?void 0:t.props.id)||"root")},mz=(e,t)=>(r,n)=>Oe(null,null,function*(){const{dispatch:o,state:i,selectedItem:a,resolveComponentData:s}=t.getState(),{data:l,ui:c}=i,{itemSelector:d}=c,p=l.root.props||l.root,f=a?a.props:p,g=B(D({},f),{[e]:r});if(a&&d){const h=yield s(B(D({},a),{props:g}),"replace"),_=ki(t.getState().state,a.props.id);if(!_)return;o({type:"replace",destinationIndex:_.index,destinationZone:_.zone||st,data:h.node,ui:n});return}if(l.root.props){o({type:"replaceRoot",root:(yield s(B(D({},l.root),{props:g}),"replace")).node,ui:D(D({},c),n),recordHistory:!0});return}o({type:"setData",data:{root:g}})}),_z=({fieldName:e})=>{const t=W(c=>c.overrides.fieldTypes),r=W(c=>c.fields.fields[e]),n=W(c=>((c.selectedItem?c.selectedItem.readOnly:c.state.data.root.readOnly)||{})[e]),o=W(c=>r?c.selectedItem?`${c.selectedItem.props.id}_${r.type}_${e}`:`root_${r.type}_${e}`:null),i=W(Je(c=>{const{selectedItem:d,permissions:p}=c;return d?p.getPermissions({item:d}):p.getPermissions({root:!0})})),a=Ae(),s=v.useCallback(mz(e,a),[e]),l=v.useContext(xi.ctx);return v.useEffect(()=>a.subscribe(c=>{var d;return(d=c.getCurrentData().props)==null?void 0:d[e]},c=>{l.setState({[e]:c})}),[a,l]),!o||!so(t,r)?null:u.jsx(bg,{className:Wo("field"),collapsible:vu(r,t),children:u.jsx(Ag,{field:r,name:e,id:o,readOnly:!i.edit||n,onChange:s})},o)},bz=({fieldName:e})=>{const t=Ae(),r=v.useMemo(()=>{var n;const o=(n=t.getState().getCurrentData().props)==null?void 0:n[e];return{[e]:o}},[]);return u.jsx(xi.Provider,{value:r,children:u.jsx(_z,{fieldName:e})})},yz=v.memo(bz),xz=({children:e})=>u.jsx(u.Fragment,{children:e}),kz=({fields:e})=>u.jsx(u.Fragment,{children:Object.values(e)}),wz=({fields:e})=>{const t=W(wu),r=W(o=>{var i,a;return(a=o.getComponentConfig((i=o.selectedItem)==null?void 0:i.type))==null?void 0:a.renderFields}),n=r??kz;return u.jsx("div",{className:Wo("rows"),children:t&&u.jsx(n,{fields:e})})},Sz=({children:e})=>{const t=Ae(),r=W(o=>o.state.ui.fieldTab),n=v.useCallback((o,{reason:i})=>{const a=t.getState();i==="missing"&&!wu(a)||a.state.ui.fieldTab!==o&&a.dispatch({type:"setUi",ui:{fieldTab:o}})},[t]);return u.jsx(B2,{value:r,onChange:n,children:e})},Iz=({wrapFields:e=!0})=>{const t=W(f=>f.overrides),r=W(f=>{var g,h;const _=f.selectedItem?(g=f.componentState[f.selectedItem.props.id])==null?void 0:g.loadingCount:(h=f.componentState.root)==null?void 0:h.loadingCount;return(_??0)>0}),n=W(Je(f=>f.state.ui.itemSelector)),o=W(f=>{var g;return(g=f.selectedItem)==null?void 0:g.props.id}),i=Ae();Oy(i,o);const a=W(wu),s=W(f=>f.fields.loading),l=W(Je(f=>{const{fields:g}=f.fields;return Object.keys(g).filter(h=>so(f.overrides.fieldTypes,g[h]))})),c=v.useMemo(()=>{const f={};return a&&l.forEach(g=>{f[g]=u.jsx(yz,{fieldName:g},g)}),f},[a,l]),d=s||r,p=v.useMemo(()=>t.fields||xz,[t]);return u.jsxs("form",{className:Wo({wrapFields:e}),onSubmit:f=>{f.preventDefault()},children:[u.jsx(Sz,{children:u.jsx(p,{isLoading:d,itemSelector:n,fields:c,children:u.jsx(wz,{fields:c})})}),d&&u.jsx("div",{className:Wo("loadingOverlay"),children:u.jsx("div",{className:Wo("loadingOverlayInner"),children:u.jsx(cn,{size:16})})})]})},Su=v.memo(Iz);z();var zz={FieldsPlugin:"_FieldsPlugin_1q574_1","FieldsPlugin-header":"_FieldsPlugin-header_1q574_7"},_p=re("FieldsPlugin",zz),Ez=()=>{const e=J("label-page"),t=W(r=>{var n,o;const i=r.selectedItem;return i?(o=(n=r.config.components[i.type])==null?void 0:n.label)!=null?o:i.type:null});return t??e},Cz=({desktopSideBar:e="right",label:t,icon:r}={})=>({name:"fields",label:t??"Fields",render:()=>u.jsxs("div",{className:_p(),children:[u.jsx("div",{className:_p("header"),children:u.jsx(_m,{numParents:2,children:u.jsx(Ez,{})})}),u.jsx(Su,{})]}),icon:r??u.jsx(cy,{}),mobileOnly:e==="right"});z();z();z();z();z();var jz=`@import "https://cdn.puck.run/editor/inter.css";

/* styles/color.css */
@layer puck-tokens {
  :root {
    --puck-color-rose-01: #4a001c;
    --puck-color-rose-02: #670833;
    --puck-color-rose-03: #87114c;
    --puck-color-rose-04: #a81a66;
    --puck-color-rose-05: #bc5089;
    --puck-color-rose-06: #cc7ca5;
    --puck-color-rose-07: #d89aba;
    --puck-color-rose-08: #e3b8cf;
    --puck-color-rose-09: #efd6e3;
    --puck-color-rose-10: #f6eaf1;
    --puck-color-rose-11: #faf4f8;
    --puck-color-rose-12: #fef8fc;
    --puck-color-azure-01: #00175d;
    --puck-color-azure-02: #002c77;
    --puck-color-azure-03: #014292;
    --puck-color-azure-04: #0158ad;
    --puck-color-azure-05: #3479be;
    --puck-color-azure-06: #6499cf;
    --puck-color-azure-07: #88b0da;
    --puck-color-azure-08: #abc7e5;
    --puck-color-azure-09: #cfdff0;
    --puck-color-azure-10: #e7eef7;
    --puck-color-azure-11: #f3f6fb;
    --puck-color-azure-12: #f7faff;
    --puck-color-green-01: #002000;
    --puck-color-green-02: #043604;
    --puck-color-green-03: #084e08;
    --puck-color-green-04: #0c680c;
    --puck-color-green-05: #1d882f;
    --puck-color-green-06: #2faa53;
    --puck-color-green-07: #56c16f;
    --puck-color-green-08: #7dd78b;
    --puck-color-green-09: #b8e8bf;
    --puck-color-green-10: #ddf3e0;
    --puck-color-green-11: #eff8f0;
    --puck-color-green-12: #f3fcf4;
    --puck-color-yellow-01: #211000;
    --puck-color-yellow-02: #362700;
    --puck-color-yellow-03: #4c4000;
    --puck-color-yellow-04: #645a00;
    --puck-color-yellow-05: #877614;
    --puck-color-yellow-06: #ab9429;
    --puck-color-yellow-07: #bfac4e;
    --puck-color-yellow-08: #d4c474;
    --puck-color-yellow-09: #e6deb1;
    --puck-color-yellow-10: #f3efd9;
    --puck-color-yellow-11: #f9f7ed;
    --puck-color-yellow-12: #fcfaf0;
    --puck-color-red-01: #4c0000;
    --puck-color-red-02: #6a0a10;
    --puck-color-red-03: #8a1422;
    --puck-color-red-04: #ac1f35;
    --puck-color-red-05: #bf5366;
    --puck-color-red-06: #ce7e8e;
    --puck-color-red-07: #d99ca8;
    --puck-color-red-08: #e4b9c2;
    --puck-color-red-09: #efd7db;
    --puck-color-red-10: #f6eaec;
    --puck-color-red-11: #faf4f5;
    --puck-color-red-12: #fff9fa;
    --puck-color-grey-01: #181818;
    --puck-color-grey-02: #292929;
    --puck-color-grey-03: #404040;
    --puck-color-grey-04: #5a5a5a;
    --puck-color-grey-05: #767676;
    --puck-color-grey-06: #949494;
    --puck-color-grey-07: #ababab;
    --puck-color-grey-08: #c3c3c3;
    --puck-color-grey-09: #dcdcdc;
    --puck-color-grey-10: #efefef;
    --puck-color-grey-11: #f5f5f5;
    --puck-color-grey-12: #fafafa;
    --puck-color-black: #000000;
    --puck-color-white: #ffffff;
  }
}

/* styles/tokens.css */
@layer puck-tokens {
  :root {
    --puck-color-surface: var(--puck-color-white);
    --puck-color-surface-muted: var(--puck-color-grey-11);
    --puck-color-surface-subtle: var(--puck-color-grey-12);
    --puck-color-surface-inverse: var(--puck-color-grey-01);
    --puck-color-border: var(--puck-color-grey-09);
    --puck-color-border-hover: var(--puck-color-grey-05);
    --puck-color-border-muted: var(--puck-color-grey-10);
    --puck-color-border-inverse: var(--puck-color-grey-05);
    --puck-color-text: var(--puck-color-black);
    --puck-color-text-secondary: var(--puck-color-grey-04);
    --puck-color-text-muted: var(--puck-color-grey-05);
    --puck-color-text-subtle: var(--puck-color-grey-07);
    --puck-color-text-inverse: var(--puck-color-white);
    --puck-opacity-text-inverse: 0.75;
    --puck-color-interactive: var(--puck-color-azure-04);
    --puck-color-interactive-hover: var(--puck-color-azure-03);
    --puck-color-interactive-active: var(--puck-color-azure-02);
    --puck-color-interactive-subtle: var(--puck-color-azure-10);
    --puck-color-interactive-soft: var(--puck-color-azure-11);
    --puck-color-interactive-soft-hover: var(--puck-color-azure-12);
    --puck-color-interactive-neutral-hover: var(--puck-color-grey-10);
    --puck-color-interactive-inverse-hover: var(--puck-color-azure-06);
    --puck-color-interactive-inverse-active: var(--puck-color-azure-07);
    --puck-color-focus-ring: var(--puck-color-azure-05);
    --puck-color-selection-bg: color-mix( in srgb, var(--puck-color-azure-09) 30%, transparent );
    --puck-color-selection-border: var(--puck-color-azure-08);
    --puck-color-line-placeholder: var(--puck-color-azure-06);
    --puck-color-highlight: var(--puck-color-rose-07);
    --puck-color-bg-disabled: var(--puck-color-grey-07);
    --puck-color-text-disabled: var(--puck-color-grey-03);
    --puck-color-overlay-backdrop: color-mix( in srgb, var(--puck-color-black) 75%, transparent );
    --puck-space-1: 4px;
    --puck-space-2: 8px;
    --puck-space-3: 12px;
    --puck-space-4: 16px;
    --puck-space-5: 24px;
    --puck-space-chrome-gutter: var(--puck-space-4);
    --puck-radius-none: 0;
    --puck-radius-xs: 2px;
    --puck-radius-s: 3px;
    --puck-radius-m: 4px;
    --puck-radius-l: 8px;
    --puck-radius-pill: 30px;
    --puck-radius-round: 100%;
    --puck-border-width-hairline: 0.5px;
    --puck-border-width-regular: 1px;
    --puck-border-width-focus: 2px;
    --puck-border-width-strong: 4px;
    --puck-duration-fast: 50ms;
    --puck-duration-medium: 150ms;
    --puck-duration-slow: 250ms;
    --puck-ease-exit: ease-in;
    --puck-ease-emphasized: ease-in-out;
    --puck-ease-entrance: ease-out;
    --puck-font-weight-regular: 400;
    --puck-font-weight-medium: 500;
    --puck-font-weight-semibold: 600;
    --puck-font-weight-bold: 700;
    --puck-font-weight-heavy: 800;
    --puck-letter-spacing-ui: 0.05ch;
    --puck-letter-spacing-heading: 0.08ch;
    --puck-icon-size-xs: 14px;
    --puck-icon-size-s: 16px;
    --puck-icon-size-m: 18px;
    --puck-icon-size-l: 24px;
    --puck-space-m-unitless: 24;
    --puck-user-sidebar-left-width: var(--puck-sidebar-width);
    --puck-user-sidebar-right-width: var(--puck-sidebar-width);
    --puck-slot-min-empty-height: 128px;
    --puck-line-placeholder-width: 2px;
  }
}

/* styles/typography.css */
@layer puck-tokens {
  :root {
    --puck-font-size-scale-base-unitless: 12;
    --puck-font-size-xxxs-unitless: 12;
    --puck-font-size-xxs-unitless: 14;
    --puck-font-size-xs-unitless: 16;
    --puck-font-size-s-unitless: 18;
    --puck-font-size-m-unitless: 21;
    --puck-font-size-l-unitless: 24;
    --puck-font-size-xl-unitless: 28;
    --puck-font-size-xxl-unitless: 36;
    --puck-font-size-xxxl-unitless: 48;
    --puck-font-size-xxxxl-unitless: 56;
    --puck-font-size-xxxs: calc( 1rem * var(--puck-font-size-xxxs-unitless) / 16 );
    --puck-font-size-xxs: calc(1rem * var(--puck-font-size-xxs-unitless) / 16);
    --puck-font-size-xs: calc(1rem * var(--puck-font-size-xs-unitless) / 16);
    --puck-font-size-s: calc(1rem * var(--puck-font-size-s-unitless) / 16);
    --puck-font-size-m: calc(1rem * var(--puck-font-size-m-unitless) / 16);
    --puck-font-size-l: calc(1rem * var(--puck-font-size-l-unitless) / 16);
    --puck-font-size-xl: calc(1rem * var(--puck-font-size-xl-unitless) / 16);
    --puck-font-size-xxl: calc(1rem * var(--puck-font-size-xxl-unitless) / 16);
    --puck-font-size-xxxl: calc( 1rem * var(--puck-font-size-xxxl-unitless) / 16 );
    --puck-font-size-xxxxl: calc( 1rem * var(--puck-font-size-xxxxl-unitless) / 16 );
    --puck-font-size-base: var(--puck-font-size-xs);
    --puck-line-height-reset: 1;
    --puck-line-height-xs: calc( var(--puck-space-m-unitless) / var(--puck-font-size-m-unitless) );
    --puck-line-height-s: calc( var(--puck-space-m-unitless) / var(--puck-font-size-s-unitless) );
    --puck-line-height-m: calc( var(--puck-space-m-unitless) / var(--puck-font-size-xs-unitless) );
    --puck-line-height-l: calc( var(--puck-space-m-unitless) / var(--puck-font-size-xxs-unitless) );
    --puck-line-height-xl: calc( var(--puck-space-m-unitless) / var(--puck-font-size-scale-base-unitless) );
    --puck-line-height-base: var(--puck-line-height-m);
    --puck-fallback-font-stack:
      -apple-system,
      BlinkMacSystemFont,
      Segoe UI,
      Helvetica Neue,
      sans-serif,
      Apple Color Emoji,
      Segoe UI Emoji,
      Segoe UI Symbol;
    --puck-font-family: Inter, var(--puck-fallback-font-stack);
    --puck-font-family-monospaced:
      ui-monospace,
      "Cascadia Code",
      "Source Code Pro",
      Menlo,
      Consolas,
      "DejaVu Sans Mono",
      monospace;
  }
  @supports (font-variation-settings: normal) {
    :root {
      --puck-font-family: InterVariable, var(--puck-fallback-font-stack);
    }
  }
}

/* bundle/core.css */
:root {
  --_puck-styles-loaded: "true";
}
#frame-root {
  height: 1px;
  min-height: 100vh;
}
[data-puck-entry] {
  position: relative;
  z-index: 0;
}

/* bundle/index.css */

/* css-module:/home/runner/work/puck/puck/packages/core/components/ActionBar/styles.module.css/#css-module-data */
._ActionBar_gr1cb_1 {
  align-items: center;
  cursor: default;
  display: flex;
  width: auto;
  padding-top: var(--puck-actionbar-space-y, var(--puck-space-1));
  padding-bottom: var(--puck-actionbar-space-y, var(--puck-space-1));
  padding-inline-start: var(--puck-actionbar-space-x, 0);
  padding-inline-end: var(--puck-actionbar-space-x, 0);
  border-radius: var(--puck-actionbar-radius, var(--puck-radius-l));
  background: var(--puck-actionbar-color-bg, var(--puck-color-surface-inverse));
  color: var(--puck-color-text-inverse);
  font-family: var(--puck-font-family);
  min-height: 26px;
}
._ActionBar-label_gr1cb_17 {
  color: var(--puck-actionbar-color-text, var(--puck-color-text-inverse));
  font-size: var(--puck-actionbar-font-size, var(--puck-font-size-xxxs));
  opacity: var(--puck-actionbar-opacity-text, var(--puck-opacity-text-inverse));
  font-weight: var(--puck-font-weight-medium);
  padding-inline-start: var(--puck-space-2);
  padding-inline-end: var(--puck-space-2);
  margin-inline-start: var(--puck-space-1);
  margin-inline-end: var(--puck-space-1);
  text-overflow: ellipsis;
  white-space: nowrap;
}
._ActionBarAction_gr1cb_30 + ._ActionBar-label_gr1cb_17 {
  padding-inline-start: 0;
}
._ActionBar-label_gr1cb_17 + ._ActionBarAction_gr1cb_30 {
  margin-inline-start: calc(var(--puck-space-1) * -1);
}
._ActionBar-group_gr1cb_38 {
  align-items: center;
  border-inline-start: var(--puck-border-width-hairline) solid var(--puck-actionbar-color-separator, var(--puck-color-border-inverse));
  display: flex;
  height: 100%;
  padding-inline-start: var(--puck-space-1);
  padding-inline-end: var(--puck-space-1);
}
._ActionBar-group_gr1cb_38:first-of-type {
  border-inline-start: 0;
}
._ActionBar-group_gr1cb_38:empty {
  display: none;
}
._ActionBarAction_gr1cb_30 {
  background: transparent;
  border: none;
  color: var(--puck-actionbar-color-text, var(--puck-color-text-inverse));
  cursor: pointer;
  padding: var(--puck-actionbar-action-space, 6px);
  margin-inline-start: var(--puck-space-1);
  margin-inline-end: var(--puck-space-1);
  border-radius: var(--puck-radius-m);
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: var(--puck-actionbar-opacity-text, var(--puck-opacity-text-inverse));
  transition: color var(--puck-duration-fast) var(--puck-ease-exit), opacity var(--puck-duration-fast) var(--puck-ease-exit);
}
._ActionBarAction--disabled_gr1cb_74 {
  cursor: auto;
  color: var( --puck-actionbar-color-action-disabled, var(--puck-color-text-inverse) );
  opacity: var(--puck-actionbar-opacity-action-disabled, 0.54);
}
._ActionBarAction--grab_gr1cb_83 {
  cursor: grab;
  touch-action: none;
}
._ActionBarAction-icon_gr1cb_88 {
  height: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
  width: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
}
._ActionBarAction_gr1cb_30 svg {
  max-width: none !important;
}
._ActionBarAction_gr1cb_30:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: calc(var(--puck-border-width-focus) * -1);
}
@media (hover: hover) and (pointer: fine) {
  ._ActionBarAction_gr1cb_30:hover:not(._ActionBarAction--disabled_gr1cb_74) {
    color: var( --puck-actionbar-color-action-hover, var(--puck-color-interactive-inverse-hover) );
    opacity: 1;
    transition: none;
  }
}
._ActionBarAction_gr1cb_30:active:not(._ActionBarAction--disabled_gr1cb_74),
._ActionBarAction--active_gr1cb_114 {
  color: var( --puck-actionbar-color-action-active, var(--puck-color-interactive-inverse-active) );
  opacity: 1;
  transition: none;
}
._ActionBar-group_gr1cb_38 * {
  margin: 0;
}
._ActionBar-separator_gr1cb_127 {
  background: var( --puck-actionbar-color-separator, var(--puck-color-border-inverse) );
  margin-inline: var(--puck-space-1);
  width: var( --puck-border-width-hairline );
  height: 100%;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/AutoField/styles.module.css/#css-module-data */
._InputWrapper_1e4q5_2:not([data-puck-field-group-collapsible]) + ._InputWrapper_1e4q5_2:not([data-puck-field-group-collapsible]) {
  margin-top: var(--puck-space-3);
}
._InputWrapper_1e4q5_2[data-puck-field-group-collapsible]:has(+ ._InputWrapper_1e4q5_2) {
  --_puck-field-group-inset-bottom: var(--puck-space-3);
  --_puck-field-group-collapsed-flush-inset-bottom: calc( var(--puck-space-3) + var(--puck-space-2) );
}
._InputWrapper_1e4q5_2:not([data-puck-field-group-collapsible]) + ._InputWrapper_1e4q5_2[data-puck-field-group-collapsible] {
  --_puck-field-group-inset-top: var(--puck-space-3);
}
._Input-label_1e4q5_21 {
  align-items: center;
  color: var(--puck-field-label-color-text, var(--puck-color-text-secondary));
  display: flex;
  padding-bottom: var(--puck-field-label-space-y, var(--puck-space-3));
  font-size: var(--puck-field-label-font-size, var(--puck-font-size-xxs));
  font-weight: var( --puck-field-label-font-weight, var(--puck-font-weight-semibold) );
}
._Input-labelIcon_1e4q5_33 {
  color: var(--puck-field-label-color-icon, var(--puck-color-text-subtle));
  display: flex;
  margin-inline-end: var(--puck-space-1);
  padding-inline-start: var(--puck-space-1);
}
._Input-disabledIcon_1e4q5_40 {
  color: var(--puck-color-text-muted);
  margin-inline-start: auto;
}
._Input-labelEndIcon_1e4q5_45 {
  color: var(--puck-field-label-color-icon, var(--puck-color-text-subtle));
  display: flex;
  margin-inline-start: auto;
}
._Input-disabledIcon_1e4q5_40 + ._Input-labelEndIcon_1e4q5_45 {
  margin-inline-start: var(--puck-space-1);
}
._Input-input_1e4q5_56 {
  background: var(--puck-field-color-bg, var(--puck-color-surface));
  border-width: var( --puck-field-border-width, var(--puck-border-width-regular) );
  border-style: solid;
  border-color: var(--puck-field-color-border, var(--puck-color-border));
  border-radius: var(--puck-field-radius, var(--puck-radius-m));
  box-sizing: border-box;
  color: var(--puck-field-color-text, var(--puck-color-text));
  font-family: inherit;
  font-size: var(--puck-font-size-xs);
  padding: var(--puck-field-space-y, var(--puck-space-3)) var( --puck-field-space-x, calc( var(--puck-space-4) - var(--puck-field-border-width, var(--puck-border-width-regular)) ) );
  transition: border-color var(--puck-duration-fast) var(--puck-ease-exit);
  width: 100%;
  max-width: 100%;
}
@media (min-width: 458px) {
  ._Input-input_1e4q5_56 {
    font-size: var(--puck-field-font-size, var(--puck-font-size-xxs));
  }
}
._Input-select_1e4q5_88 {
  position: relative;
  width: 100%;
}
select._Input-input_1e4q5_56 {
  appearance: none;
  cursor: pointer;
}
._Input-selectIcon_1e4q5_98 {
  position: absolute;
  right: 12px;
  top: 50%;
  transform: translateY(-50%);
  pointer-events: none;
  fill: var(--puck-field-color-border, var(--puck-color-border));
  stroke-width: 0;
}
._Input-selectIcon_1e4q5_98:dir(rtl) {
  right: auto;
  left: 12px;
}
@media (hover: hover) and (pointer: fine) {
  ._Input_1e4q5_2:has(> input):hover ._Input-input_1e4q5_56:not([readonly]),
  ._Input_1e4q5_2:has(> textarea):hover ._Input-input_1e4q5_56:not([readonly]) {
    border-color: var( --puck-field-color-border-hover, var(--puck-color-border-hover) );
    transition: none;
  }
  ._Input_1e4q5_2:has(> ._Input-select_1e4q5_88):hover ._Input-input_1e4q5_56:not([disabled]) {
    color: var( --puck-field-color-text-hover, var(--puck-field-color-text, var(--puck-color-text)) );
    background-color: var( --puck-field-color-bg-hover, var(--puck-color-interactive-soft-hover) );
    border-color: var( --puck-field-color-border-hover, var(--puck-color-border-hover) );
    transition: none;
  }
  ._Input_1e4q5_2:not(._Input--readOnly_1e4q5_138):has(> ._Input-select_1e4q5_88):hover ._Input-selectIcon_1e4q5_98 {
    fill: var(--puck-field-color-border-hover, var(--puck-color-border-hover));
  }
}
._Input-input_1e4q5_56:focus {
  border-color: var( --puck-field-color-border-hover, var(--puck-color-border-hover) );
  outline: var(--puck-border-width-focus) solid var(--puck-field-color-border-focus, var(--puck-color-focus-ring));
  transition: none;
}
._Input--readOnly_1e4q5_138 > ._Input-input_1e4q5_56,
._Input--readOnly_1e4q5_138 > ._Input-select_1e4q5_88 > select._Input-input_1e4q5_56 {
  background-color: var( --puck-field-color-bg-disabled, var(--puck-color-surface-muted) );
  border-color: var( --puck-field-color-border-disabled, var(--puck-color-border) );
  color: var( --puck-field-color-text-disabled, var(--puck-color-text-secondary) );
  cursor: default;
  opacity: 1;
  outline: 0;
  transition: none;
}
._Input--readOnly_1e4q5_138 > ._Input-select_1e4q5_88 > select._Input-input_1e4q5_56 ~ ._Input-selectIcon_1e4q5_98 {
  fill: var(--puck-field-color-text-disabled, var(--puck-color-text-secondary));
}
._Input-radioGroupItems_1e4q5_177 {
  --_puck-field-radio-radius: var(--puck-field-radius, var(--puck-radius-m));
  --_puck-field-radio-border-width: var( --puck-field-border-width, var(--puck-border-width-regular) );
  --_puck-field-radio-border-color: var( --puck-field-color-border, var(--puck-color-border) );
  display: flex;
  border: var(--_puck-field-radio-border-width) solid var(--_puck-field-radio-border-color);
  border-radius: var(--_puck-field-radio-radius);
  flex-wrap: wrap;
}
._Input-radio_1e4q5_177 {
  border-inline-end: var(--_puck-field-radio-border-width) solid var(--_puck-field-radio-border-color);
  flex-grow: 1;
}
._Input-radio_1e4q5_177:first-of-type {
  border-bottom-left-radius: var(--_puck-field-radio-radius);
  border-top-left-radius: var(--_puck-field-radio-radius);
}
._Input-radio_1e4q5_177:first-of-type ._Input-radioInner_1e4q5_206 {
  border-bottom-left-radius: calc(var(--_puck-field-radio-radius) - var(--_puck-field-radio-border-width));
  border-top-left-radius: calc(var(--_puck-field-radio-radius) - var(--_puck-field-radio-border-width));
}
._Input-radio_1e4q5_177:last-of-type {
  border-bottom-right-radius: var(--_puck-field-radio-radius);
  border-inline-end: 0;
  border-top-right-radius: var(--_puck-field-radio-radius);
}
._Input-radio_1e4q5_177:last-of-type ._Input-radioInner_1e4q5_206 {
  border-bottom-right-radius: calc(var(--_puck-field-radio-radius) - var(--_puck-field-radio-border-width));
  border-top-right-radius: calc(var(--_puck-field-radio-radius) - var(--_puck-field-radio-border-width));
}
._Input-radioInner_1e4q5_206 {
  background-color: var(--puck-field-color-bg, var(--puck-color-surface));
  color: var(--puck-field-color-text, var(--puck-color-text));
  cursor: pointer;
  font-size: var(--puck-field-font-size, var(--puck-font-size-xxs));
  padding: var(--puck-field-space-y, var(--puck-space-3)) var( --puck-field-space-x, calc(var(--puck-space-4) - var(--_puck-field-radio-border-width)) );
  text-align: center;
  transition: background-color var(--puck-duration-fast) var(--puck-ease-exit), color var(--puck-duration-fast) var(--puck-ease-exit);
}
._Input-radio_1e4q5_177:has(:focus-visible) {
  outline: var(--puck-border-width-focus) solid var(--puck-field-color-border-focus, var(--puck-color-focus-ring));
  outline-offset: var(--puck-border-width-focus);
  position: relative;
}
@media (hover: hover) and (pointer: fine) {
  ._Input-radioInner_1e4q5_206:hover {
    background-color: var( --puck-field-color-bg-hover, var(--puck-color-interactive-soft-hover) );
    color: var( --puck-field-color-text-hover, var(--puck-field-color-text, var(--puck-color-text)) );
    transition: none;
  }
}
._Input--readOnly_1e4q5_138 ._Input-radioGroupItems_1e4q5_177 {
  border-color: var( --puck-field-color-border-disabled, var(--puck-color-border) );
}
._Input--readOnly_1e4q5_138 ._Input-radioInner_1e4q5_206 {
  background-color: var(--puck-field-color-bg, var(--puck-color-surface));
  color: var(--puck-field-color-text, var(--puck-color-text-secondary));
  cursor: default;
}
._Input--readOnly_1e4q5_138 ._Input-radio_1e4q5_177 {
  border-inline-end: var(--_puck-field-radio-border-width) solid var(--puck-field-color-border-disabled, var(--puck-color-border));
}
._Input--readOnly_1e4q5_138 ._Input-radio_1e4q5_177:last-of-type {
  border-inline-end: 0;
}
._Input-radio_1e4q5_177 ._Input-radioInput_1e4q5_288:checked ~ ._Input-radioInner_1e4q5_206 {
  background-color: var( --puck-field-color-bg-active, var(--puck-color-interactive-soft) );
  color: var(--puck-field-color-text-active, var(--puck-color-interactive));
  font-weight: var(--puck-font-weight-medium);
}
._Input--readOnly_1e4q5_138 ._Input-radioInput_1e4q5_288:checked ~ ._Input-radioInner_1e4q5_206 {
  background-color: var( --puck-field-color-bg-disabled, var(--puck-color-surface-muted) );
  color: var( --puck-field-color-text-disabled, var(--puck-color-text-secondary) );
}
._Input-radio_1e4q5_177 ._Input-radioInput_1e4q5_288 {
  clip: rect(0 0 0 0);
  clip-path: inset(100%);
  height: 1px;
  overflow: hidden;
  position: absolute;
  white-space: nowrap;
  width: 1px;
}
._Input-checkboxGroupItems_1e4q5_318 {
  display: flex;
  flex-direction: column;
  gap: var(--puck-space-2);
  border-color: var(--puck-field-color-border, var(--puck-color-border));
  border-style: solid;
  border-width: var(--puck-field-border-width, 1px);
  border-radius: var(--puck-field-radius, var(--puck-radius-m));
  padding: var(--puck-space-3);
}
._Input-checkbox_1e4q5_318 {
  align-items: center;
  color: var(--puck-field-color-text, var(--puck-color-text));
  cursor: pointer;
  display: flex;
  font-size: var(--puck-field-font-size, var(--puck-font-size-xxs));
  gap: var(--puck-space-2);
}
._Input-checkboxInput_1e4q5_338 {
  --_puck-field-checkbox-color-bg: var( --puck-field-checkbox-color-bg, var(--puck-color-interactive) );
  --_puck-field-checkbox-color-check: var( --puck-field-checkbox-color-check, var(--puck-color-text-inverse) );
  appearance: none;
  border: var(--puck-field-border-width, var(--puck-border-width-regular)) solid var(--puck-field-color-border, var(--puck-color-border));
  border-radius: var(--puck-field-radius, var(--puck-radius-m));
  box-sizing: border-box;
  cursor: inherit;
  display: grid;
  flex-shrink: 0;
  height: 16px;
  margin: 0;
  place-content: center;
  transition: background-color var(--puck-duration-fast) var(--puck-ease-exit), border-color var(--puck-duration-fast) var(--puck-ease-exit);
  width: 16px;
}
._Input-checkboxInput_1e4q5_338::after {
  border: solid var(--_puck-field-checkbox-color-check);
  border-width: 0 2px 2px 0;
  content: "";
  height: 8px;
  margin-top: -2px;
  transform: rotate(45deg);
  visibility: hidden;
  width: 4px;
}
._Input-checkboxInput_1e4q5_338:checked {
  background-color: var(--_puck-field-checkbox-color-bg);
  border-color: var(--_puck-field-checkbox-color-bg);
}
._Input-checkboxInput_1e4q5_338:checked::after {
  visibility: visible;
}
@media (hover: hover) and (pointer: fine) {
  ._Input-checkbox_1e4q5_318:hover ._Input-checkboxInput_1e4q5_338:not(:checked, :disabled) {
    border-color: var( --puck-field-color-border-hover, var(--puck-color-border-hover) );
    transition: none;
  }
}
._Input-checkboxInput_1e4q5_338:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-field-color-border-focus, var(--puck-color-focus-ring));
  outline-offset: var(--puck-border-width-focus);
}
._Input--readOnly_1e4q5_138 ._Input-checkboxInput_1e4q5_338 {
  background-color: var( --puck-field-color-bg-disabled, var(--puck-color-surface-muted) );
  border-color: var( --puck-field-color-border-disabled, var(--puck-color-border) );
}
._Input--readOnly_1e4q5_138 ._Input-checkboxInput_1e4q5_338:checked {
  background-color: var( --puck-field-color-text-disabled, var(--puck-color-text-secondary) );
  border-color: var( --puck-field-color-text-disabled, var(--puck-color-text-secondary) );
}
._Input--readOnly_1e4q5_138 ._Input-checkbox_1e4q5_318 {
  color: var( --puck-field-color-text-disabled, var(--puck-color-text-secondary) );
  cursor: default;
}
textarea._Input-input_1e4q5_56 {
  margin-bottom: calc(var(--puck-space-1) * -1);
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/AutoField/fields/ArrayField/styles.module.css/#css-module-data */
._ArrayField_xob4n_5 {
  --_puck-field-array-border-color: var( --puck-field-color-border, var(--puck-color-border) );
  --_puck-field-array-border-width: var( --puck-field-border-width, var(--puck-border-width-regular) );
  --_puck-field-array-radius: var(--puck-field-radius, var(--puck-radius-m));
  --_puck-field-array-radius-inner: calc( var(--_puck-field-array-radius) - var(--_puck-field-array-border-width) );
  display: flex;
  flex-direction: column;
  background: var( --puck-field-color-bg-active, var(--puck-color-interactive-soft) );
  border: var(--_puck-field-array-border-width) solid var(--_puck-field-array-border-color);
  border-radius: var(--_puck-field-array-radius);
}
._ArrayField--isDraggingFrom_xob4n_30 {
  background-color: var( --puck-field-color-bg-active, var(--puck-color-interactive-soft) );
  overflow: hidden;
}
._ArrayField-addButton_xob4n_38 {
  background-color: var(--puck-field-color-bg, var(--puck-color-surface));
  border: none;
  border-radius: var(--_puck-field-array-radius-inner);
  display: flex;
  color: var(--puck-field-array-add-color-icon, var(--puck-color-interactive));
  justify-content: center;
  cursor: pointer;
  width: 100%;
  margin: 0;
  padding: calc(var(--puck-field-space-y, var(--puck-space-3)) + 2px) var( --puck-field-space-x, calc(var(--puck-space-4) - var(--_puck-field-array-border-width)) );
  text-align: left;
  transition: background-color var(--puck-duration-fast) var(--puck-ease-exit);
}
._ArrayField--hasItems_xob4n_58 > ._ArrayField-addButton_xob4n_38 {
  border-top: var(--_puck-field-array-border-width) solid var(--_puck-field-array-border-color);
  border-top-left-radius: 0;
  border-top-right-radius: 0;
}
._ArrayField-addButton_xob4n_38:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: var(--puck-border-width-focus);
  position: relative;
}
@media (hover: hover) and (pointer: fine) {
  ._ArrayField_xob4n_5:not(._ArrayField--isDraggingFrom_xob4n_30) > ._ArrayField-addButton_xob4n_38:hover {
    background: var( --puck-field-color-bg-hover, var(--puck-color-interactive-soft-hover) );
    color: var( --puck-field-color-text-hover, var(--puck-field-color-text, var(--puck-color-text)) );
    transition: none;
  }
}
._ArrayField_xob4n_5:not(._ArrayField--isDraggingFrom_xob4n_30) > ._ArrayField-addButton_xob4n_38:active {
  background: var( --puck-field-color-bg-hover, var(--puck-color-interactive-soft-hover) );
  transition: none;
}
._ArrayField-inner_xob4n_93 {
  margin-top: -1px;
}
._ArrayFieldItem_xob4n_101 {
  display: block;
  position: relative;
  border-top-left-radius: var(--_puck-field-array-radius-inner);
  border-top-right-radius: var(--_puck-field-array-radius-inner);
  border-top: var(--_puck-field-array-border-width) solid var(--_puck-field-array-border-color);
}
._ArrayFieldItem--isDragging_xob4n_110 {
  border-top: transparent;
}
._ArrayFieldItem--isExpanded_xob4n_114::before {
  display: none;
}
._ArrayFieldItem--isExpanded_xob4n_114 {
  border-bottom: 0;
  outline-offset: 0px !important;
  outline: var(--_puck-field-array-border-width) solid var(--puck-field-color-border-focus, var(--puck-color-focus-ring)) !important;
  z-index: 2;
}
._ArrayFieldItem--isDragging_xob4n_110 {
  outline: var(--puck-border-width-focus) var(--puck-field-color-border-dragging, var(--puck-color-selection-border)) solid !important;
}
._ArrayFieldItem--isDragging_xob4n_110 ._ArrayFieldItem-summary_xob4n_132:active {
  background-color: var(--puck-field-color-bg, var(--puck-color-surface));
}
._ArrayFieldItem_xob4n_101 + ._ArrayFieldItem_xob4n_101 {
  border-top-left-radius: 0;
  border-top-right-radius: 0;
}
._ArrayFieldItem-summary_xob4n_132 {
  --_puck-drag-icon-color: var(--puck-field-color-text, var(--puck-color-text));
  --_puck-drag-icon-color-hover: var( --puck-field-color-text-hover, var(--puck-field-color-text, var(--puck-color-text)) );
  background: var(--puck-field-color-bg, var(--puck-color-surface));
  color: var(--puck-field-color-text, var(--puck-color-text));
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 2px;
  justify-content: space-between;
  font-size: var(--puck-field-font-size, var(--puck-font-size-xxs));
  list-style: none;
  padding: var(--puck-field-space-y, var(--puck-space-3)) var( --puck-field-space-x, calc(var(--puck-space-4) - var(--_puck-field-array-border-width)) );
  position: relative;
  overflow: hidden;
  transition: background-color var(--puck-duration-fast) var(--puck-ease-exit);
}
._ArrayFieldItem--noFields_xob4n_167 > ._ArrayFieldItem-summary_xob4n_132 {
  cursor: grab;
}
._ArrayFieldItem_xob4n_101:first-of-type > ._ArrayFieldItem-summary_xob4n_132 {
  border-top-left-radius: var(--_puck-field-array-radius-inner);
  border-top-right-radius: var(--_puck-field-array-radius-inner);
}
._ArrayField--addDisabled_xob4n_176 > ._ArrayField-inner_xob4n_93 > ._ArrayFieldItem_xob4n_101:last-of-type:not(._ArrayFieldItem--isExpanded_xob4n_114) > ._ArrayFieldItem-summary_xob4n_132 {
  border-bottom-left-radius: var(--_puck-field-array-radius-inner);
  border-bottom-right-radius: var(--_puck-field-array-radius-inner);
}
._ArrayField--addDisabled_xob4n_176 > ._ArrayField-inner_xob4n_93 > ._ArrayFieldItem--isExpanded_xob4n_114:last-of-type {
  border-bottom-left-radius: var(--_puck-field-array-radius-inner);
  border-bottom-right-radius: var(--_puck-field-array-radius-inner);
}
._ArrayFieldItem-summary_xob4n_132:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: var(--puck-border-width-focus);
}
@media (hover: hover) and (pointer: fine) {
  ._ArrayFieldItem-summary_xob4n_132:hover {
    background-color: var( --puck-field-color-bg-hover, var(--puck-color-interactive-soft-hover) );
    color: var( --puck-field-color-text-hover, var(--puck-field-color-text, var(--puck-color-text)) );
    transition: none;
  }
}
._ArrayFieldItem-summary_xob4n_132:active {
  background-color: var( --puck-field-color-bg-hover, var(--puck-color-interactive-soft-hover) );
  transition: none;
}
._ArrayFieldItem--isExpanded_xob4n_114 > ._ArrayFieldItem-summary_xob4n_132 {
  background: var( --puck-field-color-bg-active, var(--puck-color-interactive-soft) );
  color: var(--puck-field-color-text-active, var(--puck-color-interactive));
  font-weight: var(--puck-font-weight-semibold);
  transition: none;
}
._ArrayFieldItem-body_xob4n_228 {
  background: var(--puck-field-color-surface, var(--puck-color-surface));
  display: none;
}
._ArrayFieldItem--isExpanded_xob4n_114 > ._ArrayFieldItem-body_xob4n_228 {
  display: block;
}
._ArrayFieldItem-fieldset_xob4n_237 {
  border: none;
  border-top: var(--_puck-field-array-border-width) solid var(--_puck-field-array-border-color);
  margin: 0;
  min-width: 0;
  padding: var(--puck-field-space-surface-y, var(--puck-space-4)) var( --puck-field-space-surface-x, calc(var(--puck-space-4) - var(--_puck-field-array-border-width)) );
  --_puck-field-group-guide-width: 0px;
  --_puck-field-group-guide-space: 0px;
}
._ArrayFieldItem-rhs_xob4n_253 {
  display: flex;
  gap: var(--puck-space-1);
  align-items: center;
}
._ArrayFieldItem-actions_xob4n_259 {
  color: var(--puck-color-text-secondary);
  display: flex;
  gap: var(--puck-space-1);
  opacity: 0;
}
._ArrayFieldItem-summary_xob4n_132:focus-within > ._ArrayFieldItem-rhs_xob4n_253 > ._ArrayFieldItem-actions_xob4n_259,
._ArrayFieldItem-summary_xob4n_132:hover > ._ArrayFieldItem-rhs_xob4n_253 > ._ArrayFieldItem-actions_xob4n_259 {
  opacity: 1;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/IconButton/IconButton.module.css/#css-module-data */
._IconButton_1pxxt_1 {
  align-items: center;
  background: var(--puck-iconbutton-color-bg, transparent);
  border: none;
  border-radius: var(--puck-iconbutton-radius, var(--puck-radius-m));
  color: var(--puck-iconbutton-color-icon, currentColor);
  display: flex;
  font-family: var(--puck-font-family);
  justify-content: center;
  padding: var(--puck-iconbutton-space, var(--puck-space-1));
  transition: background-color var(--puck-duration-fast) var(--puck-ease-exit), color var(--puck-duration-fast) var(--puck-ease-exit);
}
._IconButton--active_1pxxt_15 {
  color: var( --puck-iconbutton-color-icon-active, var(--puck-color-interactive) );
}
._IconButton_1pxxt_1:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: calc(var(--puck-border-width-focus) * -1);
}
@media (hover: hover) and (pointer: fine) {
  ._IconButton_1pxxt_1:hover:not(._IconButton--disabled_1pxxt_28) {
    background: var( --_puck-iconbutton-color-bg-hover, var( --puck-iconbutton-color-bg-hover, var(--puck-color-interactive-neutral-hover) ) );
    color: var( --puck-iconbutton-color-icon-hover, var(--puck-color-interactive) );
    cursor: pointer;
    transition: none;
  }
}
._IconButton_1pxxt_1:active {
  background: var( --puck-iconbutton-color-bg-active, var(--puck-color-interactive-soft) );
  transition: none;
}
._IconButton--disabled_1pxxt_28 {
  color: var( --puck-iconbutton-color-icon-disabled, var(--puck-color-text-subtle) );
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Loader/styles.module.css/#css-module-data */
@keyframes _loader-animation_1w5zn_1 {
  0% {
    transform: rotate(0deg) scale(1);
  }
  50% {
    transform: rotate(180deg) scale(0.8);
  }
  100% {
    transform: rotate(360deg) scale(1);
  }
}
._Loader_1w5zn_13 {
  background: transparent;
  border-radius: var(--puck-radius-round);
  border: var(--puck-border-width-focus) solid currentColor;
  border-bottom-color: transparent;
  display: inline-block;
  animation: _loader-animation_1w5zn_1 1s 0s infinite linear;
  animation-fill-mode: both;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/DragIcon/styles.module.css/#css-module-data */
._DragIcon_5e515_1 {
  color: var(--_puck-drag-icon-color, var(--puck-color-text-muted));
  cursor: grab;
  padding: var(--puck-space-1);
  border-radius: var(--puck-radius-m);
}
._DragIcon--disabled_5e515_10 {
  cursor: no-drop;
}
@media (hover: hover) and (pointer: fine) {
  ._DragIcon_5e515_1:not(._DragIcon--disabled_5e515_10):hover {
    color: var(--_puck-drag-icon-color-hover, var(--puck-color-focus-ring));
  }
}

/* components/Sortable/styles.css */
[data-dnd-placeholder]:not([data-puck-line-drag] *) * {
  opacity: 0 !important;
}
[data-dnd-placeholder]:not([data-puck-line-drag] *) {
  background: var( --_puck-field-array-color-placeholder, var(--puck-color-azure-06) ) !important;
  border: none !important;
  color: transparent !important;
  opacity: 0.3 !important;
  outline: none !important;
  transition: none !important;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/ExternalInput/styles.module.css/#css-module-data */
._ExternalInput-actions_143vl_1 {
  display: flex;
}
._ExternalInput-button_143vl_5 {
  display: flex;
  gap: var(--puck-space-2);
  align-items: center;
  justify-content: center;
  background-color: var(--puck-field-color-bg, var(--puck-color-surface));
  border: var(--puck-field-border-width, var(--puck-border-width-regular)) solid var(--puck-field-color-border, var(--puck-color-border));
  border-radius: var(--puck-field-radius, var(--puck-radius-m));
  color: var(--puck-field-color-text-active, var(--puck-color-interactive));
  padding: var(--puck-field-space-y, var(--puck-space-3)) var( --puck-field-space-x, calc( var(--puck-space-4) - var(--puck-field-border-width, var(--puck-border-width-regular)) ) );
  font-size: var(--puck-field-font-size, var(--puck-font-size-xxs));
  font-weight: var(--puck-font-weight-medium);
  white-space: nowrap;
  text-overflow: ellipsis;
  transition: background-color var(--puck-duration-fast) var(--puck-ease-exit);
  position: relative;
  overflow: hidden;
  flex-grow: 1;
  cursor: pointer;
}
._ExternalInput--dataSelected_143vl_34 ._ExternalInput-button_143vl_5 {
  color: var(--puck-field-color-text, var(--puck-color-text));
  display: block;
  border-top-right-radius: 0px;
  border-bottom-right-radius: 0px;
}
._ExternalInput--readOnly_143vl_41 ._ExternalInput-button_143vl_5 {
  background-color: var( --puck-field-color-bg-disabled, var(--puck-color-surface-muted) );
}
._ExternalInput-detachButton_143vl_48 {
  border: var(--puck-field-border-width, var(--puck-border-width-regular)) solid var(--puck-field-color-border, var(--puck-color-border));
  border-top-right-radius: var(--puck-field-radius, var(--puck-radius-m));
  border-bottom-right-radius: var(--puck-field-radius, var(--puck-radius-m));
  background-color: var( --puck-field-external-detach-color-bg, var(--puck-color-surface-subtle) );
  color: var( --puck-field-external-detach-color-text, var(--puck-color-text-muted) );
  display: flex;
  gap: var(--puck-space-2);
  align-items: center;
  justify-content: center;
  padding: var(--puck-space-2) var(--puck-space-3);
  position: relative;
  transition: background-color var(--puck-duration-fast) var(--puck-ease-exit), color var(--puck-duration-fast) var(--puck-ease-exit);
  margin-inline-start: -1px;
  cursor: pointer;
}
._ExternalInput-button_143vl_5:focus-visible,
._ExternalInput-detachButton_143vl_48:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: var(--puck-border-width-focus);
  z-index: 1;
}
@media (hover: hover) and (pointer: fine) {
  ._ExternalInput_143vl_1:not(._ExternalInput--readOnly_143vl_41) ._ExternalInput-button_143vl_5:hover,
  ._ExternalInput_143vl_1:not(._ExternalInput--readOnly_143vl_41) ._ExternalInput-detachButton_143vl_48:hover {
    background: var( --puck-field-color-bg-hover, var(--puck-color-interactive-soft-hover) );
    transition: none;
  }
  ._ExternalInput_143vl_1:not(._ExternalInput--readOnly_143vl_41) ._ExternalInput-detachButton_143vl_48:hover {
    color: var( --puck-field-color-text-hover, var(--puck-field-external-detach-color-text, var(--puck-color-text-muted)) );
  }
  ._ExternalInput--dataSelected_143vl_34:not(._ExternalInput--readOnly_143vl_41) ._ExternalInput-button_143vl_5:hover {
    color: var( --puck-field-color-text-hover, var(--puck-field-color-text, var(--puck-color-text)) );
  }
}
._ExternalInput_143vl_1:not(._ExternalInput--readOnly_143vl_41) ._ExternalInput-button_143vl_5:active,
._ExternalInput_143vl_1:not(._ExternalInput--readOnly_143vl_41) ._ExternalInput-detachButton_143vl_48:active {
  background: var( --puck-field-color-bg-hover, var(--puck-color-interactive-soft-hover) );
  transition: none;
}
._ExternalInputModal_143vl_118 {
  color: var(--puck-color-text);
  display: grid;
  grid-template-rows: min-content minmax(128px, 100%) min-content;
  grid-template-columns: 100%;
  position: relative;
  min-height: 50dvh;
  max-height: 90dvh;
}
._ExternalInputModal-grid_143vl_128 {
  display: flex;
  flex-direction: column;
}
@media (min-width: 458px) {
  ._ExternalInputModal-grid_143vl_128 {
    display: grid;
    grid-template-columns: 100%;
  }
  ._ExternalInputModal--filtersToggled_143vl_139 ._ExternalInputModal-grid_143vl_128 {
    grid-template-columns: 25% 75%;
  }
}
._ExternalInputModal-filters_143vl_144 {
  border-bottom: var(--puck-border-width-regular) solid var(--puck-color-border);
}
._ExternalInputModal--filtersToggled_143vl_139 ._ExternalInputModal-filters_143vl_144 {
  display: none;
}
@media (min-width: 458px) {
  ._ExternalInputModal-filters_143vl_144 {
    border-inline-end: var(--puck-border-width-regular) solid var(--puck-color-border);
    display: none;
  }
  ._ExternalInputModal--filtersToggled_143vl_139 ._ExternalInputModal-filters_143vl_144 {
    display: block;
  }
}
._ExternalInputModal-masthead_143vl_164 {
  background-color: var(--puck-color-surface-subtle);
  border-bottom: var(--puck-border-width-regular) solid var(--puck-color-border);
  display: flex;
  flex-wrap: wrap;
  gap: var(--puck-space-5);
  padding: var(--puck-space-5);
}
._ExternalInputModal-tableWrapper_143vl_173 {
  position: relative;
  overflow-x: auto;
  overflow-y: auto;
  flex-grow: 1;
}
._ExternalInputModal-table_143vl_173 {
  border-collapse: unset;
  border-spacing: 0px;
  color: var(--puck-color-text);
  position: relative;
  z-index: 0;
  min-width: 100%;
}
._ExternalInputModal-thead_143vl_189 {
  background-color: var(--puck-color-surface);
  position: sticky;
  top: 0;
  z-index: 1;
}
._ExternalInputModal-th_143vl_189 {
  border-bottom: var(--puck-border-width-regular) solid var(--puck-color-border);
  color: var(--puck-color-text-secondary);
  font-weight: var(--puck-font-weight-medium);
  font-size: var(--puck-font-size-xxs);
  padding: var(--puck-space-4) var(--puck-space-5);
}
._ExternalInputModal-td_143vl_204 {
  border-bottom: var(--puck-border-width-regular) solid var(--puck-color-border-muted);
  padding: var(--puck-space-4) var(--puck-space-5);
}
._ExternalInputModal-tr_143vl_210 ._ExternalInputModal-td_143vl_204:first-of-type {
  font-weight: var(--puck-font-weight-medium);
  width: 1%;
  white-space: nowrap;
}
@media (hover: hover) and (pointer: fine) {
  ._ExternalInputModal-tbody_143vl_217 ._ExternalInputModal-tr_143vl_210:hover {
    background: var(--puck-color-interactive-soft-hover);
    color: var(--puck-color-interactive);
    cursor: pointer;
    position: relative;
    margin-inline-start: -5px;
  }
  ._ExternalInputModal-tbody_143vl_217 ._ExternalInputModal-tr_143vl_210:hover ._ExternalInputModal-td_143vl_204:first-of-type {
    border-inline-start: var(--puck-border-width-strong) solid var(--puck-color-interactive);
    padding-inline-start: 20px;
  }
}
._ExternalInputModal-tbody_143vl_217 ._ExternalInputModal-tr_143vl_210:last-of-type ._ExternalInputModal-td_143vl_204 {
  border-bottom: none;
}
._ExternalInputModal-tableWrapper_143vl_173 {
  display: none;
}
._ExternalInputModal--hasData_143vl_244 ._ExternalInputModal-tableWrapper_143vl_173 {
  display: block;
}
._ExternalInputModal-loadingBanner_143vl_248 {
  display: none;
  background-color: color-mix(in srgb, var(--puck-color-surface) 90%, transparent);
  padding: 64px;
  align-items: center;
  justify-content: center;
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
}
._ExternalInputModal--isLoading_143vl_265 ._ExternalInputModal-loadingBanner_143vl_248 {
  display: flex;
}
._ExternalInputModal-searchForm_143vl_269 {
  display: flex;
  flex-wrap: wrap;
  gap: var(--puck-space-3);
  flex-grow: 1;
}
@media (min-width: 458px) {
  ._ExternalInputModal-searchForm_143vl_269 {
    flex-wrap: nowrap;
  }
}
._ExternalInputModal-search_143vl_269 {
  display: flex;
  background: var(--puck-color-surface);
  border-width: var(--puck-border-width-regular);
  border-style: solid;
  border-color: var(--puck-color-border);
  border-radius: var(--puck-radius-m);
  flex-grow: 1;
  transition: border-color var(--puck-duration-fast) var(--puck-ease-exit);
}
._ExternalInputModal-search_143vl_269:focus-within {
  border-color: var(--puck-color-border-hover);
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  transition: none;
}
@media (hover: hover) and (pointer: fine) {
  ._ExternalInputModal-search_143vl_269:hover {
    border-color: var(--puck-color-border-hover);
    transition: none;
  }
}
._ExternalInputModal-searchIcon_143vl_306 {
  align-items: center;
  background: var(--puck-color-surface-subtle);
  border-bottom-left-radius: var(--puck-radius-m);
  border-top-left-radius: var(--puck-radius-m);
  border-inline-end: var(--puck-border-width-regular) solid var(--puck-color-border);
  color: var(--puck-color-text-subtle);
  display: flex;
  justify-content: center;
  padding: var(--puck-space-3) calc(var(--puck-space-4) - var(--puck-border-width-regular));
  transition: color var(--puck-duration-fast) var(--puck-ease-exit);
}
._ExternalInputModal-search_143vl_269:focus-within ._ExternalInputModal-searchIcon_143vl_306 {
  color: var(--puck-color-text-secondary);
  transition: none;
}
@media (hover: hover) and (pointer: fine) {
  ._ExternalInputModal-search_143vl_269:hover ._ExternalInputModal-searchIcon_143vl_306 {
    color: var(--puck-color-text-secondary);
    transition: none;
  }
}
._ExternalInputModal-searchIconText_143vl_333 {
  clip: rect(0 0 0 0);
  clip-path: inset(100%);
  height: 1px;
  overflow: hidden;
  position: absolute;
  white-space: nowrap;
  width: 1px;
}
._ExternalInputModal-searchInput_143vl_343 {
  border: none;
  border-radius: var(--puck-radius-m);
  background: var(--puck-color-surface);
  font-family: inherit;
  font-size: var(--puck-font-size-xxs);
  padding: var(--puck-space-3) calc(var(--puck-space-4) - var(--puck-border-width-regular));
  width: 100%;
}
._ExternalInputModal-searchInput_143vl_343:focus {
  outline: 0;
}
._ExternalInputModal-searchActions_143vl_358 {
  display: flex;
  gap: var(--puck-space-2);
  height: 44px;
  width: 100%;
}
@media (min-width: 458px) {
  ._ExternalInputModal-searchActions_143vl_358 {
    width: auto;
  }
}
._ExternalInputModal-searchActionIcon_143vl_371 {
  align-self: center;
}
._ExternalInputModal-footerContainer_143vl_375 {
  background-color: var(--puck-color-surface-subtle);
  border-top: var(--puck-border-width-regular) solid var(--puck-color-border);
  color: var(--puck-color-text-secondary);
  padding: var(--puck-space-4);
}
._ExternalInputModal-footer_143vl_375 {
  font-weight: var(--puck-font-weight-medium);
  font-size: var(--puck-font-size-xxs);
  text-align: right;
}
._ExternalInputModal-field_143vl_388 {
  color: var(--puck-color-text-secondary);
  margin: var(--puck-space-4);
  margin-bottom: var(--puck-space-3);
  display: block;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Modal/styles.module.css/#css-module-data */
._Modal_g5xob_1 {
  background: var(--puck-color-overlay-backdrop);
  display: none;
  justify-content: center;
  align-items: center;
  position: fixed;
  top: 0;
  left: 0;
  bottom: 0;
  right: 0;
  z-index: 1;
  padding: 32px;
}
._Modal--isOpen_g5xob_15 {
  display: flex;
}
._Modal-inner_g5xob_19 {
  width: 100%;
  max-width: 1024px;
  border-radius: var(--puck-radius-l);
  overflow: hidden;
  background: var(--puck-color-surface);
  display: flex;
  flex-direction: column;
  max-height: 90dvh;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Heading/styles.module.css/#css-module-data */
._Heading_97eh4_1 {
  display: block;
  color: var(--_puck-heading-color, var(--puck-color-text));
  font-weight: var(--puck-font-weight-bold);
  margin: 0;
}
._Heading_97eh4_1 b {
  font-weight: var(--puck-font-weight-bold);
}
._Heading--xxxxl_97eh4_12 {
  font-size: var(--puck-font-size-xxxxl);
  letter-spacing: var(--puck-letter-spacing-heading);
  font-weight: var(--puck-font-weight-heavy);
}
._Heading--xxxl_97eh4_18 {
  font-size: var(--puck-font-size-xxxl);
}
._Heading--xxl_97eh4_22 {
  font-size: var(--puck-font-size-xxl);
}
._Heading--xl_97eh4_26 {
  font-size: var(--puck-font-size-xl);
}
._Heading--l_97eh4_30 {
  font-size: var(--puck-font-size-l);
}
._Heading--m_97eh4_34 {
  font-size: var(--puck-font-size-m);
}
._Heading--s_97eh4_38 {
  font-size: var(--puck-font-size-s);
}
._Heading--xs_97eh4_42 {
  font-size: var(--puck-font-size-xs);
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Button/Button.module.css/#css-module-data */
._Button_oe4qj_1 {
  --_puck-button-default-space-x: 20px;
  --_puck-button-default-font-size: var(--puck-font-size-xxs);
  --_puck-button-default-font-weight: var(--puck-font-weight-regular);
  --_puck-button-default-color-bg-disabled: var(--puck-color-bg-disabled);
  --_puck-button-default-color-text-disabled: var(--puck-color-text-disabled);
  appearance: none;
  background: none;
  border: var(--puck-border-width-regular) solid transparent;
  border-radius: var(--puck-button-radius, var(--puck-radius-m));
  color: var(--puck-color-text-inverse);
  display: inline-flex;
  align-items: center;
  gap: var(--puck-space-2);
  letter-spacing: var(--puck-letter-spacing-ui);
  font-family: var(--puck-font-family);
  box-sizing: border-box;
  line-height: 1;
  text-align: center;
  text-decoration: none;
  transition: background-color var(--puck-duration-fast) var(--puck-ease-exit), color var(--puck-duration-fast) var(--puck-ease-exit);
  cursor: pointer;
  white-space: nowrap;
  margin: 0;
}
._Button_oe4qj_1:hover,
._Button_oe4qj_1:active {
  transition: none;
}
._Button--medium_oe4qj_34 {
  min-height: 34px;
  padding-bottom: var( --puck-button-medium-space-y, calc(var(--puck-space-2) - var(--puck-border-width-regular)) );
  padding-inline-start: var( --puck-button-medium-space-x, calc(var(--_puck-button-default-space-x) - var(--puck-border-width-regular)) );
  padding-inline-end: var( --puck-button-medium-space-x, calc(var(--_puck-button-default-space-x) - var(--puck-border-width-regular)) );
  padding-top: var( --puck-button-medium-space-y, calc(var(--puck-space-2) - var(--puck-border-width-regular)) );
  font-weight: var( --puck-button-medium-font-weight, var(--_puck-button-default-font-weight) );
  font-size: var( --puck-button-medium-font-size, var(--_puck-button-default-font-size) );
}
._Button--large_oe4qj_62 {
  padding-bottom: var( --puck-button-large-space-y, calc(var(--puck-space-3) - var(--puck-border-width-regular)) );
  padding-inline-start: var( --puck-button-large-space-x, calc(var(--_puck-button-default-space-x) - var(--puck-border-width-regular)) );
  padding-inline-end: var( --puck-button-large-space-x, calc(var(--_puck-button-default-space-x) - var(--puck-border-width-regular)) );
  padding-top: var( --puck-button-large-space-y, calc(var(--puck-space-3) - var(--puck-border-width-regular)) );
  font-weight: var( --puck-button-large-font-weight, var(--_puck-button-default-font-weight) );
  font-size: var( --puck-button-large-font-size, var(--_puck-button-default-font-size) );
}
._Button-icon_oe4qj_89 {
  margin-top: 2px;
}
._Button--primary_oe4qj_93 {
  background: var( --puck-button-primary-color-bg, var(--puck-color-interactive) );
  border-color: var(--puck-button-primary-color-border, transparent);
  color: var(--puck-button-primary-color-text, var(--puck-color-text-inverse));
}
._Button_oe4qj_1:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: var(--puck-border-width-focus);
}
@media (hover: hover) and (pointer: fine) {
  ._Button--primary_oe4qj_93:hover {
    background-color: var( --puck-button-primary-color-bg-hover, var(--puck-color-interactive-hover) );
  }
}
._Button--primary_oe4qj_93:active {
  background-color: var( --puck-button-primary-color-bg-active, var(--puck-color-interactive-active) );
}
._Button--primary_oe4qj_93._Button--disabled_oe4qj_123,
._Button--primary_oe4qj_93._Button--disabled_oe4qj_123:hover {
  background-color: var( --puck-button-primary-color-bg-disabled, var(--_puck-button-default-color-bg-disabled) );
  color: var( --puck-button-primary-color-text-disabled, var(--_puck-button-default-color-text-disabled) );
}
._Button--secondary_oe4qj_135 {
  background: var(--puck-button-secondary-color-bg, transparent);
  border-color: var(--puck-button-secondary-color-border, currentColor);
  color: var(--puck-button-secondary-color-text, currentColor);
}
@media (hover: hover) and (pointer: fine) {
  ._Button--secondary_oe4qj_135:hover {
    background-color: var( --puck-button-secondary-color-bg-hover, var(--puck-color-interactive-soft) );
    color: var(--puck-button-secondary-color-text, var(--puck-color-text));
  }
}
._Button--secondary_oe4qj_135:active {
  background-color: var( --puck-button-secondary-color-bg-active, var(--puck-color-interactive-soft) );
  color: var(--puck-button-secondary-color-text, var(--puck-color-text));
}
._Button--secondary_oe4qj_135._Button--disabled_oe4qj_123,
._Button--secondary_oe4qj_135._Button--disabled_oe4qj_123:hover {
  background-color: var( --puck-button-secondary-color-bg-disabled, var(--_puck-button-default-color-bg-disabled) );
  color: var( --puck-button-secondary-color-text-disabled, var(--_puck-button-default-color-text-disabled) );
}
._Button--flush_oe4qj_171 {
  border-radius: var(--puck-radius-none);
}
._Button--disabled_oe4qj_123:hover {
  cursor: not-allowed;
}
._Button--fullWidth_oe4qj_179 {
  justify-content: center;
  width: 100%;
}
._Button-spinner_oe4qj_184 {
  padding-inline-start: var(--puck-space-2);
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/RichTextMenu/styles.module.css/#css-module-data */
._RichTextMenu_1ve2j_1 {
  display: flex;
  flex-direction: row;
  flex-wrap: nowrap;
}
._RichTextMenu--form_1ve2j_7 {
  border-top-left-radius: var(--puck-field-radius, var(--puck-radius-m));
  border-top-right-radius: var(--puck-field-radius, var(--puck-radius-m));
  padding: var(--puck-field-richtext-menu-space-y, 6px) var(--puck-field-richtext-menu-space-x, 6px);
  background-color: var( --puck-field-richtext-menu-color-bg, var(--puck-color-surface-subtle) );
  position: relative;
  scrollbar-width: none;
  overflow-x: auto;
}
._RichTextMenu-group_1ve2j_21 {
  display: flex;
  align-items: space-between;
  flex-direction: row;
  flex-wrap: nowrap;
  padding-inline: 6px;
  gap: 2px;
  position: relative;
}
._RichTextMenu-group_1ve2j_21:first-of-type {
  padding-left: 0;
}
._RichTextMenu-group_1ve2j_21:last-of-type {
  padding-right: 0;
}
._RichTextMenu--inline_1ve2j_39 ._RichTextMenu-group_1ve2j_21 {
  color: var(--puck-color-text-inverse);
  gap: 0px;
  flex-wrap: nowrap;
}
._RichTextMenu-group_1ve2j_21 + ._RichTextMenu-group_1ve2j_21 {
  border-left: var(--puck-border-width-regular) solid var( --puck-field-richtext-menu-color-separator, var(--puck-color-border-muted) );
}
._RichTextMenu--inline_1ve2j_39 ._RichTextMenu-group_1ve2j_21 + ._RichTextMenu-group_1ve2j_21 {
  border-left: var(--puck-border-width-hairline) solid var(--puck-color-border-inverse);
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/RichTextMenu/components/Control/styles.module.css/#css-module-data */
._Control_id4pm_1 .lucide {
  height: var(--puck-icon-size-m);
  width: var(--puck-icon-size-m);
}
._Control--inline_id4pm_6 .lucide {
  height: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
  width: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Select/styles.module.css/#css-module-data */
._Select_1n4iv_1 {
  position: relative;
  z-index: 1;
}
._Select-buttonInner_1n4iv_6 {
  align-items: center;
  display: flex;
}
._Select-buttonIcon_1n4iv_11 {
  align-items: center;
  display: flex;
  justify-content: center;
}
._Select--standalone_1n4iv_17 ._Select-buttonIcon_1n4iv_11 .lucide {
  height: var(--puck-icon-size-m);
  width: var(--puck-icon-size-m);
}
._Select--actionBar_1n4iv_22 ._Select-buttonIcon_1n4iv_11 .lucide {
  height: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
  width: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
}
._Select-items_1n4iv_27 {
  background: var(--puck-color-surface);
  border: var(--puck-border-width-regular) solid var(--puck-color-border);
  border-radius: var(--puck-radius-l);
  margin: 10px 8px;
  margin-left: 0;
  padding: var(--puck-space-1);
  z-index: 2;
  list-style: none;
}
._SelectItem_1n4iv_38 {
  background: transparent;
  border-radius: var(--puck-radius-m);
  border: none;
  color: var(--puck-color-text-secondary);
  cursor: pointer;
  display: flex;
  gap: var(--puck-space-2);
  align-items: center;
  font-size: var(--puck-font-size-xxs);
  margin: 0;
  padding: var(--puck-space-2) var(--puck-space-3);
  width: 100%;
}
._SelectItem--isSelected_1n4iv_53 {
  background: var(--puck-color-interactive-soft);
  color: var(--puck-color-interactive);
  font-weight: var(--puck-font-weight-medium);
}
._SelectItem--isSelected_1n4iv_53 ._SelectItem-icon_1n4iv_59 {
  color: var(--puck-color-interactive);
}
._SelectItem_1n4iv_38:hover {
  background: var(--puck-color-interactive-soft);
  color: var(--puck-color-interactive);
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/RichTextEditor/styles.module.css/#css-module-data */
._RichTextEditor_5wzos_1 .ProseMirror {
  white-space: pre-wrap;
  word-wrap: break-word;
  cursor: text;
  outline: none;
  position: relative;
}
._RichTextEditor_5wzos_1 .rich-text * {
  white-space: pre-wrap;
  user-select: auto;
  -webkit-user-select: auto;
}
._RichTextEditor_5wzos_1 .rich-text blockquote {
  margin: 1em 0;
  padding: 0 1em;
  border-left: var(--puck-border-width-strong) solid var(--puck-color-border);
}
._RichTextEditor_5wzos_1 .rich-text code {
  background-color: var(--puck-color-surface-muted);
  padding: var(--puck-space-1) var(--puck-space-2);
  border-radius: var(--puck-radius-m);
}
._RichTextEditor_5wzos_1 .rich-text p:empty::before {
  content: "\\a0";
}
._RichTextEditor_5wzos_1 .rich-text pre code {
  display: block;
  padding: var(--puck-space-2) var(--puck-space-3);
}
._RichTextEditor_5wzos_1 .rich-text > *:first-child,
._RichTextEditor_5wzos_1 .ProseMirror > *:first-child,
._RichTextEditor_5wzos_1 .rich-text * p:first-of-type {
  margin-top: 0;
}
._RichTextEditor_5wzos_1 .rich-text > *:last-child,
._RichTextEditor_5wzos_1 .ProseMirror > *:last-child,
._RichTextEditor_5wzos_1 .rich-text * p:last-of-type {
  margin-bottom: 0;
}
._RichTextEditor--editor_5wzos_50 {
  color: var(--puck-field-color-text, var(--puck-color-text));
  background: var(--puck-field-color-bg, var(--puck-color-surface));
  border-width: var( --puck-field-border-width, var(--puck-border-width-regular) );
  border-style: solid;
  border-color: var(--puck-field-color-border, var(--puck-color-border));
  border-radius: var(--puck-field-radius, var(--puck-radius-m));
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  font-family: inherit;
  font-size: var(--puck-field-font-size, var(--puck-font-size-xxs));
  resize: vertical;
  text-align: initial;
  transition: border-color var(--puck-duration-fast) var(--puck-ease-exit);
  width: 100%;
  max-width: 100%;
  min-height: 128px;
}
._RichTextEditor--editor_5wzos_50 .rich-text {
  flex-grow: 1;
}
._RichTextEditor--editor_5wzos_50 .rich-text:not(:has(.ProseMirror)),
._RichTextEditor--editor_5wzos_50 .rich-text .ProseMirror {
  height: 100%;
  padding: var(--puck-field-space-y, var(--puck-space-3)) var( --puck-field-space-x, calc( var(--puck-space-4) - var(--puck-field-border-width, var(--puck-border-width-regular)) ) );
}
._RichTextEditor--editor_5wzos_50 .rich-text ul,
._RichTextEditor--editor_5wzos_50 .rich-text ol {
  padding-left: var(--puck-space-5);
}
._RichTextEditor--editor_5wzos_50 .rich-text li {
  line-height: 1.5;
}
._RichTextEditor--editor_5wzos_50 .rich-text p {
  margin-block: var(--puck-space-3);
}
._RichTextEditor--editor_5wzos_50 .rich-text ul {
  list-style: disc;
}
._RichTextEditor--editor_5wzos_50 .rich-text ol {
  list-style: decimal;
}
._RichTextEditor--editor_5wzos_50:focus-within {
  border-color: var( --puck-field-color-border-hover, var(--puck-color-border-hover) );
  outline: var(--puck-border-width-focus) solid var(--puck-field-color-border-focus, var(--puck-color-focus-ring));
  transition: none;
}
@media (hover: hover) and (pointer: fine) {
  ._RichTextEditor--editor_5wzos_50:hover:not(._RichTextEditor--disabled_5wzos_123) {
    border-color: var( --puck-field-color-border-hover, var(--puck-color-border-hover) );
    transition: none;
  }
}
._RichTextEditor--editor_5wzos_50._RichTextEditor--disabled_5wzos_123 {
  background: var( --puck-field-color-bg-disabled, var(--puck-color-surface-muted) );
  border-color: var( --puck-field-color-border-disabled, var(--puck-color-border) );
}
._RichTextEditor--editor_5wzos_50._RichTextEditor--disabled_5wzos_123 .rich-text:not(:has(.ProseMirror)),
._RichTextEditor--editor_5wzos_50._RichTextEditor--disabled_5wzos_123 .rich-text .ProseMirror {
  color: var( --puck-field-color-text-disabled, var(--puck-color-text-secondary) );
}
._RichTextEditor--editor_5wzos_50._RichTextEditor--disabled_5wzos_123 .ProseMirror[contenteditable=false] {
  cursor: default;
}
._RichTextEditor_5wzos_1:not(:focus-within):not(._RichTextEditor--isActive_5wzos_159) .ProseMirror ::selection {
  background-color: transparent;
}
._RichTextEditor-menu_5wzos_165 {
  border-bottom: var(--puck-border-width-regular) solid var(--puck-color-border-muted);
  position: sticky;
  top: 0;
  z-index: 1;
}
._RichTextEditor--disabled_5wzos_123 ._RichTextEditor-menu_5wzos_165 {
  border-bottom: var(--puck-border-width-regular) solid var(--puck-color-border);
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/FieldGroup/styles.module.css/#css-module-data */
._FieldGroup-box_gwfyv_1 {
  display: flex;
  flex-direction: column;
  margin: 0 var(--_puck-field-group-inset-x, 0px) var(--_puck-field-group-inset-bottom, 0px);
}
._FieldGroup-box--card_gwfyv_9 {
  background-color: var(--puck-field-color-surface, var(--puck-color-surface));
  border: var(--puck-field-border-width, var(--puck-border-width-regular)) solid var(--puck-field-color-border, var(--puck-color-border));
  border-radius: var(--puck-field-radius, var(--puck-radius-m));
}
._FieldGroup-fieldset_gwfyv_16 {
  border: none;
  margin: 0;
  min-width: 0;
  padding: 0;
  --_puck-field-group-inset-x: 0px;
  --_puck-field-group-inset-top: 0px;
  --_puck-field-group-inset-bottom: 0px;
  --_puck-field-group-collapsed-flush-inset-bottom: 0px;
  --_puck-field-group-guide-width: 0px;
  --_puck-field-group-guide-space: 0px;
}
._FieldGroup-box--card_gwfyv_9 > ._FieldGroup-fieldset_gwfyv_16 {
  padding: var(--puck-field-space-surface-y, var(--puck-space-4)) var( --puck-field-space-surface-x, calc( var(--puck-space-4) - var(--puck-field-border-width, var(--puck-border-width-regular)) ) );
}
._FieldGroup-box--flush_gwfyv_42:not(:first-child) {
  margin-top: var(--puck-space-2);
}
._FieldGroup-box--flush_gwfyv_42 > ._FieldGroup-fieldset_gwfyv_16 {
  --_puck-field-group-guide-width: var( --puck-field-border-width, var(--puck-border-width-regular) );
  --_puck-field-group-guide-space: var(--puck-space-3);
}
._FieldGroup-box--flush_gwfyv_42 {
  border-inline-start: var(--_puck-field-group-guide-width, 0px) solid var(--puck-color-border-muted);
  padding-inline-start: var(--_puck-field-group-guide-space, 0px);
}
._FieldGroup-fieldset_gwfyv_16 > :not([data-puck-field-group-collapsible]) + :not([data-puck-field-group-collapsible]) {
  margin-top: var(--puck-space-3);
}
._FieldGroup-fieldset_gwfyv_16 > [data-puck-field-group-collapsible]:not(:last-child) {
  --_puck-field-group-inset-bottom: var(--puck-space-3);
  --_puck-field-group-collapsed-flush-inset-bottom: calc( var(--puck-space-3) + var(--puck-space-2) );
}
._FieldGroup-fieldset_gwfyv_16 > :not([data-puck-field-group-collapsible]) + [data-puck-field-group-collapsible] {
  --_puck-field-group-inset-top: var(--puck-space-3);
}
._FieldGroup--collapsed_gwfyv_85 {
  --puck-field-label-space-y: 0;
}
._FieldGroup--expanded_gwfyv_90 {
  display: flow-root;
}
._FieldGroup-toggle_gwfyv_94 {
  appearance: none;
  background: none;
  border: none;
  border-radius: var(--puck-field-radius, var(--puck-radius-m));
  box-sizing: border-box;
  color: inherit;
  cursor: pointer;
  display: block;
  font: inherit;
  margin: 0;
  padding: var(--_puck-field-group-inset-top, 0px) var(--_puck-field-group-inset-x, 0px) var(--_puck-field-group-inset-bottom, 0px);
  text-align: start;
  width: 100%;
}
._FieldGroup--expanded_gwfyv_90 > ._FieldGroup-toggle_gwfyv_94 {
  padding-bottom: 0;
}
._FieldGroup--flush_gwfyv_119._FieldGroup--collapsed_gwfyv_85 > ._FieldGroup-toggle_gwfyv_94 {
  padding-bottom: var( --_puck-field-group-collapsed-flush-inset-bottom, var(--_puck-field-group-inset-bottom, 0px) );
}
._FieldGroup-toggle_gwfyv_94:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: calc(var(--puck-border-width-focus) * -1);
}
@media (hover: hover) and (pointer: fine) {
  ._FieldGroup-toggle_gwfyv_94:hover {
    --puck-field-label-color-text: var(--puck-color-text);
    --puck-field-label-color-icon: var(--puck-color-text);
  }
}
._FieldGroup-toggleIcon_gwfyv_138 {
  display: flex;
}
._FieldGroup--expanded_gwfyv_90 > ._FieldGroup-toggle_gwfyv_94 ._FieldGroup-toggleIcon_gwfyv_138 {
  transform: rotate(180deg);
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Tabs/styles.module.css/#css-module-data */
._Tabs-list_x7mqh_1,
._Tabs-list_x7mqh_1 * {
  box-sizing: border-box;
}
._Tabs-list_x7mqh_1 {
  border-bottom: var(--puck-border-width-regular) solid var(--puck-color-border);
  display: flex;
  overflow-x: auto;
  padding: var(--puck-space-2);
  gap: var(--puck-space-1);
}
._Tabs-tab_x7mqh_14 {
  appearance: none;
  background: var(--puck-fieldtabs-color-bg, none);
  border: none;
  border-radius: var(--puck-fieldtabs-radius, var(--puck-radius-m));
  color: var(--puck-fieldtabs-color-text, var(--puck-color-text-secondary));
  cursor: pointer;
  flex-shrink: 0;
  font: inherit;
  font-size: var(--puck-fieldtabs-font-size, var(--puck-font-size-xxxs));
  font-weight: var( --puck-fieldtabs-font-weight, var(--puck-font-weight-medium) );
  padding: var(--puck-fieldtabs-space, var(--puck-space-2));
  white-space: nowrap;
}
._Tabs-tab--selected_x7mqh_32 {
  background: var( --puck-fieldtabs-color-bg-selected, var(--puck-color-interactive-soft) );
  color: var( --puck-fieldtabs-color-text-selected, var(--puck-color-interactive) );
}
._Tabs-tab_x7mqh_14:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: var(--puck-border-width-focus);
}
@media (hover: hover) and (pointer: fine) {
  ._Tabs-tab_x7mqh_14:not(._Tabs-tab--selected_x7mqh_32):hover {
    background: var( --puck-fieldtabs-color-bg-hover, var(--puck-color-interactive-soft) );
    color: var( --puck-fieldtabs-color-text-hover, var(--puck-color-text-secondary) );
  }
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Drawer/styles.module.css/#css-module-data */
._Drawer_1n90m_1 {
  display: flex;
  flex-direction: column;
  font-family: var(--puck-font-family);
  gap: var(--puck-space-3);
}
._Drawer-draggable_1n90m_8 {
  position: relative;
}
._Drawer-draggableBg_1n90m_12 {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  pointer-events: none;
  z-index: -1;
}
._DrawerItem-draggable_1n90m_22 {
  background: var(--puck-drawer-item-color-bg, var(--puck-color-surface));
  color: var(--puck-drawer-item-color-text, var(--puck-color-text));
  cursor: grab;
  padding: var(--puck-drawer-item-space, var(--puck-space-3));
  display: flex;
  border: var(--puck-drawer-item-border-width, var(--puck-border-width-regular)) var(--puck-drawer-item-color-border, var(--puck-color-border)) solid;
  border-radius: var(--puck-drawer-item-radius, var(--puck-radius-m));
  font-size: var(--puck-drawer-item-font-size, var(--puck-font-size-xxs));
  justify-content: space-between;
  align-items: center;
  transition: background-color var(--puck-duration-fast) var(--puck-ease-exit), color var(--puck-duration-fast) var(--puck-ease-exit);
}
._DrawerItem--disabled_1n90m_38 ._DrawerItem-draggable_1n90m_22 {
  background: var(--puck-color-surface-muted);
  color: var(--puck-color-text-muted);
  cursor: not-allowed;
}
._DrawerItem_1n90m_22:focus-visible {
  outline: 0;
}
._Drawer_1n90m_1:not(._Drawer--isDraggingFrom_1n90m_48) ._DrawerItem_1n90m_22:focus-visible ._DrawerItem-draggable_1n90m_22 {
  border-radius: var(--puck-radius-m);
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: var(--puck-border-width-focus);
}
@media (hover: hover) and (pointer: fine) {
  ._Drawer_1n90m_1:not(._Drawer--isDraggingFrom_1n90m_48) ._DrawerItem_1n90m_22:not(._DrawerItem--disabled_1n90m_38) ._DrawerItem-draggable_1n90m_22:hover {
    background-color: var( --puck-drawer-item-color-bg-hover, var(--puck-color-interactive-soft-hover) );
    color: var( --puck-drawer-item-color-text-hover, var(--puck-color-interactive) );
    transition: none;
  }
}
._DrawerItem-name_1n90m_72 {
  overflow-x: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/DraggableComponent/styles.module.css/#css-module-data */
._DraggableComponent_ckmoo_1 {
  position: absolute;
  pointer-events: none;
}
._DraggableComponent_ckmoo_1[popover] {
  opacity: 0.75 !important;
  background: transparent;
  border: 0;
  bottom: auto;
  color: inherit;
  margin: 0;
  overflow: visible;
  padding: 0;
  right: auto;
}
._DraggableComponent-overlayWrapper_ckmoo_19 {
  height: 100%;
  width: 100%;
  top: 0;
  position: absolute;
  pointer-events: none;
  box-sizing: border-box;
  z-index: 1;
}
._DraggableComponent-overlay_ckmoo_19 {
  cursor: pointer;
  height: 100%;
  outline: var( --puck-slot-component-border-width, var(--puck-border-width-focus) ) var( --puck-slot-component-color-overlay-border, var(--puck-color-selection-border) ) solid;
  outline-offset: calc(var(--puck-slot-component-border-width, var(--puck-border-width-focus)) * -1);
  width: 100%;
}
._DraggableComponent_ckmoo_1:focus-visible > ._DraggableComponent-overlayWrapper_ckmoo_19 {
  outline: var(--puck-border-width-regular) solid var(--puck-color-focus-ring);
}
._DraggableComponent-loadingOverlay_ckmoo_51 {
  background: var(--puck-color-surface);
  color: var(--puck-color-text);
  border-radius: var(--puck-radius-m);
  display: flex;
  padding: var(--puck-space-2);
  top: var(--puck-space-2);
  right: var(--puck-space-2);
  position: absolute;
  z-index: 1;
  pointer-events: all;
  box-sizing: border-box;
  opacity: 0.8;
  z-index: 1;
}
._DraggableComponent--hover_ckmoo_67 > ._DraggableComponent-overlayWrapper_ckmoo_19 > ._DraggableComponent-overlay_ckmoo_19 {
  background: var( --puck-slot-component-color-overlay, var(--puck-color-selection-bg) );
  outline: var( --puck-slot-component-border-width, var(--puck-border-width-focus) ) var( --puck-slot-component-color-overlay-border, var(--puck-color-selection-border) ) solid;
}
._DraggableComponent--isSelected_ckmoo_85 > ._DraggableComponent-overlayWrapper_ckmoo_19 > ._DraggableComponent-overlay_ckmoo_19 {
  outline-color: var( --puck-slot-component-color-border-selected, var(--puck-color-selection-border) );
}
._DraggableComponent_ckmoo_1:has(._DraggableComponent--hover_ckmoo_67 > ._DraggableComponent-overlayWrapper_ckmoo_19) > ._DraggableComponent-overlayWrapper_ckmoo_19 {
  display: none;
}
._DraggableComponent-actionsOverlay_ckmoo_102 {
  position: sticky;
  opacity: 0;
  pointer-events: none;
  z-index: 2;
}
._DraggableComponent--isSelected_ckmoo_85 ._DraggableComponent-actionsOverlay_ckmoo_102 {
  opacity: 1;
  pointer-events: auto;
}
._DraggableComponent-actions_ckmoo_102 {
  position: absolute;
  width: auto;
  cursor: grab;
  display: flex;
  box-sizing: border-box;
  transform-origin: right top;
  min-height: 36px;
}
._DraggableComponent-actionsAction_ckmoo_124 {
  height: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
  width: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
}

/* components/DraggableComponent/styles.css */
[data-puck-component] * {
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}
[data-puck-component] {
  cursor: grab;
  pointer-events: auto !important;
  user-select: none;
  -webkit-user-select: none;
}
[data-puck-dropzone] {
  pointer-events: auto !important;
}
[data-puck-disabled] {
  cursor: pointer;
}
[data-dnd-placeholder]:not([data-puck-line-drag] *) {
  background: var( --puck-slot-component-color-placeholder, var(--puck-color-azure-06) ) !important;
  border: none !important;
  color: transparent !important;
  opacity: 0.3 !important;
  outline: none !important;
  transition: none !important;
}
[data-dnd-placeholder]:not([data-puck-line-drag] *) *,
[data-dnd-placeholder]:not([data-puck-line-drag] *)::after,
[data-dnd-placeholder]:not([data-puck-line-drag] *)::before {
  opacity: 0 !important;
}
[data-puck-line-drag] [data-dnd-placeholder] {
  opacity: 0.4 !important;
  outline: none !important;
  transition: none !important;
}
[data-puck-line-drag] [data-dnd-dragging][data-puck-component] {
  opacity: 0.9 !important;
}
[data-dnd-dragging][data-puck-component] {
  pointer-events: none !important;
  outline: var( --puck-slot-component-border-width, var(--puck-border-width-focus) ) var(--puck-slot-component-color-border-dragging, var(--puck-color-azure-09)) solid !important;
  outline-offset: calc(var(--puck-slot-component-border-width, var(--puck-border-width-focus)) * -1) !important;
}
[data-dnd-dragging][data-puck-component] > :first-child {
  margin-top: 0 !important;
}
[data-dnd-dragging][data-puck-component] > :last-child {
  margin-bottom: 0 !important;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/DropZone/styles.module.css/#css-module-data */
._DropZone_wc2ks_1 {
  position: relative;
  height: 100%;
  min-height: var(--puck-slot-min-empty-height);
  outline-offset: calc(var(--puck-slot-border-width, var(--puck-border-width-focus)) * -1);
  width: 100%;
}
._DropZone--hasChildren_wc2ks_11 {
  min-height: 0;
}
._DropZone_wc2ks_1:empty {
  min-height: var(--puck-slot-min-empty-height);
}
[data-puck-entry]:not([data-puck-dragging]) ._DropZone_wc2ks_1 {
  transition: min-height var(--puck-duration-medium) var(--puck-ease-exit);
}
._DropZone--isAreaSelected_wc2ks_24,
._DropZone--hoveringOverArea_wc2ks_25:not(._DropZone--isRootZone_wc2ks_25) {
  background: var(--puck-slot-color-bg, var(--puck-color-selection-bg));
  outline: var(--puck-slot-border-width, var(--puck-border-width-focus)) var(--puck-slot-border-style, dashed) var(--puck-slot-color-border, var(--puck-color-selection-border));
}
._DropZone_wc2ks_1:empty {
  background: var(--puck-slot-color-bg, var(--puck-color-selection-bg));
  outline: var(--puck-slot-border-width, var(--puck-border-width-focus)) var(--puck-slot-border-style, dashed) var(--puck-slot-color-border, var(--puck-color-selection-border));
}
._DropZone-item_wc2ks_39 {
  position: relative;
}
._DropZone-linePlaceholder_wc2ks_43 {
  background: var( --puck-slot-component-color-placeholder, var(--puck-color-line-placeholder) );
  border-radius: calc(var(--puck-line-placeholder-width, 2px) / 2);
  pointer-events: none;
  position: absolute;
  z-index: 1;
}
._DropZone-hitbox_wc2ks_55 {
  position: absolute;
  bottom: calc(var(--puck-space-3) * -1);
  height: var(--puck-space-5);
  width: 100%;
  z-index: 1;
}
[data-puck-dragging] ._DropZone--isEnabled_wc2ks_63 {
  outline: var(--puck-slot-border-width, var(--puck-border-width-focus)) var(--puck-slot-border-style, dashed) var(--puck-slot-color-border, var(--puck-color-selection-border));
}
._DropZone_wc2ks_1 > *:not([data-puck-component]):not([data-puck-line-placeholder]) {
  opacity: 0;
}
body:has(._DropZone--isAnimating_wc2ks_74:empty) [data-puck-overlay] {
  opacity: 0 !important;
}

/* lib/overlay-portal/styles.css */
[data-puck-overlay-portal],
[data-puck-overlay-portal] * {
  pointer-events: auto !important;
}
[data-puck-entry][data-puck-dragging] [data-puck-overlay-portal],
[data-puck-entry][data-puck-dragging] [data-puck-overlay-portal] * {
  pointer-events: none !important;
}
[data-puck-entry][data-puck-preview-mode=edit] [data-puck-overlay-portal]:hover {
  outline: 2px var(--puck-color-azure-09, #cfdff0) dashed;
  outline-offset: 2px;
}
[data-puck-entry][data-puck-preview-mode=edit] [data-puck-overlay-portal]:focus-within {
  outline: 2px var(--puck-color-azure-07, #88b0da) dashed;
  outline-offset: 2px;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/InlineTextField/styles.module.css/#css-module-data */
._InlineTextField_blawx_1 {
  cursor: text;
  display: inline-block;
  white-space: pre-wrap;
  text-decoration: inherit;
  overflow-wrap: inherit;
}
[data-dnd-dragging] ._InlineTextField_blawx_1 {
  cursor: none;
  caret-color: transparent;
}
[data-dnd-dragging] ._InlineTextField_blawx_1::selection {
  display: none;
}
._InlineTextField_blawx_1:empty::before {
  content: attr(data-placeholder);
  opacity: 0.5;
  pointer-events: none;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Puck/components/Fields/styles.module.css/#css-module-data */
._PuckFields_1tz2l_1 {
  position: relative;
  font-family: var(--puck-font-family);
}
._PuckFields--isLoading_1tz2l_6 {
  min-height: 48px;
}
._PuckFields-loadingOverlay_1tz2l_10 {
  background: var(--puck-color-surface);
  display: flex;
  justify-content: flex-end;
  align-items: flex-start;
  height: 100%;
  width: 100%;
  top: 0px;
  position: absolute;
  z-index: 1;
  pointer-events: all;
  box-sizing: border-box;
  opacity: 0.8;
}
._PuckFields-loadingOverlayInner_1tz2l_25 {
  display: flex;
  padding: var(--puck-space-4);
  position: sticky;
  top: 0;
}
._PuckFields-field_1tz2l_32 * {
  box-sizing: border-box;
}
._PuckFields-rows_1tz2l_37 {
  display: contents;
}
._PuckFields--wrapFields_1tz2l_41 ._PuckFields-rows_1tz2l_37 > * {
  color: var(--puck-color-text-secondary);
  padding: var(--puck-space-4);
}
._PuckFields--wrapFields_1tz2l_41 ._PuckFields-rows_1tz2l_37 > :not([data-puck-tab-marker]) ~ :not([data-puck-tab-marker]) {
  border-top: var(--puck-border-width-regular) solid var(--puck-color-border);
}
._PuckFields--wrapFields_1tz2l_41 ._PuckFields-rows_1tz2l_37 > [data-puck-field-group-collapsible] {
  padding: 0;
  --_puck-field-group-inset-x: var(--puck-space-4);
  --_puck-field-group-inset-top: var(--puck-space-4);
  --_puck-field-group-inset-bottom: var(--puck-space-4);
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/ComponentList/styles.module.css/#css-module-data */
._ComponentList_htktj_1 {
  max-width: 100%;
}
._ComponentList--isExpanded_htktj_5 + ._ComponentList_htktj_1 {
  margin-top: var(--puck-space-3);
}
._ComponentList-content_htktj_9 {
  display: none;
}
._ComponentList--isExpanded_htktj_5 > ._ComponentList-content_htktj_9 {
  display: block;
}
._ComponentList-title_htktj_17 {
  background-color: transparent;
  border: 0;
  color: var(--puck-drawer-category-color-text, var(--puck-color-text-muted));
  cursor: pointer;
  display: flex;
  font: inherit;
  font-size: var(--puck-drawer-category-font-size, var(--puck-font-size-xxxs));
  list-style: none;
  margin-bottom: 6px;
  padding: var(--puck-drawer-category-space, var(--puck-space-2));
  text-transform: uppercase;
  transition: background-color var(--puck-duration-fast) var(--puck-ease-exit), color var(--puck-duration-fast) var(--puck-ease-exit);
  gap: var(--puck-space-1);
  border-radius: var(--puck-radius-m);
  width: 100%;
}
._ComponentList-title_htktj_17:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: var(--puck-border-width-focus);
}
@media (hover: hover) and (pointer: fine) {
  ._ComponentList-title_htktj_17:hover {
    background-color: var( --puck-drawer-category-color-bg-hover, var(--puck-color-interactive-soft) );
    color: var( --puck-drawer-category-color-text-hover, var(--puck-color-interactive) );
    transition: none;
  }
}
._ComponentList-title_htktj_17:active {
  background-color: var( --puck-drawer-category-color-bg-active, var(--puck-color-interactive-subtle) );
  transition: none;
}
._ComponentList-titleIcon_htktj_63 {
  margin-inline-start: auto;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Puck/components/Preview/styles.module.css/#css-module-data */
._PuckPreview_zbic3_1 {
  position: relative;
  height: 100%;
}
._PuckPreview-frame_zbic3_6 {
  border: none;
  height: 100%;
  width: 100%;
}
._PuckPreview-frame_zbic3_6[data-puck-outline-dragging] {
  pointer-events: none;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/LayerTree/components/drop-line/styles.module.css/#css-module-data */
._DropLine_eyz3q_2 {
  background: var(--_puck-outline-color-drop-indicator);
  border-radius: calc(var(--_puck-outline-drop-indicator-size) / 2);
  height: var(--_puck-outline-drop-indicator-size);
  inset-inline: 0;
  pointer-events: none;
  position: absolute;
  z-index: 1;
}
._DropLine--top_eyz3q_12 {
  top: 0;
}
._DropLine--bottom_eyz3q_16 {
  bottom: 0;
}
._DropLine--top_eyz3q_12._DropLine--outset_eyz3q_20 {
  top: calc(-1 * var(--_puck-outline-drop-indicator-size));
}
._DropLine--bottom_eyz3q_16._DropLine--outset_eyz3q_20 {
  bottom: calc(-1 * var(--_puck-outline-drop-indicator-size));
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/LayerTree/components/empty-zone-placeholder/styles.module.css/#css-module-data */
._LayerTree-helper_1m7e4_2 {
  color: var(--puck-outline-color-text-helper, var(--puck-color-text-subtle));
  padding-top: var(--puck-space-1);
  padding-bottom: var(--puck-space-1);
  padding-inline-start: var(--_puck-outline-label-indent);
  border: var(--_puck-outline-border-width) solid transparent;
}
._LayerTree-helperRoot_1m7e4_11 {
  padding-inline-start: var(--puck-space-3);
}
._LayerTree-helper_1m7e4_2[data-puck-drop-target] {
  position: relative;
  overflow: visible;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/LayerTree/components/layer/styles.module.css/#css-module-data */
._Layer_onfgu_1 {
  position: relative;
  border: var(--_puck-outline-border-width) solid transparent;
  border-radius: var(--_puck-outline-radius);
}
._Layer-inner_onfgu_8 {
  align-items: center;
  border: var(--_puck-outline-border-width) solid transparent;
  border-radius: var(--_puck-outline-radius);
  cursor: pointer;
  display: flex;
  position: relative;
  transition: color var(--puck-duration-fast) var(--puck-ease-exit);
}
._Layer--isSortable_onfgu_18 > ._Layer-inner_onfgu_8 {
  cursor: grab;
}
._Layer-content_onfgu_22 {
  display: flex;
  gap: var(--puck-space-4);
  flex: 1 1 auto;
  min-width: 0;
}
._Layer-clickable_onfgu_29 {
  align-items: center;
  background: none;
  border: 0;
  border-radius: var(--_puck-outline-radius);
  color: inherit;
  cursor: inherit;
  display: flex;
  flex: 1 1 auto;
  font: inherit;
  min-width: 0;
  padding: 0;
}
[data-puck-dnd-disabled] ._Layer-inner_onfgu_8,
[data-puck-dnd-disabled] ._Layer-clickable_onfgu_29 {
  cursor: pointer;
}
._Layer-clickable_onfgu_29:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: var(--puck-border-width-focus);
  position: relative;
  z-index: 1;
}
._Layer-caret_onfgu_57 {
  visibility: hidden;
  display: flex;
  flex-shrink: 0;
}
._Layer-caret_onfgu_57 svg {
  height: var(--_puck-outline-caret-size);
  width: var(--_puck-outline-caret-size);
}
._Layer--containsZone_onfgu_68 > ._Layer-inner_onfgu_8 > ._Layer-content_onfgu_22 {
  font-weight: var(--puck-font-weight-bold);
}
._Layer--containsZone_onfgu_68 > ._Layer-inner_onfgu_8 > ._Layer-caret_onfgu_57 {
  visibility: visible;
}
._Layer-title_onfgu_76 {
  display: flex;
  gap: var(--puck-space-2);
  align-items: center;
  overflow-x: hidden;
  margin: var(--puck-space-1);
  cursor: pointer;
}
._Layer-name_onfgu_85 {
  overflow-x: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
._Layer-icon_onfgu_91 {
  color: var(--puck-outline-color-icon, var(--puck-color-text-subtle));
  margin-top: var(--puck-space-1);
}
._Layer-icon_onfgu_91 svg {
  height: var(--_puck-outline-icon-size);
  width: var(--_puck-outline-icon-size);
}
._Layer-zones_onfgu_101 {
  display: none;
  margin-inline-start: var(--puck-outline-space-indent, var(--puck-space-4));
}
._Layer--isExpanded_onfgu_106 > ._Layer-zones_onfgu_101 {
  display: block;
}
._Layer--isExpanded_onfgu_106 > ._Layer-inner_onfgu_8 > ._Layer-caret_onfgu_57 svg {
  transform: rotate(90deg);
}
@media (hover: hover) and (pointer: fine) {
  ._Layer_onfgu_1:not(._Layer--isSelected_onfgu_115) > ._Layer-inner_onfgu_8:hover {
    --_puck-outline-actions-color-bg: var(--_puck-outline-color-bg-hover);
    border-color: var(--_puck-outline-color-border-hover);
    background: var(--_puck-outline-color-bg-hover);
    transition: none;
  }
}
._Layer--isSelected_onfgu_115 > ._Layer-inner_onfgu_8 {
  border-color: var( --puck-outline-color-border-selected, var(--puck-color-selection-border) );
}
._Layer--isSelected_onfgu_115 > ._Layer-inner_onfgu_8 {
  --_puck-outline-actions-color-bg: var(--_puck-outline-color-bg-selected);
  background: var(--_puck-outline-color-bg-selected);
}
._Layer--isExpandCandidate_onfgu_138 > ._Layer-inner_onfgu_8 {
  border-color: var(--_puck-outline-color-border-hover);
  background: var(--_puck-outline-color-bg-hover);
}
._Layer--isDragSource_onfgu_143 > ._Layer-inner_onfgu_8 {
  color: var(--puck-color-text-muted);
  background: transparent;
}
._Layer--isDragSource_onfgu_143 > ._Layer-zones_onfgu_101 {
  opacity: 0.5;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/LayerTree/components/layer-actions/styles.module.css/#css-module-data */
._LayerActions_d90t9_2 {
  position: sticky;
  inset-inline-end: calc(var(--puck-space-1) * -1);
  padding-inline: var(--puck-space-1);
  display: flex;
  visibility: hidden;
  flex-shrink: 0;
  color: var(--_puck-outline-color-text);
  background: var(--_puck-outline-actions-color-bg);
  border-top-right-radius: var(--_puck-outline-radius);
  border-bottom-right-radius: var(--_puck-outline-radius);
}
._LayerActions--visible_d90t9_18 {
  visibility: visible;
}
._LayerActions_d90t9_2 svg {
  height: var(--_puck-outline-caret-size);
  width: var(--_puck-outline-caret-size);
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/LayerTree/components/layer-tree-items/styles.module.css/#css-module-data */
._LayerTree_o5tyt_1 {
  color: var(--_puck-outline-color-text);
  font-family: var(--puck-outline-font-family, var(--puck-font-family));
  font-size: var(--puck-outline-font-size, var(--puck-font-size-xxxs));
  margin: 0;
  position: relative;
  list-style: none;
  padding: 0;
}
._LayerTree--nested_o5tyt_12 {
  margin-inline-start: var(--puck-outline-space-indent, var(--puck-space-3));
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/LayerTree/components/layer-tree-zone/styles.module.css/#css-module-data */
._LayerTree-zoneTitle_fvhlh_2 {
  color: var(--_puck-outline-zone-color-text);
  font-size: var( --puck-outline-zone-font-size, calc(var(--puck-font-size-xxxs) * 0.9) );
  display: flex;
  gap: var(--puck-space-2);
  align-items: center;
  overflow-x: hidden;
  padding-top: var(--puck-space-1);
  padding-bottom: var(--puck-space-1);
  padding-inline-start: var(--_puck-outline-label-indent);
  border: var(--_puck-outline-border-width) solid transparent;
}
._LayerTree-zoneIcon_fvhlh_19 {
  margin-top: var(--puck-space-1);
}
._LayerTree-zoneIcon_fvhlh_19 svg {
  height: var(--_puck-outline-icon-size);
  width: var(--_puck-outline-icon-size);
}
._LayerTree-zoneTitle_fvhlh_2[data-puck-drop-target] {
  color: var(--_puck-outline-color-text-hover);
  position: relative;
  overflow: visible;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/LayerTree/styles.module.css/#css-module-data */
._LayerTreeRoot_1qowl_1 {
  min-width: max-content;
  --_puck-iconbutton-color-bg-hover: transparent;
  --_puck-outline-color-text: var( --puck-outline-color-text, var(--puck-color-text-primary) );
  --_puck-outline-border-width: var( --puck-outline-border-width, var(--puck-border-width-regular) );
  --_puck-outline-radius: var(--puck-outline-radius, var(--puck-radius-m));
  --_puck-outline-caret-size: var( --puck-outline-action-size, var(--puck-icon-size-s) );
  --_puck-outline-icon-size: var( --puck-outline-icon-size, var(--puck-icon-size-xs) );
  --_puck-outline-color-bg-selected: var( --puck-outline-color-bg-selected, var(--puck-color-interactive-subtle) );
  --_puck-outline-color-bg-hover: var( --puck-outline-color-bg-hover, var(--puck-color-interactive-soft) );
  --_puck-outline-color-border-hover: var( --puck-outline-color-border-hover, var(--puck-color-interactive-subtle) );
  --_puck-outline-color-text-hover: var( --puck-outline-color-text-hover, var(--puck-color-interactive) );
  --_puck-outline-color-drop-indicator: var( --puck-outline-color-drop-indicator, var(--puck-color-line-placeholder) );
  --_puck-outline-drop-indicator-size: var(--puck-line-placeholder-width);
  --_puck-outline-zone-color-text: var( --puck-outline-zone-color-text, var(--puck-color-text-muted) );
  --_puck-outline-actions-color-bg: transparent;
  --_puck-outline-caret-slot: calc( var(--_puck-outline-caret-size) + var(--puck-iconbutton-space, var(--puck-space-1)) * 2 );
  --_puck-outline-label-indent: calc( var(--_puck-outline-caret-slot) + var(--puck-space-2) + var(--_puck-outline-border-width) );
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Puck/components/Outline/components/collapse-all/styles.module.css/#css-module-data */
._CollapseAll_1r4cy_1 {
  visibility: hidden;
}
._CollapseAll-icon_1r4cy_5 {
  height: var(--puck-icon-size-m);
  width: var(--puck-icon-size-m);
}
._CollapseAll--visible_1r4cy_10 {
  visibility: visible;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Puck/components/Outline/components/outline-header/styles.module.css/#css-module-data */
._OutlineHeader_ntv8r_1 {
  display: flex;
  align-items: center;
  width: 100%;
  gap: var(--puck-space-2);
  padding-block: var(--puck-space-3);
  padding-inline: var(--puck-space-4);
  border-bottom: var(--puck-border-width-regular) solid var(--puck-color-border);
  box-sizing: border-box;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Puck/components/Outline/styles.module.css/#css-module-data */
._OutlineWrapper_b9ln0_1 {
  display: flex;
  flex-direction: column;
  flex-grow: 1;
  min-height: 0;
  min-width: 0;
}
._OutlineWrapper-collapseAll_b9ln0_9 {
  display: flex;
  align-items: center;
  margin-inline-start: auto;
}
._OutlineWrapper-layers_b9ln0_15 {
  flex-grow: 1;
  min-height: 0;
  overflow: auto;
  padding: var(--puck-space-1);
  box-sizing: border-box;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Puck/components/Layout/styles.module.css/#css-module-data */
._Puck_tzaxg_19 {
  font-family: var(--puck-font-family);
  overflow-x: hidden;
  visibility: visible !important;
}
@media (min-width: 766px) {
  ._Puck_tzaxg_19 {
    overflow-x: auto;
  }
}
._Puck-portal_tzaxg_31 {
  position: relative;
  z-index: 2;
}
._PuckLayout_tzaxg_36 {
  height: 100dvh;
}
._PuckLayout-inner_tzaxg_40 {
  --puck-frame-width: auto;
  --puck-pluginbar-width: min-content;
  --puck-sidebar-width: 0px;
  --puck-sidebar-left-width: var( --puck-user-sidebar-left-width, var(--puck-sidebar-width) );
  --puck-sidebar-right-width: var( --puck-user-sidebar-right-width, var(--puck-sidebar-width) );
  background-color: var(--puck-color-surface-subtle);
  display: grid;
  grid-template-areas: "header" "editor" "left" "right" "sidenav";
  grid-template-columns: var(--puck-frame-width);
  grid-template-rows: min-content auto 0 0 var(--puck-pluginbar-width);
  height: 100%;
  position: relative;
  transition: grid-template-rows var(--puck-duration-medium) var(--puck-ease-exit);
  z-index: 0;
  overflow: hidden;
}
@media (min-width: 638px) {
  ._PuckLayout-inner_tzaxg_40 {
    --puck-pluginbar-width: 68px;
    grid-template-areas: "header header header header" "sidenav left editor right";
    grid-template-columns: var(--puck-pluginbar-width) 0 var(--puck-frame-width) 0;
    grid-template-rows: min-content auto;
  }
  ._Puck--hidePlugins_tzaxg_73 ._PuckLayout-inner_tzaxg_40 {
    --puck-pluginbar-width: 0;
  }
}
._PuckLayout--mounted_tzaxg_78 ._PuckLayout-inner_tzaxg_40 {
  --puck-sidebar-width: 186px;
}
._PuckLayout--mobilePanelHeightToggle_tzaxg_82._PuckLayout--leftSideBarVisible_tzaxg_82 ._PuckLayout-inner_tzaxg_40 {
  grid-template-rows: 0 auto 30% 0 var(--puck-pluginbar-width);
  transition: grid-template-rows var(--puck-duration-medium) var(--puck-ease-entrance);
}
._PuckLayout--mobilePanelHeightToggle_tzaxg_82._PuckLayout--leftSideBarVisible_tzaxg_82._PuckLayout--isExpanded_tzaxg_90 ._PuckLayout-inner_tzaxg_40 {
  grid-template-rows: 0 auto 55% 0 var(--puck-pluginbar-width);
  transition: grid-template-rows var(--puck-duration-medium) var(--puck-ease-entrance);
}
@media (min-width: 638px) {
  ._PuckLayout--mobilePanelHeightToggle_tzaxg_82._PuckLayout--leftSideBarVisible_tzaxg_82 ._PuckLayout-inner_tzaxg_40 {
    grid-template-columns: var(--puck-pluginbar-width) var(--puck-sidebar-left-width) var( --puck-frame-width ) 0;
    grid-template-rows: min-content auto;
  }
}
._PuckLayout--mobilePanelHeightMinContent_tzaxg_110._PuckLayout--leftSideBarVisible_tzaxg_82 ._PuckLayout-inner_tzaxg_40,
._PuckLayout--mobilePanelHeightMinContent_tzaxg_110._PuckLayout--leftSideBarVisible_tzaxg_82._PuckLayout--isExpanded_tzaxg_90 ._PuckLayout-inner_tzaxg_40 {
  grid-template-rows: 0 auto min-content 0 var(--puck-pluginbar-width);
}
@media (min-width: 638px) {
  ._PuckLayout--mobilePanelHeightToggle_tzaxg_82._PuckLayout--leftSideBarVisible_tzaxg_82 ._PuckLayout-inner_tzaxg_40,
  ._PuckLayout--mobilePanelHeightToggle_tzaxg_82._PuckLayout--leftSideBarVisible_tzaxg_82._PuckLayout--isExpanded_tzaxg_90 ._PuckLayout-inner_tzaxg_40,
  ._PuckLayout--mobilePanelHeightMinContent_tzaxg_110._PuckLayout--leftSideBarVisible_tzaxg_82 ._PuckLayout-inner_tzaxg_40,
  ._PuckLayout--mobilePanelHeightMinContent_tzaxg_110._PuckLayout--leftSideBarVisible_tzaxg_82._PuckLayout--isExpanded_tzaxg_90 ._PuckLayout-inner_tzaxg_40 {
    grid-template-columns: var(--puck-pluginbar-width) var(--puck-sidebar-left-width) var( --puck-frame-width ) 0;
    grid-template-rows: min-content auto;
  }
}
@media (min-width: 638px) {
  ._PuckLayout--rightSideBarVisible_tzaxg_137 ._PuckLayout-inner_tzaxg_40 {
    grid-template-columns: var(--puck-pluginbar-width) 0 var(--puck-frame-width) var(--puck-sidebar-right-width);
  }
}
@media (min-width: 638px) {
  ._PuckLayout--leftSideBarVisible_tzaxg_82._PuckLayout--rightSideBarVisible_tzaxg_137 ._PuckLayout-inner_tzaxg_40 {
    grid-template-columns: var(--puck-pluginbar-width) var(--puck-sidebar-left-width) var( --puck-frame-width ) var(--puck-sidebar-right-width);
  }
}
@media (min-width: 458px) {
  ._PuckLayout-mounted_tzaxg_156 ._PuckLayout-inner_tzaxg_40 {
    --puck-frame-width: minmax(266px, auto);
  }
}
@media (min-width: 638px) {
  ._PuckLayout_tzaxg_36 ._PuckLayout-inner_tzaxg_40 {
    --puck-sidebar-width: minmax(186px, 250px);
  }
}
@media (min-width: 766px) {
  ._PuckLayout_tzaxg_36 ._PuckLayout-inner_tzaxg_40 {
    --puck-frame-width: auto;
  }
}
@media (min-width: 990px) {
  ._PuckLayout_tzaxg_36 ._PuckLayout-inner_tzaxg_40 {
    --puck-sidebar-width: 256px;
  }
}
@media (min-width: 1198px) {
  ._PuckLayout_tzaxg_36 ._PuckLayout-inner_tzaxg_40 {
    --puck-sidebar-width: 274px;
  }
}
@media (min-width: 1398px) {
  ._PuckLayout_tzaxg_36 ._PuckLayout-inner_tzaxg_40 {
    --puck-sidebar-width: 290px;
  }
}
@media (min-width: 1598px) {
  ._PuckLayout_tzaxg_36 ._PuckLayout-inner_tzaxg_40 {
    --puck-sidebar-width: 320px;
  }
}
._PuckLayout-nav_tzaxg_197 {
  border-top: var(--puck-border-width-regular) solid var(--puck-color-border);
  background-color: var( --puck-pluginbar-color-bg, var(--puck-color-surface-subtle) );
  grid-area: sidenav;
  overflow: hidden;
  width: 100%;
}
@media (min-width: 638px) {
  ._PuckLayout-nav_tzaxg_197 {
    border-top: 0;
    border-right: var(--puck-border-width-regular) solid var(--puck-color-border);
    box-sizing: border-box;
  }
}
._PuckLayout-header_tzaxg_217 {
  grid-area: header;
}
._PuckLayout--leftSideBarVisible_tzaxg_82 ._PuckLayout-header_tzaxg_217 {
  overflow: hidden;
}
@media (min-width: 638px) {
  ._PuckLayout--leftSideBarVisible_tzaxg_82 ._PuckLayout-header_tzaxg_217 {
    overflow: auto;
  }
}
._PuckPluginTab_tzaxg_231 {
  display: none;
  flex-grow: 1;
  max-height: 100%;
}
._PuckPluginTab--visible_tzaxg_237 {
  display: flex;
  flex-direction: column;
  min-height: 0;
}
._PuckPluginTab-body_tzaxg_243 {
  display: flex;
  flex-direction: column;
  flex-grow: 1;
  max-height: 100%;
  min-height: 0;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/MenuBar/styles.module.css/#css-module-data */
._MenuBar_1hxnj_1 {
  background-color: var(--_puck-menu-bar-color-bg, var(--puck-color-surface));
  border-bottom: var(--puck-border-width-regular) solid var(--puck-color-border);
  display: none;
  left: 0;
  margin-top: 1px;
  padding: var(--puck-space-2) var(--puck-space-4);
  position: absolute;
  right: 0;
  top: 100%;
  z-index: 2;
}
._MenuBar--menuOpen_1hxnj_14 {
  display: block;
}
@media (min-width: 638px) {
  ._MenuBar_1hxnj_1 {
    border: none;
    display: block;
    margin-top: 0;
    overflow-y: visible;
    padding: 0;
    position: static;
  }
}
._MenuBar-inner_1hxnj_29 {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: var(--puck-space-2) var(--puck-space-4);
  justify-content: flex-end;
}
@media (min-width: 638px) {
  ._MenuBar-inner_1hxnj_29 {
    display: flex;
    flex-direction: row;
    flex-wrap: nowrap;
  }
}
._MenuBar-history_1hxnj_45 {
  display: flex;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Puck/components/Header/styles.module.css/#css-module-data */
._PuckHeader_c2nei_1 {
  --_puck-menu-bar-color-bg: var( --puck-header-color-bg, var(--puck-color-surface) );
  background: var(--puck-header-color-bg, var(--puck-color-surface));
  border-bottom: var(--puck-border-width-regular) solid var(--puck-color-border);
  color: var(--puck-header-color-text, var(--puck-color-text));
  --_puck-heading-color: var(--puck-header-color-text, var(--puck-color-text));
  grid-area: header;
  position: relative;
  max-width: 100vw;
}
@media (min-width: 638px) {
  ._PuckHeader_c2nei_1 {
    padding-left: 67px;
  }
  ._PuckHeader--hidePlugins_c2nei_21 {
    padding-left: 0;
  }
}
._PuckHeader-inner_c2nei_26 {
  align-items: end;
  display: grid;
  gap: var(--puck-space-chrome-gutter);
  grid-template-areas: "left middle right";
  grid-template-columns: 1fr auto 1fr;
  grid-template-rows: auto;
  padding: var(--puck-space-chrome-gutter);
}
@media (min-width: 638px) {
  ._PuckHeader-inner_c2nei_26 {
    border-left: var(--puck-border-width-regular) solid var(--puck-color-border);
  }
  ._PuckHeader--hidePlugins_c2nei_21 ._PuckHeader-inner_c2nei_26 {
    border-left: none;
  }
}
._PuckHeader-toggle_c2nei_46 {
  display: flex;
  margin-inline-start: calc(var(--puck-space-1) * -1);
  padding-top: 2px;
}
._PuckHeader-rightSideBarToggle_c2nei_52,
._PuckHeader-leftSideBarToggle_c2nei_53 {
  display: none;
}
@media (min-width: 638px) {
  ._PuckHeader-rightSideBarToggle_c2nei_52,
  ._PuckHeader-leftSideBarToggle_c2nei_53 {
    display: block;
  }
}
._PuckHeader-title_c2nei_64 {
  align-self: center;
}
._PuckHeader-path_c2nei_68 {
  font-family: var(--puck-font-family-monospaced);
  font-size: var(--puck-font-size-xxs);
  font-weight: normal;
  word-break: break-all;
}
._PuckHeader-tools_c2nei_75 {
  display: flex;
  gap: var(--puck-space-4);
  justify-content: flex-end;
}
._PuckHeader-menuButton_c2nei_81 {
  color: var(--puck-color-text-muted);
  margin-inline-start: calc(var(--puck-space-1) * -1);
}
._PuckHeader--menuOpen_c2nei_86 ._PuckHeader-menuButton_c2nei_81 {
  color: var(--puck-color-text);
}
@media (min-width: 638px) {
  ._PuckHeader-menuButton_c2nei_81 {
    display: none;
  }
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/SidebarSection/styles.module.css/#css-module-data */
._SidebarSection_1fbnz_1 {
  display: flex;
  position: relative;
  flex-direction: column;
  color: var(--puck-color-text);
}
._SidebarSection_1fbnz_1:last-of-type {
  flex-grow: 1;
}
._SidebarSection-title_1fbnz_12 {
  background: var(--_puck-sidebar-section-color-bg, var(--puck-color-surface));
  padding: var(--puck-space-4);
  border-bottom: var(--puck-border-width-regular) solid var(--puck-color-border);
  border-top: var(--puck-border-width-regular) solid var(--puck-color-border);
  overflow-x: auto;
}
._SidebarSection-title_1fbnz_12:has(+ * [data-puck-tablist]) {
  border-bottom: none;
  padding-bottom: var(--puck-space-2);
}
._SidebarSection--noBorderTop_1fbnz_25 > ._SidebarSection-title_1fbnz_12 {
  border-top: 0px;
}
._SidebarSection-content_1fbnz_29:last-child {
  padding-bottom: var(--puck-space-1);
}
._SidebarSection_1fbnz_1:last-of-type ._SidebarSection-content_1fbnz_29 {
  border-bottom: none;
  flex-grow: 1;
}
._SidebarSection-breadcrumbLabel_1fbnz_38 {
  background: none;
  border: 0;
  border-radius: var(--puck-radius-xs);
  color: var(--puck-color-interactive);
  cursor: pointer;
  font: inherit;
  flex-shrink: 0;
  padding: 0;
  transition: color var(--puck-duration-fast) var(--puck-ease-exit);
}
._SidebarSection-breadcrumbLabel_1fbnz_38:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: var(--puck-border-width-focus);
}
@media (hover: hover) and (pointer: fine) {
  ._SidebarSection-breadcrumbLabel_1fbnz_38:hover {
    color: var(--puck-color-interactive-hover);
    transition: none;
  }
}
._SidebarSection-breadcrumbLabel_1fbnz_38:active {
  color: var(--puck-color-interactive-active);
  transition: none;
}
._SidebarSection-breadcrumbs_1fbnz_67 {
  align-items: center;
  display: flex;
  gap: var(--puck-space-1);
}
._SidebarSection-breadcrumb_1fbnz_38 {
  align-items: center;
  display: flex;
  gap: var(--puck-space-1);
}
._SidebarSection-heading_1fbnz_79 {
  padding-inline-end: var(--puck-space-4);
}
._SidebarSection-loadingOverlay_1fbnz_83 {
  background: var(--puck-color-surface);
  display: flex;
  justify-content: center;
  align-items: center;
  height: 100%;
  width: 100%;
  top: 0;
  position: absolute;
  z-index: 1;
  pointer-events: all;
  box-sizing: border-box;
  opacity: 0.8;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Breadcrumbs/styles.module.css/#css-module-data */
._Breadcrumbs_8c6w5_1 {
  align-items: center;
  display: flex;
  gap: var(--puck-space-1);
}
._Breadcrumbs-breadcrumbLabel_8c6w5_7 {
  background: none;
  border: 0;
  border-radius: var(--puck-radius-xs);
  color: var(--puck-color-interactive);
  cursor: pointer;
  font: inherit;
  flex-shrink: 0;
  padding: 0;
  transition: color var(--puck-duration-fast) var(--puck-ease-exit);
}
._Breadcrumbs-breadcrumbLabel_8c6w5_7:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: var(--puck-border-width-focus);
}
@media (hover: hover) and (pointer: fine) {
  ._Breadcrumbs-breadcrumbLabel_8c6w5_7:hover {
    color: var(--puck-color-interactive-hover);
    transition: none;
  }
}
._Breadcrumbs-breadcrumbLabel_8c6w5_7:active {
  color: var(--puck-color-interactive-active);
  transition: none;
}
._Breadcrumbs-breadcrumb_8c6w5_7 {
  align-items: center;
  display: flex;
  gap: var(--puck-space-1);
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/ViewportControls/styles.module.css/#css-module-data */
._ViewportControls_v26yb_1 {
  position: relative;
}
._ViewportControls--fullScreen_v26yb_5 {
  border-radius: 32px;
  display: flex;
  position: absolute;
  bottom: var(--puck-space-3);
  right: var(--puck-space-3);
  overflow: hidden;
}
._ViewportControls-toggleButton_v26yb_14 {
  display: none;
}
._ViewportControls--fullScreen_v26yb_5 ._ViewportControls-toggleButton_v26yb_14 {
  align-items: center;
  background-color: var(--puck-color-surface-inverse);
  border: var(--puck-border-width-regular) solid var(--puck-color-border-inverse);
  border-radius: var(--puck-radius-pill);
  cursor: pointer;
  color: var(--puck-color-text-inverse);
  display: flex;
  justify-content: center;
  width: 42px;
  height: 42px;
  z-index: 1;
}
._ViewportControls--fullScreen_v26yb_5 ._ViewportControls-toggleButton_v26yb_14:hover {
  color: var(--puck-color-interactive-inverse-hover);
  border: var(--puck-border-width-regular) solid var(--puck-color-interactive-inverse-hover);
}
._ViewportControls-actions_v26yb_39 {
  display: flex;
}
._ViewportControls-actionsInner_v26yb_43 {
  display: flex;
  box-sizing: border-box;
  justify-content: center;
  margin-left: auto;
  margin-right: auto;
  z-index: 0;
  overflow: hidden;
}
._ViewportControls--fullScreen_v26yb_5 ._ViewportControls-actionsInner_v26yb_43 {
  background: var(--puck-color-surface-muted);
  border: var(--puck-border-width-regular) solid var(--puck-color-border);
  border-radius: var(--puck-radius-pill);
  margin-left: none;
  margin-right: none;
  padding-right: 42px;
}
._ViewportControls--fullScreen_v26yb_5 ._ViewportControls-actionsInner_v26yb_43 {
  transform: translateX(100%);
  transition: transform var(--puck-duration-medium) var(--puck-ease-emphasized);
}
._ViewportControls--fullScreen_v26yb_5._ViewportControls--isExpanded_v26yb_67 ._ViewportControls-actionsInner_v26yb_43 {
  transform: translateX(42px);
}
._ViewportControls-divider_v26yb_72 {
  border-inline-end: var(--puck-border-width-regular) solid var(--puck-color-border);
  margin-bottom: var(--puck-space-2);
  margin-top: var(--puck-space-2);
}
._ViewportControls-zoomSelect_v26yb_79 {
  appearance: none;
  background: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='100' height='100' fill='%23c3c3c3'><polygon points='0,0 100,0 50,50'/></svg>") no-repeat;
  background-size: 10px;
  color: currentColor;
  background-position: calc(100% - 12px) calc(50% + 3px);
  background-repeat: no-repeat;
  border: 0;
  font-size: var(--puck-font-size-xxxs);
  padding: 0;
  padding-left: var(--puck-space-2);
  width: 96px;
}
._ViewportControls--fullScreen_v26yb_5 ._ViewportControls-zoom_v26yb_79 {
  display: none;
}
@media (min-width: 638px) {
  ._ViewportControls-zoom_v26yb_79,
  ._ViewportControls--fullScreen_v26yb_5 ._ViewportControls-zoom_v26yb_79 {
    display: flex;
    justify-content: center;
  }
}
._ViewportControls-zoomSelect_v26yb_79:dir(rtl) {
  background-position: 12px calc(50% + 3px);
}
._ViewportButton-inner_v26yb_110 {
  align-items: center;
  display: flex;
  justify-content: center;
  height: 32px;
  width: 32px;
}
._ViewportButton--isActive_v26yb_118 ._ViewportButton-inner_v26yb_110 {
  color: var(--puck-color-interactive);
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Puck/components/Canvas/styles.module.css/#css-module-data */
._PuckCanvas_zw9iy_1 {
  color: var(--puck-canvas-color-text, var(--puck-color-text));
  background: var(--puck-canvas-color-bg, var(--puck-color-surface-muted));
  display: flex;
  grid-area: editor;
  flex-direction: column;
  padding: var(--puck-space-chrome-gutter);
  position: relative;
  overflow: auto;
}
@media (min-width: 1198px) {
  ._PuckCanvas_zw9iy_1 {
    padding: calc(var(--puck-space-chrome-gutter) * 1.5);
    padding-top: calc(var(--puck-space-chrome-gutter) * 0.5);
  }
  ._PuckCanvas_zw9iy_1:not(._PuckCanvas_zw9iy_1:has(._PuckCanvas-controls_zw9iy_18)) {
    padding-top: calc(var(--puck-space-chrome-gutter) * 1.5);
  }
}
._PuckCanvas--fullScreen_zw9iy_23 {
  padding: 0;
  overflow: hidden;
}
@media (min-width: 1198px) {
  ._PuckCanvas--fullScreen_zw9iy_23 {
    padding: 0;
  }
}
._PuckCanvas-inner_zw9iy_34 {
  display: flex;
  height: 100%;
  justify-content: center;
  min-width: 288px;
  position: relative;
  width: 100%;
}
._PuckCanvas-root_zw9iy_43 {
  background: var(--puck-canvas-preview-color-bg, var(--puck-color-surface));
  outline: var(--puck-border-width-regular) solid var(--puck-color-border);
  box-sizing: content-box;
  min-width: 321px;
  position: absolute;
  pointer-events: none;
  transform-origin: top;
  top: 0;
  bottom: 0;
  opacity: 0;
}
@media (min-width: 1198px) {
  ._PuckCanvas-root_zw9iy_43 {
    min-width: unset;
  }
}
@media (prefers-reduced-motion: reduce) {
  ._PuckCanvas-root_zw9iy_43 {
    transition: none !important;
  }
}
._PuckCanvas--ready_zw9iy_68 ._PuckCanvas-root_zw9iy_43 {
  pointer-events: unset;
  opacity: 1;
}
._PuckCanvas-loader_zw9iy_73 {
  align-items: center;
  color: var(--puck-color-text-subtle);
  display: flex;
  height: 100%;
  justify-content: center;
  transition: opacity var(--puck-duration-slow) var(--puck-ease-entrance);
  opacity: 0;
  pointer-events: none;
}
._PuckCanvas--showLoader_zw9iy_84 ._PuckCanvas-loader_zw9iy_73 {
  opacity: 1;
}
._PuckCanvas--showLoader_zw9iy_84._PuckCanvas--ready_zw9iy_68 ._PuckCanvas-loader_zw9iy_73 {
  opacity: 0;
  height: 0;
  transition: none;
}
._PuckCanvas-controls_zw9iy_18 {
  padding-bottom: calc(var(--puck-space-chrome-gutter) * 0.5);
}
._PuckCanvas--fullScreen_zw9iy_23 ._PuckCanvas-controls_zw9iy_18 {
  padding-bottom: 0;
  z-index: 1;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Puck/components/ResizeHandle/styles.module.css/#css-module-data */
@media (min-width: 766px) {
  ._ResizeHandle_144bf_2 {
    position: absolute;
    width: 5px;
    height: 100%;
    cursor: col-resize;
    z-index: 10;
    background: transparent;
    top: 0;
  }
  ._ResizeHandle_144bf_2:hover {
    background: rgba(0, 0, 0, 0.1);
  }
  ._ResizeHandle--left_144bf_16 {
    right: -3px;
  }
  ._ResizeHandle--right_144bf_20 {
    left: -3px;
  }
}

/* components/Puck/components/ResizeHandle/styles.css */
[data-resize-overlay] {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 9999;
  cursor: col-resize;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Puck/components/Sidebar/styles.module.css/#css-module-data */
._Sidebar_16oed_1 {
  border-block-start: var(--puck-border-width-regular) solid var(--puck-color-border);
  position: relative;
  display: none;
  flex-direction: column;
  overflow-y: auto;
}
._Sidebar--isVisible_16oed_10 {
  display: flex;
}
._Sidebar--left_16oed_14 {
  --_puck-sidebar-section-color-bg: var( --puck-sidebar-left-color-bg, var(--puck-color-surface) );
  background: var( --puck-sidebar-left-color-bg, var(--puck-color-surface-subtle) );
  grid-area: left;
}
@media (min-width: 766px) {
  ._Sidebar--left_16oed_14 {
    border-block-start: 0;
    border-inline-end: var(--puck-border-width-regular) solid var(--puck-color-border);
  }
}
._Sidebar--right_16oed_34 {
  --_puck-sidebar-section-color-bg: var( --puck-sidebar-right-color-bg, var(--puck-color-surface) );
  background: var(--puck-sidebar-right-color-bg, var(--puck-color-surface));
  grid-area: right;
}
@media (min-width: 766px) {
  ._Sidebar--right_16oed_34 {
    border-block-start: 0;
    border-inline-start: var(--puck-border-width-regular) solid var(--puck-color-border);
  }
}
._Sidebar-resizeHandle_16oed_51 {
  position: absolute;
  height: 100%;
}
._Sidebar--left_16oed_14 + ._Sidebar-resizeHandle_16oed_51 {
  grid-area: left;
  justify-self: end;
}
._Sidebar--right_16oed_34 + ._Sidebar-resizeHandle_16oed_51 {
  grid-area: right;
  justify-self: start;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Puck/components/Nav/styles.module.css/#css-module-data */
._Nav_vll2r_1 {
  display: flex;
}
._Nav-list_vll2r_5 {
  display: flex;
  list-style: none;
  margin: 0;
  padding: 0;
  overflow-x: auto;
  gap: var(--puck-space-2);
}
@media (min-width: 638px) {
  ._Nav-list_vll2r_5 {
    padding-top: 32px;
    flex-direction: column;
    gap: var(--puck-space-4);
    width: 100%;
  }
}
._Nav-mobileActions_vll2r_23 {
  align-items: center;
  display: flex;
  justify-content: center;
  margin-inline-start: auto;
  padding: var(--puck-space-1) var(--puck-space-4);
  border-inline-start: var(--puck-border-width-regular) solid var(--puck-color-border);
}
@media (min-width: 638px) {
  ._Nav-mobileActions_vll2r_23 {
    display: none;
  }
}
._NavItem-link_vll2r_39 {
  text-align: center;
  align-items: center;
  color: var(--puck-pluginbar-color-text, var(--puck-color-text-secondary));
  display: flex;
  gap: var(--puck-space-2);
  text-decoration: none;
  cursor: pointer;
  border-radius: var(--puck-radius-m);
  padding: var(--puck-space-2) var(--puck-space-1);
  width: 64px;
  box-sizing: border-box;
}
@media (min-width: 638px) {
  ._NavItem-link_vll2r_39 {
    width: auto;
  }
}
._NavItem_vll2r_39:first-of-type {
  padding-left: var(--puck-space-4);
}
._NavItem_vll2r_39:last-of-type {
  padding-right: var(--puck-space-4);
}
@media (min-width: 638px) {
  ._NavItem_vll2r_39:first-of-type,
  ._NavItem_vll2r_39:last-of-type {
    padding: 0;
  }
}
._NavItem-link_vll2r_39 {
  border-top: var(--puck-border-width-strong) solid transparent;
  border-bottom: var(--puck-border-width-strong) solid transparent;
  border-radius: var(--puck-radius-none);
  flex-direction: column;
  font-size: var(--puck-pluginbar-font-size, var(--puck-font-size-xxxs));
}
@media (min-width: 638px) {
  ._NavItem-link_vll2r_39 {
    border: 0;
    border-left: var(--puck-border-width-strong) solid transparent;
    border-right: var(--puck-border-width-strong) solid transparent;
  }
}
._NavItem-linkIcon_vll2r_90 {
  height: 2em;
  width: 2em;
}
._NavItem-linkIcon_vll2r_90 svg {
  height: 100%;
  width: 100%;
}
._NavItem--active_vll2r_100 > ._NavItem-link_vll2r_39 {
  background-color: var(--puck-color-interactive-subtle);
  color: var( --puck-pluginbar-color-text-selected, var(--puck-color-interactive) );
  font-weight: var(--puck-font-weight-semibold);
}
._NavItem--active_vll2r_100 > ._NavItem-link_vll2r_39 {
  background-color: transparent;
  border-top-color: var(--puck-color-interactive);
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
  font-weight: var(--puck-font-weight-semibold);
}
@media (min-width: 638px) {
  ._NavItem--active_vll2r_100 > ._NavItem-link_vll2r_39 {
    border-top-color: transparent;
    border-right-color: var( --puck-pluginbar-color-text-selected, var(--puck-color-interactive) );
  }
}
._NavItem_vll2r_39:not(._NavItem--active_vll2r_100) > ._NavItem-link_vll2r_39:hover {
  background-color: var( --puck-pluginbar-color-bg-hover, var(--puck-color-interactive-soft) );
  color: var(--puck-pluginbar-color-text-hover, var(--puck-color-interactive));
}
@media (min-width: 638px) {
  ._NavItem--mobileOnly_vll2r_136 {
    display: none;
  }
}
._NavItem--desktopOnly_vll2r_141 {
  display: none;
}
@media (min-width: 638px) {
  ._NavItem--desktopOnly_vll2r_141 {
    display: block;
  }
}

/* css-module:/home/runner/work/puck/puck/packages/core/plugins/blocks/styles.module.css/#css-module-data */
._BlocksPlugin_9af19_1 {
  padding: var(--puck-drawer-space, var(--puck-space-4));
  height: 100%;
  overflow-y: auto;
  box-sizing: border-box;
}

/* css-module:/home/runner/work/puck/puck/packages/core/plugins/outline/styles.module.css/#css-module-data */
._OutlinePlugin_1ylsc_1 {
  display: flex;
  flex-direction: column;
  flex-grow: 1;
  min-height: 0;
  min-width: 0;
  position: relative;
}

/* css-module:/home/runner/work/puck/puck/packages/core/plugins/fields/styles.module.css/#css-module-data */
._FieldsPlugin_1q574_1 {
  background: var(--puck-color-surface);
  height: 100%;
  overflow-y: auto;
}
._FieldsPlugin-header_1q574_7 {
  border-bottom: var(--puck-border-width-regular) solid var(--puck-color-border);
  font-weight: var(--puck-font-weight-semibold);
  padding-bottom: var(--puck-space-2);
  padding-left: var(--puck-space-4);
  padding-right: var(--puck-space-4);
  padding-top: var(--puck-space-2);
}
._FieldsPlugin-header_1q574_7:has(+ * [data-puck-tablist]) {
  border-bottom: none;
}
@media (min-width: 638px) {
  ._FieldsPlugin-header_1q574_7 {
    padding: var(--puck-space-4);
  }
}`,Az=`/* styles/color.css */
@layer puck-tokens {
  :root {
    --puck-color-rose-01: #4a001c;
    --puck-color-rose-02: #670833;
    --puck-color-rose-03: #87114c;
    --puck-color-rose-04: #a81a66;
    --puck-color-rose-05: #bc5089;
    --puck-color-rose-06: #cc7ca5;
    --puck-color-rose-07: #d89aba;
    --puck-color-rose-08: #e3b8cf;
    --puck-color-rose-09: #efd6e3;
    --puck-color-rose-10: #f6eaf1;
    --puck-color-rose-11: #faf4f8;
    --puck-color-rose-12: #fef8fc;
    --puck-color-azure-01: #00175d;
    --puck-color-azure-02: #002c77;
    --puck-color-azure-03: #014292;
    --puck-color-azure-04: #0158ad;
    --puck-color-azure-05: #3479be;
    --puck-color-azure-06: #6499cf;
    --puck-color-azure-07: #88b0da;
    --puck-color-azure-08: #abc7e5;
    --puck-color-azure-09: #cfdff0;
    --puck-color-azure-10: #e7eef7;
    --puck-color-azure-11: #f3f6fb;
    --puck-color-azure-12: #f7faff;
    --puck-color-green-01: #002000;
    --puck-color-green-02: #043604;
    --puck-color-green-03: #084e08;
    --puck-color-green-04: #0c680c;
    --puck-color-green-05: #1d882f;
    --puck-color-green-06: #2faa53;
    --puck-color-green-07: #56c16f;
    --puck-color-green-08: #7dd78b;
    --puck-color-green-09: #b8e8bf;
    --puck-color-green-10: #ddf3e0;
    --puck-color-green-11: #eff8f0;
    --puck-color-green-12: #f3fcf4;
    --puck-color-yellow-01: #211000;
    --puck-color-yellow-02: #362700;
    --puck-color-yellow-03: #4c4000;
    --puck-color-yellow-04: #645a00;
    --puck-color-yellow-05: #877614;
    --puck-color-yellow-06: #ab9429;
    --puck-color-yellow-07: #bfac4e;
    --puck-color-yellow-08: #d4c474;
    --puck-color-yellow-09: #e6deb1;
    --puck-color-yellow-10: #f3efd9;
    --puck-color-yellow-11: #f9f7ed;
    --puck-color-yellow-12: #fcfaf0;
    --puck-color-red-01: #4c0000;
    --puck-color-red-02: #6a0a10;
    --puck-color-red-03: #8a1422;
    --puck-color-red-04: #ac1f35;
    --puck-color-red-05: #bf5366;
    --puck-color-red-06: #ce7e8e;
    --puck-color-red-07: #d99ca8;
    --puck-color-red-08: #e4b9c2;
    --puck-color-red-09: #efd7db;
    --puck-color-red-10: #f6eaec;
    --puck-color-red-11: #faf4f5;
    --puck-color-red-12: #fff9fa;
    --puck-color-grey-01: #181818;
    --puck-color-grey-02: #292929;
    --puck-color-grey-03: #404040;
    --puck-color-grey-04: #5a5a5a;
    --puck-color-grey-05: #767676;
    --puck-color-grey-06: #949494;
    --puck-color-grey-07: #ababab;
    --puck-color-grey-08: #c3c3c3;
    --puck-color-grey-09: #dcdcdc;
    --puck-color-grey-10: #efefef;
    --puck-color-grey-11: #f5f5f5;
    --puck-color-grey-12: #fafafa;
    --puck-color-black: #000000;
    --puck-color-white: #ffffff;
  }
}

/* styles/tokens.css */
@layer puck-tokens {
  :root {
    --puck-color-surface: var(--puck-color-white);
    --puck-color-surface-muted: var(--puck-color-grey-11);
    --puck-color-surface-subtle: var(--puck-color-grey-12);
    --puck-color-surface-inverse: var(--puck-color-grey-01);
    --puck-color-border: var(--puck-color-grey-09);
    --puck-color-border-hover: var(--puck-color-grey-05);
    --puck-color-border-muted: var(--puck-color-grey-10);
    --puck-color-border-inverse: var(--puck-color-grey-05);
    --puck-color-text: var(--puck-color-black);
    --puck-color-text-secondary: var(--puck-color-grey-04);
    --puck-color-text-muted: var(--puck-color-grey-05);
    --puck-color-text-subtle: var(--puck-color-grey-07);
    --puck-color-text-inverse: var(--puck-color-white);
    --puck-opacity-text-inverse: 0.75;
    --puck-color-interactive: var(--puck-color-azure-04);
    --puck-color-interactive-hover: var(--puck-color-azure-03);
    --puck-color-interactive-active: var(--puck-color-azure-02);
    --puck-color-interactive-subtle: var(--puck-color-azure-10);
    --puck-color-interactive-soft: var(--puck-color-azure-11);
    --puck-color-interactive-soft-hover: var(--puck-color-azure-12);
    --puck-color-interactive-neutral-hover: var(--puck-color-grey-10);
    --puck-color-interactive-inverse-hover: var(--puck-color-azure-06);
    --puck-color-interactive-inverse-active: var(--puck-color-azure-07);
    --puck-color-focus-ring: var(--puck-color-azure-05);
    --puck-color-selection-bg: color-mix( in srgb, var(--puck-color-azure-09) 30%, transparent );
    --puck-color-selection-border: var(--puck-color-azure-08);
    --puck-color-line-placeholder: var(--puck-color-azure-06);
    --puck-color-highlight: var(--puck-color-rose-07);
    --puck-color-bg-disabled: var(--puck-color-grey-07);
    --puck-color-text-disabled: var(--puck-color-grey-03);
    --puck-color-overlay-backdrop: color-mix( in srgb, var(--puck-color-black) 75%, transparent );
    --puck-space-1: 4px;
    --puck-space-2: 8px;
    --puck-space-3: 12px;
    --puck-space-4: 16px;
    --puck-space-5: 24px;
    --puck-space-chrome-gutter: var(--puck-space-4);
    --puck-radius-none: 0;
    --puck-radius-xs: 2px;
    --puck-radius-s: 3px;
    --puck-radius-m: 4px;
    --puck-radius-l: 8px;
    --puck-radius-pill: 30px;
    --puck-radius-round: 100%;
    --puck-border-width-hairline: 0.5px;
    --puck-border-width-regular: 1px;
    --puck-border-width-focus: 2px;
    --puck-border-width-strong: 4px;
    --puck-duration-fast: 50ms;
    --puck-duration-medium: 150ms;
    --puck-duration-slow: 250ms;
    --puck-ease-exit: ease-in;
    --puck-ease-emphasized: ease-in-out;
    --puck-ease-entrance: ease-out;
    --puck-font-weight-regular: 400;
    --puck-font-weight-medium: 500;
    --puck-font-weight-semibold: 600;
    --puck-font-weight-bold: 700;
    --puck-font-weight-heavy: 800;
    --puck-letter-spacing-ui: 0.05ch;
    --puck-letter-spacing-heading: 0.08ch;
    --puck-icon-size-xs: 14px;
    --puck-icon-size-s: 16px;
    --puck-icon-size-m: 18px;
    --puck-icon-size-l: 24px;
    --puck-space-m-unitless: 24;
    --puck-user-sidebar-left-width: var(--puck-sidebar-width);
    --puck-user-sidebar-right-width: var(--puck-sidebar-width);
    --puck-slot-min-empty-height: 128px;
    --puck-line-placeholder-width: 2px;
  }
}

/* styles/typography.css */
@layer puck-tokens {
  :root {
    --puck-font-size-scale-base-unitless: 12;
    --puck-font-size-xxxs-unitless: 12;
    --puck-font-size-xxs-unitless: 14;
    --puck-font-size-xs-unitless: 16;
    --puck-font-size-s-unitless: 18;
    --puck-font-size-m-unitless: 21;
    --puck-font-size-l-unitless: 24;
    --puck-font-size-xl-unitless: 28;
    --puck-font-size-xxl-unitless: 36;
    --puck-font-size-xxxl-unitless: 48;
    --puck-font-size-xxxxl-unitless: 56;
    --puck-font-size-xxxs: calc( 1rem * var(--puck-font-size-xxxs-unitless) / 16 );
    --puck-font-size-xxs: calc(1rem * var(--puck-font-size-xxs-unitless) / 16);
    --puck-font-size-xs: calc(1rem * var(--puck-font-size-xs-unitless) / 16);
    --puck-font-size-s: calc(1rem * var(--puck-font-size-s-unitless) / 16);
    --puck-font-size-m: calc(1rem * var(--puck-font-size-m-unitless) / 16);
    --puck-font-size-l: calc(1rem * var(--puck-font-size-l-unitless) / 16);
    --puck-font-size-xl: calc(1rem * var(--puck-font-size-xl-unitless) / 16);
    --puck-font-size-xxl: calc(1rem * var(--puck-font-size-xxl-unitless) / 16);
    --puck-font-size-xxxl: calc( 1rem * var(--puck-font-size-xxxl-unitless) / 16 );
    --puck-font-size-xxxxl: calc( 1rem * var(--puck-font-size-xxxxl-unitless) / 16 );
    --puck-font-size-base: var(--puck-font-size-xs);
    --puck-line-height-reset: 1;
    --puck-line-height-xs: calc( var(--puck-space-m-unitless) / var(--puck-font-size-m-unitless) );
    --puck-line-height-s: calc( var(--puck-space-m-unitless) / var(--puck-font-size-s-unitless) );
    --puck-line-height-m: calc( var(--puck-space-m-unitless) / var(--puck-font-size-xs-unitless) );
    --puck-line-height-l: calc( var(--puck-space-m-unitless) / var(--puck-font-size-xxs-unitless) );
    --puck-line-height-xl: calc( var(--puck-space-m-unitless) / var(--puck-font-size-scale-base-unitless) );
    --puck-line-height-base: var(--puck-line-height-m);
    --puck-fallback-font-stack:
      -apple-system,
      BlinkMacSystemFont,
      Segoe UI,
      Helvetica Neue,
      sans-serif,
      Apple Color Emoji,
      Segoe UI Emoji,
      Segoe UI Symbol;
    --puck-font-family: Inter, var(--puck-fallback-font-stack);
    --puck-font-family-monospaced:
      ui-monospace,
      "Cascadia Code",
      "Source Code Pro",
      Menlo,
      Consolas,
      "DejaVu Sans Mono",
      monospace;
  }
  @supports (font-variation-settings: normal) {
    :root {
      --puck-font-family: InterVariable, var(--puck-fallback-font-stack);
    }
  }
}

/* bundle/core.css */
:root {
  --_puck-styles-loaded: "true";
}
#frame-root {
  height: 1px;
  min-height: 100vh;
}
[data-puck-entry] {
  position: relative;
  z-index: 0;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/ActionBar/styles.module.css/#css-module-data */
._ActionBar_gr1cb_1 {
  align-items: center;
  cursor: default;
  display: flex;
  width: auto;
  padding-top: var(--puck-actionbar-space-y, var(--puck-space-1));
  padding-bottom: var(--puck-actionbar-space-y, var(--puck-space-1));
  padding-inline-start: var(--puck-actionbar-space-x, 0);
  padding-inline-end: var(--puck-actionbar-space-x, 0);
  border-radius: var(--puck-actionbar-radius, var(--puck-radius-l));
  background: var(--puck-actionbar-color-bg, var(--puck-color-surface-inverse));
  color: var(--puck-color-text-inverse);
  font-family: var(--puck-font-family);
  min-height: 26px;
}
._ActionBar-label_gr1cb_17 {
  color: var(--puck-actionbar-color-text, var(--puck-color-text-inverse));
  font-size: var(--puck-actionbar-font-size, var(--puck-font-size-xxxs));
  opacity: var(--puck-actionbar-opacity-text, var(--puck-opacity-text-inverse));
  font-weight: var(--puck-font-weight-medium);
  padding-inline-start: var(--puck-space-2);
  padding-inline-end: var(--puck-space-2);
  margin-inline-start: var(--puck-space-1);
  margin-inline-end: var(--puck-space-1);
  text-overflow: ellipsis;
  white-space: nowrap;
}
._ActionBarAction_gr1cb_30 + ._ActionBar-label_gr1cb_17 {
  padding-inline-start: 0;
}
._ActionBar-label_gr1cb_17 + ._ActionBarAction_gr1cb_30 {
  margin-inline-start: calc(var(--puck-space-1) * -1);
}
._ActionBar-group_gr1cb_38 {
  align-items: center;
  border-inline-start: var(--puck-border-width-hairline) solid var(--puck-actionbar-color-separator, var(--puck-color-border-inverse));
  display: flex;
  height: 100%;
  padding-inline-start: var(--puck-space-1);
  padding-inline-end: var(--puck-space-1);
}
._ActionBar-group_gr1cb_38:first-of-type {
  border-inline-start: 0;
}
._ActionBar-group_gr1cb_38:empty {
  display: none;
}
._ActionBarAction_gr1cb_30 {
  background: transparent;
  border: none;
  color: var(--puck-actionbar-color-text, var(--puck-color-text-inverse));
  cursor: pointer;
  padding: var(--puck-actionbar-action-space, 6px);
  margin-inline-start: var(--puck-space-1);
  margin-inline-end: var(--puck-space-1);
  border-radius: var(--puck-radius-m);
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: var(--puck-actionbar-opacity-text, var(--puck-opacity-text-inverse));
  transition: color var(--puck-duration-fast) var(--puck-ease-exit), opacity var(--puck-duration-fast) var(--puck-ease-exit);
}
._ActionBarAction--disabled_gr1cb_74 {
  cursor: auto;
  color: var( --puck-actionbar-color-action-disabled, var(--puck-color-text-inverse) );
  opacity: var(--puck-actionbar-opacity-action-disabled, 0.54);
}
._ActionBarAction--grab_gr1cb_83 {
  cursor: grab;
  touch-action: none;
}
._ActionBarAction-icon_gr1cb_88 {
  height: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
  width: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
}
._ActionBarAction_gr1cb_30 svg {
  max-width: none !important;
}
._ActionBarAction_gr1cb_30:focus-visible {
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: calc(var(--puck-border-width-focus) * -1);
}
@media (hover: hover) and (pointer: fine) {
  ._ActionBarAction_gr1cb_30:hover:not(._ActionBarAction--disabled_gr1cb_74) {
    color: var( --puck-actionbar-color-action-hover, var(--puck-color-interactive-inverse-hover) );
    opacity: 1;
    transition: none;
  }
}
._ActionBarAction_gr1cb_30:active:not(._ActionBarAction--disabled_gr1cb_74),
._ActionBarAction--active_gr1cb_114 {
  color: var( --puck-actionbar-color-action-active, var(--puck-color-interactive-inverse-active) );
  opacity: 1;
  transition: none;
}
._ActionBar-group_gr1cb_38 * {
  margin: 0;
}
._ActionBar-separator_gr1cb_127 {
  background: var( --puck-actionbar-color-separator, var(--puck-color-border-inverse) );
  margin-inline: var(--puck-space-1);
  width: var( --puck-border-width-hairline );
  height: 100%;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/DraggableComponent/styles.module.css/#css-module-data */
._DraggableComponent_ckmoo_1 {
  position: absolute;
  pointer-events: none;
}
._DraggableComponent_ckmoo_1[popover] {
  opacity: 0.75 !important;
  background: transparent;
  border: 0;
  bottom: auto;
  color: inherit;
  margin: 0;
  overflow: visible;
  padding: 0;
  right: auto;
}
._DraggableComponent-overlayWrapper_ckmoo_19 {
  height: 100%;
  width: 100%;
  top: 0;
  position: absolute;
  pointer-events: none;
  box-sizing: border-box;
  z-index: 1;
}
._DraggableComponent-overlay_ckmoo_19 {
  cursor: pointer;
  height: 100%;
  outline: var( --puck-slot-component-border-width, var(--puck-border-width-focus) ) var( --puck-slot-component-color-overlay-border, var(--puck-color-selection-border) ) solid;
  outline-offset: calc(var(--puck-slot-component-border-width, var(--puck-border-width-focus)) * -1);
  width: 100%;
}
._DraggableComponent_ckmoo_1:focus-visible > ._DraggableComponent-overlayWrapper_ckmoo_19 {
  outline: var(--puck-border-width-regular) solid var(--puck-color-focus-ring);
}
._DraggableComponent-loadingOverlay_ckmoo_51 {
  background: var(--puck-color-surface);
  color: var(--puck-color-text);
  border-radius: var(--puck-radius-m);
  display: flex;
  padding: var(--puck-space-2);
  top: var(--puck-space-2);
  right: var(--puck-space-2);
  position: absolute;
  z-index: 1;
  pointer-events: all;
  box-sizing: border-box;
  opacity: 0.8;
  z-index: 1;
}
._DraggableComponent--hover_ckmoo_67 > ._DraggableComponent-overlayWrapper_ckmoo_19 > ._DraggableComponent-overlay_ckmoo_19 {
  background: var( --puck-slot-component-color-overlay, var(--puck-color-selection-bg) );
  outline: var( --puck-slot-component-border-width, var(--puck-border-width-focus) ) var( --puck-slot-component-color-overlay-border, var(--puck-color-selection-border) ) solid;
}
._DraggableComponent--isSelected_ckmoo_85 > ._DraggableComponent-overlayWrapper_ckmoo_19 > ._DraggableComponent-overlay_ckmoo_19 {
  outline-color: var( --puck-slot-component-color-border-selected, var(--puck-color-selection-border) );
}
._DraggableComponent_ckmoo_1:has(._DraggableComponent--hover_ckmoo_67 > ._DraggableComponent-overlayWrapper_ckmoo_19) > ._DraggableComponent-overlayWrapper_ckmoo_19 {
  display: none;
}
._DraggableComponent-actionsOverlay_ckmoo_102 {
  position: sticky;
  opacity: 0;
  pointer-events: none;
  z-index: 2;
}
._DraggableComponent--isSelected_ckmoo_85 ._DraggableComponent-actionsOverlay_ckmoo_102 {
  opacity: 1;
  pointer-events: auto;
}
._DraggableComponent-actions_ckmoo_102 {
  position: absolute;
  width: auto;
  cursor: grab;
  display: flex;
  box-sizing: border-box;
  transform-origin: right top;
  min-height: 36px;
}
._DraggableComponent-actionsAction_ckmoo_124 {
  height: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
  width: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Drawer/styles.module.css/#css-module-data */
._Drawer_1n90m_1 {
  display: flex;
  flex-direction: column;
  font-family: var(--puck-font-family);
  gap: var(--puck-space-3);
}
._Drawer-draggable_1n90m_8 {
  position: relative;
}
._Drawer-draggableBg_1n90m_12 {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  pointer-events: none;
  z-index: -1;
}
._DrawerItem-draggable_1n90m_22 {
  background: var(--puck-drawer-item-color-bg, var(--puck-color-surface));
  color: var(--puck-drawer-item-color-text, var(--puck-color-text));
  cursor: grab;
  padding: var(--puck-drawer-item-space, var(--puck-space-3));
  display: flex;
  border: var(--puck-drawer-item-border-width, var(--puck-border-width-regular)) var(--puck-drawer-item-color-border, var(--puck-color-border)) solid;
  border-radius: var(--puck-drawer-item-radius, var(--puck-radius-m));
  font-size: var(--puck-drawer-item-font-size, var(--puck-font-size-xxs));
  justify-content: space-between;
  align-items: center;
  transition: background-color var(--puck-duration-fast) var(--puck-ease-exit), color var(--puck-duration-fast) var(--puck-ease-exit);
}
._DrawerItem--disabled_1n90m_38 ._DrawerItem-draggable_1n90m_22 {
  background: var(--puck-color-surface-muted);
  color: var(--puck-color-text-muted);
  cursor: not-allowed;
}
._DrawerItem_1n90m_22:focus-visible {
  outline: 0;
}
._Drawer_1n90m_1:not(._Drawer--isDraggingFrom_1n90m_48) ._DrawerItem_1n90m_22:focus-visible ._DrawerItem-draggable_1n90m_22 {
  border-radius: var(--puck-radius-m);
  outline: var(--puck-border-width-focus) solid var(--puck-color-focus-ring);
  outline-offset: var(--puck-border-width-focus);
}
@media (hover: hover) and (pointer: fine) {
  ._Drawer_1n90m_1:not(._Drawer--isDraggingFrom_1n90m_48) ._DrawerItem_1n90m_22:not(._DrawerItem--disabled_1n90m_38) ._DrawerItem-draggable_1n90m_22:hover {
    background-color: var( --puck-drawer-item-color-bg-hover, var(--puck-color-interactive-soft-hover) );
    color: var( --puck-drawer-item-color-text-hover, var(--puck-color-interactive) );
    transition: none;
  }
}
._DrawerItem-name_1n90m_72 {
  overflow-x: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/DropZone/styles.module.css/#css-module-data */
._DropZone_wc2ks_1 {
  position: relative;
  height: 100%;
  min-height: var(--puck-slot-min-empty-height);
  outline-offset: calc(var(--puck-slot-border-width, var(--puck-border-width-focus)) * -1);
  width: 100%;
}
._DropZone--hasChildren_wc2ks_11 {
  min-height: 0;
}
._DropZone_wc2ks_1:empty {
  min-height: var(--puck-slot-min-empty-height);
}
[data-puck-entry]:not([data-puck-dragging]) ._DropZone_wc2ks_1 {
  transition: min-height var(--puck-duration-medium) var(--puck-ease-exit);
}
._DropZone--isAreaSelected_wc2ks_24,
._DropZone--hoveringOverArea_wc2ks_25:not(._DropZone--isRootZone_wc2ks_25) {
  background: var(--puck-slot-color-bg, var(--puck-color-selection-bg));
  outline: var(--puck-slot-border-width, var(--puck-border-width-focus)) var(--puck-slot-border-style, dashed) var(--puck-slot-color-border, var(--puck-color-selection-border));
}
._DropZone_wc2ks_1:empty {
  background: var(--puck-slot-color-bg, var(--puck-color-selection-bg));
  outline: var(--puck-slot-border-width, var(--puck-border-width-focus)) var(--puck-slot-border-style, dashed) var(--puck-slot-color-border, var(--puck-color-selection-border));
}
._DropZone-item_wc2ks_39 {
  position: relative;
}
._DropZone-linePlaceholder_wc2ks_43 {
  background: var( --puck-slot-component-color-placeholder, var(--puck-color-line-placeholder) );
  border-radius: calc(var(--puck-line-placeholder-width, 2px) / 2);
  pointer-events: none;
  position: absolute;
  z-index: 1;
}
._DropZone-hitbox_wc2ks_55 {
  position: absolute;
  bottom: calc(var(--puck-space-3) * -1);
  height: var(--puck-space-5);
  width: 100%;
  z-index: 1;
}
[data-puck-dragging] ._DropZone--isEnabled_wc2ks_63 {
  outline: var(--puck-slot-border-width, var(--puck-border-width-focus)) var(--puck-slot-border-style, dashed) var(--puck-slot-color-border, var(--puck-color-selection-border));
}
._DropZone_wc2ks_1 > *:not([data-puck-component]):not([data-puck-line-placeholder]) {
  opacity: 0;
}
body:has(._DropZone--isAnimating_wc2ks_74:empty) [data-puck-overlay] {
  opacity: 0 !important;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/InlineTextField/styles.module.css/#css-module-data */
._InlineTextField_blawx_1 {
  cursor: text;
  display: inline-block;
  white-space: pre-wrap;
  text-decoration: inherit;
  overflow-wrap: inherit;
}
[data-dnd-dragging] ._InlineTextField_blawx_1 {
  cursor: none;
  caret-color: transparent;
}
[data-dnd-dragging] ._InlineTextField_blawx_1::selection {
  display: none;
}
._InlineTextField_blawx_1:empty::before {
  content: attr(data-placeholder);
  opacity: 0.5;
  pointer-events: none;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/Loader/styles.module.css/#css-module-data */
@keyframes _loader-animation_1w5zn_1 {
  0% {
    transform: rotate(0deg) scale(1);
  }
  50% {
    transform: rotate(180deg) scale(0.8);
  }
  100% {
    transform: rotate(360deg) scale(1);
  }
}
._Loader_1w5zn_13 {
  background: transparent;
  border-radius: var(--puck-radius-round);
  border: var(--puck-border-width-focus) solid currentColor;
  border-bottom-color: transparent;
  display: inline-block;
  animation: _loader-animation_1w5zn_1 1s 0s infinite linear;
  animation-fill-mode: both;
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/RichTextMenu/styles.module.css/#css-module-data */
._RichTextMenu_1ve2j_1 {
  display: flex;
  flex-direction: row;
  flex-wrap: nowrap;
}
._RichTextMenu--form_1ve2j_7 {
  border-top-left-radius: var(--puck-field-radius, var(--puck-radius-m));
  border-top-right-radius: var(--puck-field-radius, var(--puck-radius-m));
  padding: var(--puck-field-richtext-menu-space-y, 6px) var(--puck-field-richtext-menu-space-x, 6px);
  background-color: var( --puck-field-richtext-menu-color-bg, var(--puck-color-surface-subtle) );
  position: relative;
  scrollbar-width: none;
  overflow-x: auto;
}
._RichTextMenu-group_1ve2j_21 {
  display: flex;
  align-items: space-between;
  flex-direction: row;
  flex-wrap: nowrap;
  padding-inline: 6px;
  gap: 2px;
  position: relative;
}
._RichTextMenu-group_1ve2j_21:first-of-type {
  padding-left: 0;
}
._RichTextMenu-group_1ve2j_21:last-of-type {
  padding-right: 0;
}
._RichTextMenu--inline_1ve2j_39 ._RichTextMenu-group_1ve2j_21 {
  color: var(--puck-color-text-inverse);
  gap: 0px;
  flex-wrap: nowrap;
}
._RichTextMenu-group_1ve2j_21 + ._RichTextMenu-group_1ve2j_21 {
  border-left: var(--puck-border-width-regular) solid var( --puck-field-richtext-menu-color-separator, var(--puck-color-border-muted) );
}
._RichTextMenu--inline_1ve2j_39 ._RichTextMenu-group_1ve2j_21 + ._RichTextMenu-group_1ve2j_21 {
  border-left: var(--puck-border-width-hairline) solid var(--puck-color-border-inverse);
}

/* css-module:/home/runner/work/puck/puck/packages/core/components/RichTextMenu/components/Control/styles.module.css/#css-module-data */
._Control_id4pm_1 .lucide {
  height: var(--puck-icon-size-m);
  width: var(--puck-icon-size-m);
}
._Control--inline_id4pm_6 .lucide {
  height: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
  width: var(--puck-actionbar-action-size, var(--puck-icon-size-s));
}

/* components/DraggableComponent/styles.css */
[data-puck-component] * {
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}
[data-puck-component] {
  cursor: grab;
  pointer-events: auto !important;
  user-select: none;
  -webkit-user-select: none;
}
[data-puck-dropzone] {
  pointer-events: auto !important;
}
[data-puck-disabled] {
  cursor: pointer;
}
[data-dnd-placeholder]:not([data-puck-line-drag] *) {
  background: var( --puck-slot-component-color-placeholder, var(--puck-color-azure-06) ) !important;
  border: none !important;
  color: transparent !important;
  opacity: 0.3 !important;
  outline: none !important;
  transition: none !important;
}
[data-dnd-placeholder]:not([data-puck-line-drag] *) *,
[data-dnd-placeholder]:not([data-puck-line-drag] *)::after,
[data-dnd-placeholder]:not([data-puck-line-drag] *)::before {
  opacity: 0 !important;
}
[data-puck-line-drag] [data-dnd-placeholder] {
  opacity: 0.4 !important;
  outline: none !important;
  transition: none !important;
}
[data-puck-line-drag] [data-dnd-dragging][data-puck-component] {
  opacity: 0.9 !important;
}
[data-dnd-dragging][data-puck-component] {
  pointer-events: none !important;
  outline: var( --puck-slot-component-border-width, var(--puck-border-width-focus) ) var(--puck-slot-component-color-border-dragging, var(--puck-color-azure-09)) solid !important;
  outline-offset: calc(var(--puck-slot-component-border-width, var(--puck-border-width-focus)) * -1) !important;
}
[data-dnd-dragging][data-puck-component] > :first-child {
  margin-top: 0 !important;
}
[data-dnd-dragging][data-puck-component] > :last-child {
  margin-bottom: 0 !important;
}

/* lib/overlay-portal/styles.css */
[data-puck-overlay-portal],
[data-puck-overlay-portal] * {
  pointer-events: auto !important;
}
[data-puck-entry][data-puck-dragging] [data-puck-overlay-portal],
[data-puck-entry][data-puck-dragging] [data-puck-overlay-portal] * {
  pointer-events: none !important;
}
[data-puck-entry][data-puck-preview-mode=edit] [data-puck-overlay-portal]:hover {
  outline: 2px var(--puck-color-azure-09, #cfdff0) dashed;
  outline-offset: 2px;
}
[data-puck-entry][data-puck-preview-mode=edit] [data-puck-overlay-portal]:focus-within {
  outline: 2px var(--puck-color-azure-07, #88b0da) dashed;
  outline-offset: 2px;
}`,bm="data-puck-style-source",ym="puck",Pz="data-puck-style-id",xm={uiDefault:"ui-default",iframeInteractions:"iframe-styles"},bp=new WeakMap,Mz=e=>{if(e)return e;if(!(typeof document>"u"))return document},Dz=e=>{const t=bp.get(e);if(t)return t;const r=new Map;return bp.set(e,r),r},km=(e,t,r=!1)=>{const n=e.head;if(n){if(t.parentElement!==n){r?n.prepend(t):n.append(t);return}r&&n.firstChild!==t&&n.prepend(t),!r&&n.lastChild!==t&&n.append(t)}},Tz=(e,t,r,n=!1)=>{const o=e.createElement("style");return o.setAttribute(bm,ym),o.setAttribute(Pz,t),o.textContent=r,km(e,o,n),o},wm=e=>(e==null?void 0:e.getAttribute(bm))===ym,Sm=e=>{const t=Mz(e==null?void 0:e.document);v.useInsertionEffect(()=>{if(!e||!t)return;const r=Dz(t),n=r.get(e.id);if(n)n.count=n.count+1,n.el.textContent!==e.cssText&&(n.el.textContent=e.cssText),km(t,n.el,e.prepend);else{const o=Tz(t,e.id,e.cssText,e.prepend);r.set(e.id,{count:1,el:o})}return()=>{const o=r.get(e.id);o&&(o.count=o.count-1,o.count<=0&&(o.el.remove(),r.delete(e.id)))}},[e==null?void 0:e.cssText,e==null?void 0:e.id,e==null?void 0:e.prepend,e==null?void 0:e.document,t])},Wi=null,Oz=()=>Wi!==null?Wi:typeof document>"u"?!1:(Wi=getComputedStyle(document.documentElement).getPropertyValue("--_puck-styles-loaded").trim()!=="",Wi),Lz=()=>{const e=Oz();Sm(e?null:{cssText:jz,id:xm.uiDefault,prepend:!0}),v.useEffect(()=>{},[])},Rz=e=>{Sm(e?{cssText:Az,document:e,id:xm.iframeInteractions}:null)},Iu='style, link[rel="stylesheet"]',js="data-puck-style-mirror",Im=e=>!e.matches(Iu)||wm(e)?!1:e.tagName==="STYLE"?!!e.innerHTML.trim():!0,Fz=e=>{const t=[];return e.querySelectorAll(Iu).forEach(r=>{Im(r)&&t.push(r)}),t},yp=e=>Array.from(document.styleSheets).find(t=>t.ownerNode.href===e.href),Nz=e=>{if(e)try{return Array.from(e.cssRules).map(t=>t.cssText).join("")}catch{console.warn("Access to stylesheet %s is denied. Ignoring…",e.href)}return""},xp=(e,t)=>{const r=e.attributes;(r==null?void 0:r.length)>0&&Array.from(r).forEach(n=>{t.setAttribute(n.name,n.value)})},kp=e=>setTimeout(e,0),Bz=({children:e,debug:t=!1,onStylesLoaded:r=()=>null,syncHostStyles:n=!0})=>{const{document:o,window:i}=$z();return Rz(o),v.useEffect(()=>{if(!i||!o)return()=>{};let a=[];const s={},l=()=>{a.forEach(({mirror:b})=>{b.remove()}),a=[],Array.from(o.head.querySelectorAll(`[${js}="true"]`)).forEach(b=>{b.remove()}),Object.keys(s).forEach(b=>{delete s[b]})},c=b=>a.findIndex(E=>E.original===b),d=(b,E=!1)=>Oe(null,null,function*(){let x;if(b.nodeName==="LINK"&&E){x=document.createElement("style"),x.type="text/css";let A=yp(b);A||(yield new Promise(j=>{const k=()=>{j(),b.removeEventListener("load",k)};b.addEventListener("load",k)}),A=yp(b));const w=Nz(A);if(!w){t&&console.warn("Tried to load styles for link element, but couldn't find them. Skipping...");return}x.innerHTML=w,x.setAttribute("data-href",b.getAttribute("href"))}else x=b.cloneNode(!0);return x.setAttribute(js,"true"),x}),p=b=>Oe(null,null,function*(){const E=c(b);if(E>-1){t&&console.log("Tried to add an element that was already mirrored. Updating instead..."),a[E].mirror.innerText=b.innerText;return}const x=yield d(b);if(!x)return;const A=_s(x.outerHTML);if(s[A]){t&&console.log("iframe already contains element that is being mirrored. Skipping...");return}s[A]=!0,o.head.append(x),a.push({original:b,mirror:x}),t&&console.log(`Added style node ${b.outerHTML}`)}),f=b=>{var E,x;const A=c(b);if(A===-1){t&&console.log("Tried to remove an element that did not exist. Skipping...");return}const w=_s(b.outerHTML);(x=(E=a[A])==null?void 0:E.mirror)==null||x.remove(),delete s[w],t&&console.log(`Removed style node ${b.outerHTML}`)},g=new MutationObserver(b=>{b.forEach(E=>{E.type==="childList"&&(E.addedNodes.forEach(x=>{if(x.nodeType===Node.TEXT_NODE||x.nodeType===Node.ELEMENT_NODE){const A=x.nodeType===Node.TEXT_NODE?x.parentElement:x;A&&Im(A)&&kp(()=>p(A))}}),E.removedNodes.forEach(x=>{if(x.nodeType===Node.TEXT_NODE||x.nodeType===Node.ELEMENT_NODE){const A=x.nodeType===Node.TEXT_NODE?x.parentElement:x;A&&A.matches(Iu)&&!wm(A)&&kp(()=>f(A))}}))})});if(!n)return r(),()=>{g.disconnect(),l()};const h=i.parent.document,_=Fz(h),y=[];let S=0;const I=h.getElementsByTagName("html")[0];xp(I,o.documentElement);const m=h.getElementsByTagName("body")[0];return xp(m,o.body),Promise.all(_.map((b,E)=>Oe(null,null,function*(){if(b.nodeName==="LINK"){const A=b.href;if(y.indexOf(A)>-1)return;y.push(A)}const x=yield d(b);if(x)return a.push({original:b,mirror:x}),x}))).then(b=>{const E=b.filter(x=>typeof x<"u");E.forEach(x=>{x.onload=()=>{S=S+1,S>=E.length&&r()},x.onerror=()=>{const A=x instanceof HTMLLinkElement?x.href:void 0;console.warn(`AutoFrame couldn't load a stylesheet${A?`: ${A}`:""}. This can happen if the parent document's stylesheet is blocked by the iframe's CSP, returns a non-2xx status, or fails to reach the network.`),S=S+1,S>=E.length&&r()}}),o.head.querySelectorAll(`[${js}="true"]`).forEach(x=>{x.remove()}),o.head.append(...E),E.forEach(x=>{x.nodeName==="STYLE"&&(S=S+1)}),S>=E.length&&r(),g.observe(h.head,{childList:!0,subtree:!0}),E.forEach(x=>{const A=_s(x.outerHTML);s[A]=!0})}),()=>{g.disconnect(),l()}},[n]),u.jsx(u.Fragment,{children:e})},zu=v.createContext({}),$z=()=>v.useContext(zu);function zm(e){var t=e,{children:r,className:n,debug:o,id:i,onReady:a=()=>{},onNotReady:s=()=>{},frameRef:l,syncHostStyles:c=!0}=t,d=Nt(t,["children","className","debug","id","onReady","onNotReady","frameRef","syncHostStyles"]);const[p,f]=v.useState(!1),[g,h]=v.useState({}),[_,y]=v.useState(),[S,I]=v.useState(!1);return v.useEffect(()=>{p&&I(!c)},[p,c]),v.useEffect(()=>{var m;if(l.current){const b=l.current.contentDocument,E=l.current.contentWindow;h({document:b||void 0,window:E||void 0}),y((m=l.current.contentDocument)==null?void 0:m.getElementById("frame-root")),b&&E&&S?a():s()}},[l,p,S]),u.jsx("iframe",B(D({},d),{className:n,id:i,srcDoc:'<!DOCTYPE html><html><head></head><body><div id="frame-root" data-puck-entry translate="no" class="notranslate"></div></body></html>',ref:l,onLoad:()=>{f(!0)},children:u.jsx(zu.Provider,{value:g,children:p&&_&&u.jsx(Bz,{debug:o,onStylesLoaded:()=>I(!0),syncHostStyles:c,children:an.createPortal(r,_)})})}))}zm.displayName="AutoFrame";var Hz=zm;z();var qz=()=>{const e=W(i=>i.config),t=W(i=>i.metadata),r=W(i=>i.state.data),o=W(i=>i.fieldTransforms);return u.jsx(tm,{data:r,config:e,metadata:t,fieldTransforms:o})},Wz=qz;z();var Vz=()=>{var e,t;const r=W(Je(l=>{var c;return(c=l.state.indexes.nodes.root)==null?void 0:c.flatData.props})),n=W(l=>l.config),o=W(l=>l.metadata),i=v.useMemo(()=>{const l=Yn({props:r??{}});return Gp(l)},[r]),a=Yg({component:i}),s=v.useMemo(()=>B(D({},a),{children:u.jsx(Dl,{zone:st}),puck:{renderDropZone:Dl,isEditing:!0,dragRef:null,metadata:o},editMode:!0}),[a,o]);return(e=n.root)!=null&&e.render?(t=n.root)==null?void 0:t.render(B(D({},s),{id:"puck-root"})):u.jsx(u.Fragment,{children:s.children})},Zz=Vz;z();var Uz={PuckPreview:"_PuckPreview_zbic3_1","PuckPreview-frame":"_PuckPreview-frame_zbic3_6"},As=re("PuckPreview",Uz),Gz=e=>{const t=W(r=>r.status);v.useEffect(()=>{if(e.current&&t==="READY"){const r=e.current,n=a=>{const s=new Bg("pointermove",B(D({},a),{bubbles:!0,cancelable:!1,clientX:a.clientX,clientY:a.clientY,pointerId:a.pointerId,pointerType:a.pointerType,isPrimary:a.isPrimary,originalTarget:a.target}));r.dispatchEvent(s)},o=()=>{var a;i(),(a=r.contentDocument)==null||a.addEventListener("pointermove",n,{capture:!0})},i=()=>{var a;(a=r.contentDocument)==null||a.removeEventListener("pointermove",n)};return o(),()=>{i()}}},[t])},Yz=e=>{const t=W(o=>o.state.ui.previewMode),r=W(o=>o.status),n=W(o=>o.iframe.enabled);v.useEffect(()=>{var o,i;const a=n?(i=(o=e.current)==null?void 0:o.contentDocument)==null?void 0:i.querySelector("[data-puck-entry]"):e.current;a==null||a.setAttribute("data-puck-preview-mode",t)},[t,r,n])},Em=({id:e="puck-preview"})=>{const t=W(c=>c.dispatch),r=W(c=>c.setStatus),n=W(c=>c.iframe),o=W(c=>c.overrides),i=W(c=>c.state.ui.previewMode==="edit"),a=v.useMemo(()=>o.iframe,[o]),s=v.useRef(null);Gz(s),Yz(s);const l=i?u.jsx(Zz,{}):u.jsx(Wz,{});return v.useEffect(()=>{n.enabled||r("READY")},[n.enabled]),u.jsx("div",{className:As(),id:e,"data-puck-preview":!0,onClick:c=>{const d=c.target;!d.hasAttribute("data-puck-component")&&!d.hasAttribute("data-puck-dropzone")&&!d.hasAttribute("data-puck-overlay-portal")&&!d.closest("[data-puck-viewport-controls]")&&t({type:"setUi",ui:{itemSelector:null}})},children:n.enabled?u.jsx(Hz,{id:"preview-frame",className:As("frame"),"data-rfd-iframe":!0,syncHostStyles:n.syncHostStyles,onReady:()=>{r("READY")},onNotReady:()=>{r("MOUNTED")},frameRef:s,children:u.jsx(zu.Consumer,{children:({document:c})=>a?u.jsx(a,{document:c,children:l}):l})}):u.jsx("div",{id:"preview-frame",className:`${As("frame")} notranslate`,ref:s,"data-puck-entry":!0,translate:"no",children:l})})};z();z();var wp=(e,t)=>n=>{const o=t?t(n):n.children;return e?e(B(D({},n),{children:o})):o},Kz=({overrides:e,plugins:t})=>{const r=D({},e);e!=null&&e.fieldTypes&&(r.fieldTypes=D({},e.fieldTypes));const n=D({},e==null?void 0:e.fieldTypes);return t==null||t.forEach(o=>{o.overrides&&Object.keys(o.overrides).forEach(i=>{var a;const s=i;if(!((a=o.overrides)!=null&&a[s]))return;if(s==="fieldTypes"){const d=o.overrides.fieldTypes;Object.keys(d).forEach(p=>{if(r.fieldTypes=r.fieldTypes||{},zg(d,p)){r.fieldTypes[p]=null;return}const f=n[p],g=d[p],h=wp(g,f);r.fieldTypes[p]=h,n[p]=h});return}const l=r[s],c=wp(o.overrides[s],l);r[s]=c})}),r},Xz=({overrides:e,plugins:t})=>v.useMemo(()=>Kz({overrides:e,plugins:t}),[t,e]);z();z();var Eu={Puck:"_Puck_tzaxg_19","Puck-portal":"_Puck-portal_tzaxg_31",PuckLayout:"_PuckLayout_tzaxg_36","PuckLayout-inner":"_PuckLayout-inner_tzaxg_40","Puck--hidePlugins":"_Puck--hidePlugins_tzaxg_73","PuckLayout--mounted":"_PuckLayout--mounted_tzaxg_78","PuckLayout--mobilePanelHeightToggle":"_PuckLayout--mobilePanelHeightToggle_tzaxg_82","PuckLayout--leftSideBarVisible":"_PuckLayout--leftSideBarVisible_tzaxg_82","PuckLayout--isExpanded":"_PuckLayout--isExpanded_tzaxg_90","PuckLayout--mobilePanelHeightMinContent":"_PuckLayout--mobilePanelHeightMinContent_tzaxg_110","PuckLayout--rightSideBarVisible":"_PuckLayout--rightSideBarVisible_tzaxg_137","PuckLayout-mounted":"_PuckLayout-mounted_tzaxg_156","PuckLayout-nav":"_PuckLayout-nav_tzaxg_197","PuckLayout-header":"_PuckLayout-header_tzaxg_217",PuckPluginTab:"_PuckPluginTab_tzaxg_231","PuckPluginTab--visible":"_PuckPluginTab--visible_tzaxg_237","PuckPluginTab-body":"_PuckPluginTab-body_tzaxg_243"};z();var Ll=({children:e})=>u.jsx(u.Fragment,{children:e});z();var Jz=()=>{const e=Ae(),t=v.useCallback(()=>{const r=e.getState().dispatch;r({type:"setUi",ui:n=>({previewMode:n.previewMode==="edit"?"interactive":"edit"})})},[e]);or({meta:!0,i:!0},t),or({ctrl:!0,i:!0},t)};z();z();z();var Qz={MenuBar:"_MenuBar_1hxnj_1","MenuBar--menuOpen":"_MenuBar--menuOpen_1hxnj_14","MenuBar-inner":"_MenuBar-inner_1hxnj_29","MenuBar-history":"_MenuBar-history_1hxnj_45"},Ps=re("MenuBar",Qz);function eE({menuOpen:e=!1,renderHeaderActions:t,setMenuOpen:r}){const n=W(c=>c.history.back),o=W(c=>c.history.forward),i=W(c=>c.history.hasFuture()),a=W(c=>c.history.hasPast()),s=J("header-undo"),l=J("header-redo");return u.jsx("div",{className:Ps({menuOpen:e}),onClick:c=>{var d;const p=c.target;window.matchMedia("(min-width: 638px)").matches||p.tagName==="A"&&((d=p.getAttribute("href"))!=null&&d.startsWith("#"))&&r(!1)},children:u.jsxs("div",{className:Ps("inner"),children:[u.jsxs("div",{className:Ps("history"),children:[u.jsx(nt,{type:"button",title:s,disabled:!a,onClick:n,children:u.jsx(by,{size:21})}),u.jsx(nt,{type:"button",title:l,disabled:!i,onClick:o,children:u.jsx(uy,{size:21})})]}),u.jsx(u.Fragment,{children:t&&t()})]})})}z();var tE={PuckHeader:"_PuckHeader_c2nei_1","PuckHeader--hidePlugins":"_PuckHeader--hidePlugins_c2nei_21","PuckHeader-inner":"_PuckHeader-inner_c2nei_26","PuckHeader-toggle":"_PuckHeader-toggle_c2nei_46","PuckHeader-rightSideBarToggle":"_PuckHeader-rightSideBarToggle_c2nei_52","PuckHeader-leftSideBarToggle":"_PuckHeader-leftSideBarToggle_c2nei_53","PuckHeader-title":"_PuckHeader-title_c2nei_64","PuckHeader-path":"_PuckHeader-path_c2nei_68","PuckHeader-tools":"_PuckHeader-tools_c2nei_75","PuckHeader-menuButton":"_PuckHeader-menuButton_c2nei_81","PuckHeader--menuOpen":"_PuckHeader--menuOpen_c2nei_86"},pr=re("PuckHeader",tE),rE=({hidePlugins:e})=>{const{onPublish:t,renderHeader:r,renderHeaderActions:n,headerTitle:o,headerPath:i,iframe:a}=Ja(),s=W(w=>w.dispatch),l=Ae(),c=v.useMemo(()=>r?(console.warn("`renderHeader` is deprecated. Please use `overrides.header` and the `usePuck` hook instead"),j=>{var k=j,{actions:P}=k,M=Nt(k,["actions"]);const R=r,$=W(N=>N.state);return u.jsx(R,B(D({},M),{dispatch:s,state:$,children:P}))}):Ll,[r]),d=v.useMemo(()=>n?(console.warn("`renderHeaderActions` is deprecated. Please use `overrides.headerActions` and the `usePuck` hook instead."),j=>{const k=n,P=W(M=>M.state);return u.jsx(k,B(D({},j),{dispatch:s,state:P}))}):Ll,[n]),p=W(w=>w.overrides.header||c),f=W(w=>w.overrides.headerActions||d),[g,h]=v.useState(!1),_=W(w=>{var j,k;return(k=((j=w.state.indexes.nodes.root)==null?void 0:j.data).props.title)!=null?k:""}),y=W(w=>w.state.ui.leftSideBarVisible),S=W(w=>w.state.ui.rightSideBarVisible),I=v.useCallback(w=>{const j=window.matchMedia("(min-width: 638px)").matches,k=w==="left"?y:S,P=w==="left"?"rightSideBarVisible":"leftSideBarVisible";s({type:"setUi",ui:D({[`${w}SideBarVisible`]:!k},j?{}:{[P]:!1})})},[s,y,S]),m=J("header-publish"),b=J("label-page"),E=J("header-toggle-leftsidebar"),x=J("header-toggle-rightsidebar"),A=J("header-toggle-menubar");return u.jsx(p,{actions:u.jsx(u.Fragment,{children:u.jsx(f,{children:u.jsx(zl,{onClick:()=>{const w=l.getState().state.data;t&&t(w)},icon:u.jsx(Xu,{size:"14px"}),children:m})})}),children:u.jsx("header",{className:pr({leftSideBarVisible:y,rightSideBarVisible:S,hidePlugins:e}),children:u.jsxs("div",{className:pr("inner"),children:[u.jsxs("div",{className:pr("toggle"),children:[u.jsx("div",{className:pr("leftSideBarToggle"),children:u.jsx(nt,{type:"button",onClick:()=>{I("left")},title:E,children:u.jsx(iy,{focusable:"false"})})}),u.jsx("div",{className:pr("rightSideBarToggle"),children:u.jsx(nt,{type:"button",onClick:()=>{I("right")},title:x,children:u.jsx(ay,{focusable:"false"})})})]}),u.jsx("div",{className:pr("title"),children:u.jsxs(Ka,{rank:"2",size:"xs",children:[o||_||b,i&&u.jsxs(u.Fragment,{children:[" ",u.jsx("code",{className:pr("path"),children:i})]})]})}),u.jsxs("div",{className:pr("tools"),children:[u.jsx("div",{className:pr("menuButton"),children:u.jsx(nt,{type:"button",onClick:()=>h(!g),title:A,children:g?u.jsx(sf,{focusable:"false"}):u.jsx(Bn,{focusable:"false"})})}),u.jsx(eE,{dispatch:s,onPublish:t,menuOpen:g,renderHeaderActions:()=>u.jsx(f,{children:u.jsx(zl,{onClick:()=>{const w=l.getState().state.data;t&&t(w)},icon:u.jsx(Xu,{size:"14px"}),children:m})}),setMenuOpen:h})]})]})})})},nE=v.memo(rE);z();z();var oE={SidebarSection:"_SidebarSection_1fbnz_1","SidebarSection-title":"_SidebarSection-title_1fbnz_12","SidebarSection--noBorderTop":"_SidebarSection--noBorderTop_1fbnz_25","SidebarSection-content":"_SidebarSection-content_1fbnz_29","SidebarSection-breadcrumbLabel":"_SidebarSection-breadcrumbLabel_1fbnz_38","SidebarSection-breadcrumbs":"_SidebarSection-breadcrumbs_1fbnz_67","SidebarSection-breadcrumb":"_SidebarSection-breadcrumb_1fbnz_38","SidebarSection-heading":"_SidebarSection-heading_1fbnz_79","SidebarSection-loadingOverlay":"_SidebarSection-loadingOverlay_1fbnz_83"},Sn=re("SidebarSection",oE),iE=({children:e,title:t,background:r,showBreadcrumbs:n,noBorderTop:o,isLoading:i})=>u.jsxs("div",{className:Sn({noBorderTop:o}),style:{background:r},children:[u.jsx("div",{className:Sn("title"),children:u.jsxs("div",{className:Sn("breadcrumbs"),children:[n&&u.jsx(_m,{}),u.jsx("div",{className:Sn("heading"),children:u.jsx(Ka,{rank:"2",size:"xs",children:t})})]})}),u.jsx("div",{className:Sn("content"),children:e}),i&&u.jsx("div",{className:Sn("loadingOverlay"),children:u.jsx(cn,{size:32})})]});z();z();z();var Cm={ViewportControls:"_ViewportControls_v26yb_1","ViewportControls--fullScreen":"_ViewportControls--fullScreen_v26yb_5","ViewportControls-toggleButton":"_ViewportControls-toggleButton_v26yb_14","ViewportControls-actions":"_ViewportControls-actions_v26yb_39","ViewportControls-actionsInner":"_ViewportControls-actionsInner_v26yb_43","ViewportControls--isExpanded":"_ViewportControls--isExpanded_v26yb_67","ViewportControls-divider":"_ViewportControls-divider_v26yb_72","ViewportControls-zoomSelect":"_ViewportControls-zoomSelect_v26yb_79","ViewportControls-zoom":"_ViewportControls-zoom_v26yb_79","ViewportButton-inner":"_ViewportButton-inner_v26yb_110","ViewportButton--isActive":"_ViewportButton--isActive_v26yb_118"},Sp={Smartphone:u.jsx(fy,{size:16}),Tablet:u.jsx(gy,{size:16}),Monitor:u.jsx(df,{size:16}),FullWidth:u.jsx($b,{size:16})},Sr=re("ViewportControls",Cm),Ip=re("ViewportButton",Cm),Rl=({children:e,title:t,onClick:r,isActive:n,disabled:o})=>u.jsx("span",{className:Ip({isActive:n}),suppressHydrationWarning:!0,children:u.jsx(nt,{type:"button",title:t,disabled:o||n,onClick:r,suppressHydrationWarning:!0,children:u.jsx("span",{className:Ip("inner"),children:e})})}),zp=[{label:"25%",value:.25},{label:"50%",value:.5},{label:"75%",value:.75},{label:"100%",value:1},{label:"125%",value:1.25},{label:"150%",value:1.5},{label:"200%",value:2}],aE=({viewport:e,isActive:t,onClick:r})=>{var n;const o=J("viewport-switch",{label:(n=e.label)!=null?n:""}),i=J("viewport-switch-default");return u.jsx(Rl,{title:e.label?o:i,onClick:r,isActive:t,children:typeof e.icon=="string"?Sp[e.icon]||e.icon:e.icon||Sp.Smartphone})},sE=({autoZoom:e,zoom:t,onViewportChange:r,onZoom:n,fullScreen:o})=>{var i,a;const s=W(m=>m.viewports),l=W(m=>m.state.ui.viewports),c=zp.find(m=>m.value===e),d=J("viewport-zoom-auto",{zoom:(e*100).toFixed(0)}),p=v.useMemo(()=>[...zp,...c?[]:[{value:e,label:d}]].filter(m=>m.value<=e).sort((m,b)=>m.value>b.value?1:-1),[e,d]),[f,g]=v.useState(l.current.width);v.useEffect(()=>{g(l.current.width)},[l.current]);const[h,_]=v.useState(!1),y=J("viewport-zoom-out"),S=J("viewport-zoom-in"),I=J("viewport-toggle-menu");return u.jsxs("div",{className:Sr({isExpanded:h,fullScreen:o}),suppressHydrationWarning:!0,"data-puck-viewport-controls":!0,children:[u.jsx("div",{className:Sr("actions"),children:u.jsxs("div",{className:Sr("actionsInner"),children:[s.map((m,b)=>u.jsx(aE,{viewport:m,onClick:()=>{g(m.width),r(m)},isActive:f===m.width},b)),u.jsx("div",{className:Sr("divider")}),u.jsx(Rl,{title:y,disabled:t<=((i=p[0])==null?void 0:i.value),onClick:()=>{n(p[Math.max(p.findIndex(m=>m.value===t)-1,0)].value)},children:u.jsx(ky,{size:16})}),u.jsx(Rl,{title:S,disabled:t>=((a=p[p.length-1])==null?void 0:a.value),onClick:()=>{n(p[Math.min(p.findIndex(m=>m.value===t)+1,p.length-1)].value)},children:u.jsx(xy,{size:16})}),u.jsxs("div",{className:Sr("zoom"),children:[u.jsx("div",{className:Sr("divider")}),u.jsx("select",{className:Sr("zoomSelect"),value:t.toString(),onChange:m=>{n(parseFloat(m.currentTarget.value))},children:p.map(m=>u.jsx("option",{value:m.value,label:m.label},m.label))})]})]})}),u.jsx("button",{className:Sr("toggleButton"),title:I,onClick:()=>_(m=>!m),children:h?u.jsx(yy,{size:16}):u.jsx(df,{size:16})})]})};z();var lE={PuckCanvas:"_PuckCanvas_zw9iy_1","PuckCanvas-controls":"_PuckCanvas-controls_zw9iy_18","PuckCanvas--fullScreen":"_PuckCanvas--fullScreen_zw9iy_23","PuckCanvas-inner":"_PuckCanvas-inner_zw9iy_34","PuckCanvas-root":"_PuckCanvas-root_zw9iy_43","PuckCanvas--ready":"_PuckCanvas--ready_zw9iy_68","PuckCanvas-loader":"_PuckCanvas-loader_zw9iy_73","PuckCanvas--showLoader":"_PuckCanvas--showLoader_zw9iy_84"};z();var jm=v.createContext(null),cE=({children:e})=>{const t=v.useRef(null),r=v.useMemo(()=>({frameRef:t}),[]);return u.jsx(jm.Provider,{value:r,children:e})},Am=()=>{const e=v.useContext(jm);if(e===null)throw new Error("useCanvasFrame must be used within a FrameProvider");return e},_o=re("PuckCanvas",lE),Ms=150,uE=()=>{var e;const{frameRef:t}=Am(),r=bf(t),{viewports:n=Yo,ui:o}=Ja(),{dispatch:i,overrides:a,setUi:s,zoomConfig:l,setZoomConfig:c,status:d,iframe:p,_experimentalFullScreenCanvas:f}=W(Je(P=>({dispatch:P.dispatch,overrides:P.overrides,setUi:P.setUi,zoomConfig:P.zoomConfig,setZoomConfig:P.setZoomConfig,status:P.status,iframe:P.iframe,_experimentalFullScreenCanvas:P._experimentalFullScreenCanvas}))),{leftSideBarVisible:g,rightSideBarVisible:h,leftSideBarWidth:_,rightSideBarWidth:y,viewports:S}=W(Je(P=>({leftSideBarVisible:P.state.ui.leftSideBarVisible,rightSideBarVisible:P.state.ui.rightSideBarVisible,leftSideBarWidth:P.state.ui.leftSideBarWidth,rightSideBarWidth:P.state.ui.rightSideBarWidth,viewports:P.state.ui.viewports}))),[I,m]=v.useState(!1),b=v.useRef(!1),E=v.useMemo(()=>({children:M})=>u.jsx(u.Fragment,{children:M}),[]),x=v.useMemo(()=>a.preview||E,[a]),A=v.useCallback(()=>{if(t.current){const P=t.current,M=_f(P);return{width:M.contentBox.width,height:M.contentBox.height}}return{width:0,height:0}},[t]);v.useEffect(()=>{r()},[t,g,h,_,y,S]),v.useEffect(()=>{const{height:P}=A();S.current.height==="auto"&&c(B(D({},l),{rootHeight:P/l.zoom}))},[l.zoom,A,c]),v.useEffect(()=>{r()},[S.current.width,S]),v.useEffect(()=>{if(!t.current)return;const P=new ResizeObserver(()=>{b.current||r()});return P.observe(t.current),()=>{P.disconnect()}},[t.current]);const[w,j]=v.useState(!1);v.useEffect(()=>{setTimeout(()=>{j(!0)},500)},[]);const k=Ae();return v.useEffect(()=>{var P,M;if(typeof window>"u"||(P=o==null?void 0:o.viewports)!=null&&P.current)return;const R=window.innerWidth,$=(M=t.current)==null?void 0:M.getBoundingClientRect().width;if(!R||!$||n.length===0)return;const N=Object.values(n).find(G=>G.width==="100%"),F=!!N;let q=Object.entries(n).filter(([G,Z])=>Z.width!=="100%").map(([G,Z])=>({key:G,diff:Math.abs(R-(typeof Z.width=="string"?R:Z.width)),value:Z})).sort((G,Z)=>G.diff>Z.diff?1:-1)[0].value;if(q.width<$&&F&&(q=N),p.enabled){const G=k.getState(),Z={state:B(D({},G.state),{ui:B(D({},G.state.ui),{viewports:B(D({},G.state.ui.viewports),{current:B(D({},G.state.ui.viewports.current),{height:(q==null?void 0:q.height)||"auto",width:q==null?void 0:q.width})})})})};let ae=G.history;G.history.histories.length===1&&(ae=B(D({},ae),{histories:[Z]})),k.setState(B(D({},Z),{history:ae}))}},[n,t.current,p,k,(e=o==null?void 0:o.viewports)==null?void 0:e.current]),u.jsxs("div",{className:_o({ready:d==="READY"||!p.enabled||!p.waitForStyles,showLoader:w,fullScreen:f}),onClick:P=>{const M=P.target;!M.hasAttribute("data-puck-component")&&!M.hasAttribute("data-puck-dropzone")&&!M.hasAttribute("data-puck-overlay-portal")&&!M.closest("[data-puck-viewport-controls]")&&i({type:"setUi",ui:{itemSelector:null},recordHistory:!1})},children:[S.controlsVisible&&p.enabled&&u.jsx("div",{className:_o("controls"),children:u.jsx(sE,{fullScreen:f,autoZoom:l.autoZoom,zoom:l.zoom,onViewportChange:P=>{m(!0),b.current=!0;const M=B(D({},P),{height:P.height||"auto",zoom:l.zoom}),R={viewports:B(D({},S),{current:M})};s(R),r({viewports:B(D({},S),{current:M})})},onZoom:P=>{m(!0),b.current=!0,c(B(D({},l),{zoom:P}))}})}),u.jsxs("div",{className:_o("inner"),ref:t,children:[u.jsx("div",{className:_o("root"),style:{width:p.enabled?S.current.width:"100%",height:l.rootHeight,transform:p.enabled?`scale(${l.zoom})`:void 0,transition:I?`width ${Ms}ms ease-out, height ${Ms}ms ease-out, transform ${Ms}ms ease-out`:"",overflow:p.enabled?void 0:"auto"},suppressHydrationWarning:!0,id:"puck-canvas-root",onTransitionEnd:()=>{m(!1),b.current=!1},children:u.jsx(x,{children:u.jsx(Em,{})})}),u.jsx("div",{className:_o("loader"),children:u.jsx(cn,{size:24})})]})]})};z();function Ep(e,t){const[r,n]=v.useState(null),o=v.useRef(null),i=W(s=>e==="left"?s.state.ui.leftSideBarWidth:s.state.ui.rightSideBarWidth);v.useEffect(()=>{if(typeof window<"u"&&!i)try{const s=localStorage.getItem("puck-sidebar-widths");if(s){const c=JSON.parse(s)[e];c&&t({type:"setUi",ui:{[e==="left"?"leftSideBarWidth":"rightSideBarWidth"]:c}})}}catch(s){console.error(`Failed to load ${e} sidebar width from localStorage`,s)}},[t,e,i]),v.useEffect(()=>{i!==void 0&&n(i)},[i]);const a=v.useCallback(s=>{t({type:"setUi",ui:{[e==="left"?"leftSideBarWidth":"rightSideBarWidth"]:s}});let l={};try{const c=localStorage.getItem("puck-sidebar-widths");l=c?JSON.parse(c):{}}catch(c){console.error(`Failed to save ${e} sidebar width to localStorage`,c)}finally{localStorage.setItem("puck-sidebar-widths",JSON.stringify(B(D({},l),{[e]:s})))}window.dispatchEvent(new CustomEvent("viewportchange",{bubbles:!0,cancelable:!1}))},[t,e]);return{width:r,setWidth:n,sidebarRef:o,handleResizeEnd:a}}z();z();z();var dE={ResizeHandle:"_ResizeHandle_144bf_2","ResizeHandle--left":"_ResizeHandle--left_144bf_16","ResizeHandle--right":"_ResizeHandle--right_144bf_20"},pE=re("ResizeHandle",dE),fE=({position:e,sidebarRef:t,onResize:r,onResizeEnd:n})=>{const{frameRef:o}=Am(),i=bf(o),a=v.useRef(null),s=v.useRef(!1),l=v.useRef(0),c=v.useRef(0),d=v.useRef(null),p=v.useCallback(h=>{if(!s.current)return;const _=h.clientX-l.current,y=e==="left"?c.current+_:c.current-_,S=Math.max(192,y);r(S),h.preventDefault()},[r,e]),f=v.useCallback(()=>{var h,_;if(!s.current)return;(h=d.current)==null||h.call(d);const y=((_=t.current)==null?void 0:_.getBoundingClientRect().width)||0;n(y),i()},[n]),g=v.useCallback(h=>{var _;s.current=!0,l.current=h.clientX,c.current=((_=t.current)==null?void 0:_.getBoundingClientRect().width)||0,document.body.style.cursor="col-resize",document.body.style.userSelect="none";const y=document.createElement("div");y.id="resize-overlay",y.setAttribute("data-resize-overlay",""),document.body.appendChild(y),document.addEventListener("mousemove",p),document.addEventListener("mouseup",f),d.current=()=>{s.current=!1,document.body.style.cursor="",document.body.style.userSelect="",y.remove(),document.removeEventListener("mousemove",p),document.removeEventListener("mouseup",f),d.current=null},h.preventDefault()},[e,p,f]);return v.useEffect(()=>()=>{var h;return(h=d.current)==null?void 0:h.call(d)},[]),u.jsx("div",{ref:a,className:pE({[e]:!0}),onMouseDown:g})};z();var hE={Sidebar:"_Sidebar_16oed_1","Sidebar--isVisible":"_Sidebar--isVisible_16oed_10","Sidebar--left":"_Sidebar--left_16oed_14","Sidebar--right":"_Sidebar--right_16oed_34","Sidebar-resizeHandle":"_Sidebar-resizeHandle_16oed_51"},Cp=re("Sidebar",hE),jp=({position:e,sidebarRef:t,isVisible:r,onResize:n,onResizeEnd:o,children:i})=>u.jsxs(u.Fragment,{children:[u.jsx("div",{ref:t,className:Cp({[e]:!0,isVisible:r}),children:i}),r&&u.jsx("div",{className:`${Cp("resizeHandle")}`,children:u.jsx(fE,{position:e,sidebarRef:t,onResize:n,onResizeEnd:o})})]});z();var vE=e=>{let t=e;for(;t&&t!==document.body;){const r=window.getComputedStyle(t);if(r.display==="none"||r.visibility==="hidden"||r.opacity==="0"||t.getAttribute("aria-hidden")==="true"||t.hasAttribute("hidden"))return!1;t=t.parentElement}return!0},gE=e=>{var t;if(e instanceof HTMLElement)return!0;const r=(t=e==null?void 0:e.ownerDocument)==null?void 0:t.defaultView;return!!r&&e instanceof r.HTMLElement},mE=e=>{var t;if(e!=null&&e.defaultPrevented)return!0;const r=((t=e==null?void 0:e.composedPath)==null?void 0:t.call(e)[0])||(e==null?void 0:e.target)||document.activeElement;if(gE(r)){const o=r.tagName.toLowerCase();if(o==="input"||o==="textarea"||o==="select"||r.isContentEditable)return!0;const i=r.getAttribute("role");if(i==="textbox"||i==="combobox"||i==="searchbox"||i==="listbox"||i==="grid")return!0}const n=document.querySelector('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]');return!!(n&&vE(n))},_E=()=>{const e=Ae(),t=v.useCallback(r=>{var n;if(mE(r))return!1;const{state:o,dispatch:i,permissions:a,selectedItem:s}=e.getState(),l=(n=o.ui)==null?void 0:n.itemSelector;return!(l!=null&&l.zone)||!s||!a.getPermissions({item:s}).delete||i({type:"remove",index:l.index,zone:l.zone}),!0},[e]);or({delete:!0},t),or({backspace:!0},t)};z();z();var Pm={Nav:"_Nav_vll2r_1","Nav-list":"_Nav-list_vll2r_5","Nav-mobileActions":"_Nav-mobileActions_vll2r_23","NavItem-link":"_NavItem-link_vll2r_39",NavItem:"_NavItem_vll2r_39","NavItem-linkIcon":"_NavItem-linkIcon_vll2r_90","NavItem--active":"_NavItem--active_vll2r_100","NavItem--mobileOnly":"_NavItem--mobileOnly_vll2r_136","NavItem--desktopOnly":"_NavItem--desktopOnly_vll2r_141"},Ds=re("Nav",Pm),Vi=re("NavItem",Pm),bE=({label:e,icon:t,onClick:r,isActive:n,mobileOnly:o,desktopOnly:i})=>u.jsx("li",{className:Vi({active:n,mobileOnly:o,desktopOnly:i}),children:r&&u.jsxs("div",{className:Vi("link"),onClick:r,children:[t&&u.jsx("span",{className:Vi("linkIcon"),children:t}),u.jsx("span",{className:Vi("linkLabel"),children:e})]})}),yE=({items:e,mobileActions:t})=>u.jsxs("nav",{className:Ds(),children:[u.jsx("ul",{className:Ds("list"),children:Object.entries(e).map(([r,n])=>u.jsx(bE,D({},n),r))}),t&&u.jsx("div",{className:Ds("mobileActions"),children:t})]});z();var Mm=e=>D({enabled:!0,waitForStyles:!0,syncHostStyles:!0},e),Ap=re("Puck",Eu),Zi=re("PuckLayout",Eu),Pp=re("PuckPluginTab",Eu),xE=typeof window>"u"?v.useEffect:v.useLayoutEffect,kE=()=>{const e=J("label-page"),t=W(r=>{var n,o,i;return r.selectedItem?(o=(n=r.config.components[r.selectedItem.type])==null?void 0:n.label)!=null?o:r.selectedItem.type.toString():(i=r.config.root)==null?void 0:i.label});return u.jsx(iE,{noBorderTop:!0,showBreadcrumbs:!0,title:t||e,children:u.jsx(Su,{})})},wE=({children:e,visible:t,mobileOnly:r})=>u.jsx("div",{className:Pp({visible:t,mobileOnly:r}),children:u.jsx("div",{className:Pp("body"),children:e})}),Dm=({children:e})=>{var t,r;const{iframe:n,initialHistory:o,plugins:i,height:a}=Ja(),s=W(ne=>ne.dnd),l=v.useMemo(()=>Mm(n),[n]);Lz();const c=W(ne=>ne.dispatch),d=W(ne=>ne.state.ui.leftSideBarVisible),p=W(ne=>ne.state.ui.rightSideBarVisible),f=W(ne=>ne.instanceId),{width:g,setWidth:h,sidebarRef:_,handleResizeEnd:y}=Ep("left",c),{width:S,setWidth:I,sidebarRef:m,handleResizeEnd:b}=Ep("right",c);v.useEffect(()=>{window.matchMedia("(min-width: 638px)").matches||c({type:"setUi",ui:{leftSideBarVisible:!1,rightSideBarVisible:!1}});const ne=()=>{window.matchMedia("(min-width: 638px)").matches||c({type:"setUi",ui:se=>D(D({},se),se.rightSideBarVisible?{leftSideBarVisible:!1}:{})})};return window.addEventListener("resize",ne),()=>{window.removeEventListener("resize",ne)}},[]);const E=W(ne=>ne.overrides),x=v.useMemo(()=>E.puck||Ll,[E]),[A,w]=v.useState(!1);xE(()=>{w(!0)},[]);const j=W(ne=>ne.status==="READY");Ey(),v.useEffect(()=>{if(j&&l.enabled){const ne=xt();if(ne)return hf(ne)}},[j,l.enabled]),Jz(),_E();const k={};g&&(k["--puck-user-sidebar-left-width"]=`${g}px`),S&&(k["--puck-user-sidebar-right-width"]=`${S}px`);const P=W(ne=>ne.setUi),M=W(ne=>{var se;return(se=ne.state.ui.plugin)==null?void 0:se.current}),R=Ae(),$=v.useMemo(()=>!!(i!=null&&i.find(ne=>ne.name==="legacy-side-bar")),[i]),N=J("plugin-blocks"),F=J("plugin-outline"),H=J("plugin-fields"),q=v.useMemo(()=>{const ne={},se=[hI({label:N}),fz({label:F})],de=C=>C.name==="legacy-side-bar"?-1:0,K=[...se,...i??[]].sort((C,T)=>de(C)-de(T));return i!=null&&i.some(C=>C.name==="fields")||K.push(Cz({label:H})),K==null||K.forEach(C=>{var T,L,V;C.name&&C.render&&(ne[C.name]&&delete ne[C.name],ne[C.name]={label:(T=C.label)!=null?T:C.name,icon:(L=C.icon)!=null?L:u.jsx(my,{}),onClick:()=>{C.name===M?P(d?{leftSideBarVisible:!1}:{leftSideBarVisible:!0}):C.name&&P({plugin:{current:C.name},leftSideBarVisible:!0})},isActive:d&&M===C.name,render:C.render,mobilePanelHeight:(V=C.mobilePanelHeight)!=null?V:"toggle",mobileOnly:$||C.mobileOnly,desktopOnly:C.name==="legacy-side-bar"||C.desktopOnly})}),ne},[i,M,R,d,N,F,H]),G=M??Object.keys(q)[0],Z=(r=(t=q[G])==null?void 0:t.mobilePanelHeight)!=null?r:"toggle";v.useEffect(()=>{if(!M){const ne=Object.keys(q);P({plugin:{current:ne[0]}})}},[q,M]);const ae=q.fields&&q.fields.mobileOnly===!1,fe=W(ne=>{var se;return(se=ne.state.ui.mobilePanelExpanded)!=null?se:!1}),pe=J("layout-maximize"),_e=J("layout-minimize");return u.jsxs("div",{className:`Puck notranslate ${Ap({hidePlugins:$})}`,id:f,translate:"no",style:{height:a,visibility:"hidden"},children:[u.jsx(ES,{disableAutoScroll:s==null?void 0:s.disableAutoScroll,behavior:s==null?void 0:s.behavior,children:u.jsx(x,{children:e||u.jsx(cE,{children:u.jsx("div",{className:Zi({leftSideBarVisible:d,mounted:A,rightSideBarVisible:!ae&&p,isExpanded:fe,mobilePanelHeightToggle:Z==="toggle",mobilePanelHeightMinContent:Z==="min-content"}),style:{height:a},children:u.jsxs("div",{className:Zi("inner"),style:k,children:[u.jsx("div",{className:Zi("header"),children:u.jsx(nE,{hidePlugins:$})}),u.jsx("div",{className:Zi("nav"),children:u.jsx(yE,{items:q,mobileActions:d&&Z==="toggle"&&u.jsx(nt,{type:"button",title:fe?_e:pe,onClick:()=>{P({mobilePanelExpanded:!fe})},children:fe?u.jsx(ny,{size:21}):u.jsx(ry,{size:21})})})}),u.jsx(jp,{position:"left",sidebarRef:_,isVisible:d,onResize:h,onResizeEnd:y,children:Object.entries(q).map(([ne,{mobileOnly:se,render:de,label:K}])=>u.jsx(wE,{visible:M===ne,mobileOnly:se,children:u.jsx(de,{})},ne))}),u.jsx(uE,{}),!ae&&u.jsx(jp,{position:"right",sidebarRef:m,isVisible:p,onResize:I,onResizeEnd:b,children:u.jsx(kE,{})})]})})})})}),u.jsx("div",{id:"puck-portal-root",className:Ap("portal")})]})},Tm=v.createContext({});function SE(e){return u.jsx(Tm.Provider,{value:e,children:e.children})}var Ja=()=>v.useContext(Tm);function IE({children:e}){const{config:t,data:r,ui:n,onChange:o,permissions:i={},plugins:a,overrides:s,viewports:l=Yo,iframe:c,dnd:d,initialHistory:p,metadata:f,dictionary:g,onAction:h,fieldTransforms:_,_experimentalFullScreenCanvas:y,_experimentalVirtualization:S}=Ja(),I=v.useMemo(()=>Mm(c),[c]),[m]=v.useState(()=>{var N,F,H;const q=D(D({},Ns.ui),n);let G={};Object.keys((r==null?void 0:r.root)||{}).length>0&&!((N=r==null?void 0:r.root)!=null&&N.props)&&console.warn("Warning: Defining props on `root` is deprecated. Please use `root.props`, or republish this page to migrate automatically.");const Z=((F=r==null?void 0:r.root)==null?void 0:F.props)||(r==null?void 0:r.root)||{},ae=D(D({},(H=t.root)==null?void 0:H.defaultProps),Z),fe=Wl(Yn(B(D({},r==null?void 0:r.root),{props:ae})),t),pe=B(D({},Ns),{data:B(D({},r),{root:B(D({},r==null?void 0:r.root),{props:fe.props}),content:r.content||[]}),ui:B(D(D({},q),G),{componentList:t.categories?Object.entries(t.categories).reduce((_e,[ne,se])=>B(D({},_e),{[ne]:{title:se.title,components:se.components,expanded:se.defaultExpanded,visible:se.visible}}),{}):{}})});return zt(pe,t)}),{appendData:b=!0}=p||{},[E]=v.useState([...(p==null?void 0:p.histories)||[],...b?[{state:m}]:[]].map(N=>{let F=D(D({},m),N.state);return N.state.indexes||(F=zt(F,t)),B(D({},N),{state:F})})),x=v.useMemo(()=>(p==null?void 0:p.index)!==void 0&&(p==null?void 0:p.index)>=0&&(p==null?void 0:p.index)<E.length?p==null?void 0:p.index:E.length-1,[]),A=E[x].state,w=Xz({overrides:s,plugins:a}),j=v.useMemo(()=>{const F=(a||[]).reduce((H,q)=>D(D({},H),q.fieldTransforms),{});return D(D({},F),_)},[_,a]),k=ao(),P=v.useCallback(N=>({instanceId:k,state:N,config:t,plugins:a||[],overrides:w,viewports:l,iframe:I,_experimentalFullScreenCanvas:!!y,_experimentalVirtualization:!!S,onAction:h,metadata:f,dictionary:g||{},dnd:d,fieldTransforms:j}),[k,A,t,a,w,l,I,y,S,h,f,g,d,j]),[M]=v.useState(()=>gf(P(A)));v.useEffect(()=>{},[M]),v.useEffect(()=>{const N=M.getState().state;M.setState(D({},P(N)))},[P]),Ay(M,{histories:E,index:x,initialAppState:A});const R=v.useRef(null);v.useEffect(()=>M.subscribe(N=>N.state.data,N=>{if(o){if(Go(N,R.current))return;o(N),R.current=N}}),[o]),Dy(M,i);const $=sI(M);return v.useEffect(()=>{const{resolveAndCommitData:N}=M.getState();setTimeout(()=>{N()},0)},[]),u.jsx(Oa.Provider,{value:M,children:u.jsx(_u.Provider,{value:$,children:e})})}function hn(e){return u.jsx(SE,B(D({},e),{children:u.jsx(IE,B(D({},e),{children:u.jsx(Dm,{children:e.children})}))}))}hn.Components=nm;hn.Fields=Su;hn.Layout=Dm;hn.Outline=mm;hn.Preview=Em;z();z();z();z();z();z();z();z();z();z();z();z();z();Ex();z();const zE=["items","aside"];function Cu(e,t){var n;if(t)return t(e.type);const r=[];for(const o of zE)Array.isArray((n=e.props)==null?void 0:n[o])&&r.push(o);return r}let EE=1;function Pa(e){const t=Math.random().toString(36).slice(2,6);return`${e.toLowerCase()}-${Date.now().toString(36).slice(-4)}-${EE++}-${t}`}function Ln(e,t,r){const n=(o,i,a)=>{var s,l;for(let c=0;c<o.length;c++){const d=o[c],p=i&&a?`${i}:${a}`:"root:default-zone";if(((s=d.props)==null?void 0:s.id)===t)return{item:d,parentId:i,slotKey:a,index:c,zone:p};for(const f of Cu(d,r)){const g=(l=d.props)==null?void 0:l[f];if(Array.isArray(g)){const h=n(g,d.props.id,f);if(h)return h}}}return null};return n(e.content??[],null,null)}function sa(e,t,r){var n;return((n=Ln(e,t,r))==null?void 0:n.item)??null}function ju(e,t,r){return e.map(n=>{var a;let o=t(n);const i=Cu(o,r);if(i.length>0){let s=!1;const l={...o.props};for(const c of i){const d=(a=o.props)==null?void 0:a[c];if(Array.isArray(d)){const p=ju(d,t,r);l[c]=p,s=!0}}s&&(o={...o,props:l})}return o})}function Ui(e,t,r,n){return{...e,content:ju(e.content??[],o=>{var i;return((i=o.props)==null?void 0:i.id)===t?{...o,props:{...o.props,...r}}:o},n)}}function Om(e,t,r){var o,i;const n=[];for(const a of e){if(((o=a.props)==null?void 0:o.id)===t)continue;const s=Cu(a,r);if(s.length>0){const l={...a.props};for(const c of s){const d=(i=a.props)==null?void 0:i[c];Array.isArray(d)&&(l[c]=Om(d,t,r))}n.push({...a,props:l})}else n.push(a)}return n}function CE(e,t,r){return{...e,content:Om(e.content??[],t,r)}}function jE(e,t,r,n,o,i){if(!t){const a=[...e.content??[]];return a.splice(a.length,0,n),{...e,content:a}}return{...e,content:ju(e.content??[],a=>{var l,c;if(((l=a.props)==null?void 0:l.id)!==t)return a;const s=Array.isArray((c=a.props)==null?void 0:c[r])?[...a.props[r]]:[];return s.splice(s.length,0,n),{...a,props:{...a.props,[r]:s}}},i)}}function Fl(e,t){const r=e.content??[];if(!r.some(s=>!t.has(s.type)))return{data:e,changed:!1};const o=[];let i=[];const a=()=>{i.length!==0&&(o.push({type:"Stack",props:{id:Pa("Stack"),gap:"3",align:"stretch",items:i}}),i=[])};for(const s of r)t.has(s.type)?(a(),o.push(s)):i.push(s);return a(),{data:{...e,content:o},changed:!0}}function AE(e,t,r){const n=[],o=(i,a)=>{var s,l,c,d,p,f;for(const g of i){const h=String(((s=g.props)==null?void 0:s.id)??""),_=String(((l=g.props)==null?void 0:l.label)??((c=g.props)==null?void 0:c.text)??((d=g.props)==null?void 0:d.placeholder)??((p=g.props)==null?void 0:p.title)??"");n.push({id:h,type:g.type,depth:a,summary:_,isContainer:r(g.type)});for(const y of t(g.type)){const S=(f=g.props)==null?void 0:f[y];Array.isArray(S)&&o(S,a+1)}}};return o(e.content??[],0),n}const PE={390:"手机",340:"窄抽屉",768:"平板",1280:"桌面"};function ME(e){var i,a;const t=e,r=Array.isArray(t.viewports)&&t.viewports.length>0?t.viewports:[390,340,768,1280],n=((i=t.breakpoints)==null?void 0:i.medium)??600,o=((a=t.breakpoints)==null?void 0:a.expanded)??1024;return r.map(s=>{const l=s<n?"compact":s<o?"medium":"expanded",c=l==="compact"?"紧凑":l==="medium"?"中等":"宽";return{width:s,name:PE[s]??`${s}px`,tier:l,tierLabel:c}})}const DE=new Set(["Row","Grid","Split"]),TE=new Set(["Button","IconButton","Chip","TextField","SegmentedControl"]),OE=new Set(["Text","Button","Chip","Badge"]);function LE(e,t,r,n,o){var s;const i=Math.round(n),a=Math.round(o);if(t==="Grid"){const l=Number(((s=e==null?void 0:e.props)==null?void 0:s.cols)??0);return l>0?{cause:"grid-fixed-cols",msg:`网格列数固定为 ${l} 列，需要 ${i}px，这里只有 ${a}px`}:{cause:"min-width-exceeded",msg:`最小列宽之和超出，需要 ${i}px，这里只有 ${a}px`}}return t==="Split"?{cause:"min-width-exceeded",msg:`两栏最小宽度之和超出，需要 ${i}px，这里只有 ${a}px`}:r<=1?{cause:"text-no-wrap",msg:`内容过长且未换行，需要 ${i}px，这里只有 ${a}px`}:{cause:"row-too-many",msg:`横排里 ${r} 项总宽 ${i}px，这里只有 ${a}px`}}function Lm(e,t,r,n){const o=[],i=s=>{var l;return((l=n[s])==null?void 0:l.slotKeys)??[]};return e.querySelectorAll("[data-puck-id]").forEach(s=>{var p,f;const l=s.dataset.puckId,c=s.dataset.boardType??"";if(!l||!c)return;const d=sa(r,l,i);if(DE.has(c)){const g=s.querySelector(":scope > .cz-board-slot"),h=s.clientWidth,_=Math.max(s.scrollWidth,(g==null?void 0:g.scrollWidth)??0);if(h>0&&_>h+1){const y=Array.isArray((p=d==null?void 0:d.props)==null?void 0:p.items)?d.props.items.length:s.querySelectorAll(":scope [data-puck-id]").length,{cause:S,msg:I}=LE(d,c,y,_,h);o.push({vp:t.width,id:l,type:c,cause:S,badge:"溢出",msg:I,need:Math.round(_),have:Math.round(h)})}return}if(OE.has(c)&&!(c==="Text"&&((f=d==null?void 0:d.props)==null?void 0:f.truncate)===!0)){const g=s.querySelector(".ui-btn, .ui-chip__label, .ui-badge")??s,h=g.clientWidth,_=g.scrollWidth;h>0&&_>h+1&&o.push({vp:t.width,id:l,type:c,cause:c==="Text"?"text-no-wrap":"text-truncated",badge:"截断",msg:`文字需要 ${Math.round(_)}px，这里只有 ${Math.round(h)}px`,need:Math.round(_),have:Math.round(h)})}if(t.tier==="compact"&&TE.has(c)){const h=(s.querySelector('button, input, [role="switch"]')??s).getBoundingClientRect();h.height>0&&h.height<24&&o.push({vp:t.width,id:l,type:c,cause:"touch-target",badge:"触控偏小",msg:`紧凑档触控高度仅 ${Math.round(h.height)}px，小于 24px`,need:24,have:Math.round(h.height)})}}),o}function RE(e,t){const r=t.props??{},n=[],o=[];if(e.type==="Row")r.wrap!==!0&&n.push({key:"row-wrap",title:"允许换行",desc:"放不下的项自动折到下一行",patch:{wrap:!0,overflow:"none"},scope:"all"}),r.overflow!=="more"&&n.push({key:"row-more",title:"收进「更多」",desc:"放不下的尾部子项自动收进更多菜单",patch:{overflow:"more",wrap:!1},scope:"all"}),r.collapse!=="compact"&&o.push({key:"row-collapse",title:"紧凑档改纵向",desc:"仅 < 600px 宽度时纵向排列",patch:{collapse:"compact"},scope:"compact"});else if(e.type==="Grid"){Number(r.cols??0)>0&&n.push({key:"grid-auto",title:"改为自动列数",desc:"列数随容器宽度自动排列",patch:{cols:0},scope:"all"});const a=Number(r.minItem??180),s=Math.max(120,Math.round(a*.7));s<a&&n.push({key:"grid-min",title:`最小列宽改 ${s}`,desc:"调小最小列宽，更多尺寸能放下",patch:{minItem:s},scope:"all"})}else e.type==="Split"?(r.collapse!=="medium"&&n.push({key:"split-collapse-medium",title:"中等档以下收起侧栏",desc:"宽度 < 1024px 时自动收起侧栏",patch:{collapse:"medium"},scope:"all"}),Number(r.sideWidth??220)>160&&n.push({key:"split-side-width",title:"缩小侧栏宽度",desc:"侧栏宽度调小到 160",patch:{sideWidth:160},scope:"all"})):e.type==="Text"?r.truncate!==!0&&n.push({key:"text-truncate",title:"超出省略",desc:"单行超出时显示省略号",patch:{truncate:!0},scope:"all"}):e.cause==="touch-target"&&r.size==="sm"&&n.push({key:"size-md",title:"改为常规尺寸",desc:"控件高度达到 28px 触控标准",patch:{size:"md"},scope:"all"});return[...n,...o]}function FE(e){return e.split(/[-_]+/).filter(Boolean).map(t=>t[0].toUpperCase()+t.slice(1)).join("")}const Rm={Stack:{label:"纵向堆叠",icon:"arrow-down"},Row:{label:"横排",icon:"swap-h"},Grid:{label:"网格",icon:"md-split"},Split:{label:"两栏",icon:"panel-expand"},Surface:{label:"面板",icon:"compact"},ScrollArea:{label:"滚动区",icon:"arrow-up"},Spacer:{label:"占位弹力",icon:"minus"},Text:{label:"文字",icon:"note"},Button:{label:"按钮",icon:"plus"},IconButton:{label:"图标按钮",icon:"star"},Chip:{label:"芯片",icon:"tag"},TextField:{label:"输入框",icon:"pencil"},Switch:{label:"开关",icon:"check"},SegmentedControl:{label:"分段切换",icon:"md-split"},Badge:{label:"徽标",icon:"info"},Card:{label:"卡片",icon:"file"}},NE={gap:"间距",align:"对齐",justify:"分布",wrap:"允许换行",collapse:"紧凑档",overflow:"放不下",minItem:"最小列宽",cols:"列数",side:"侧栏位置",sideWidth:"侧栏宽度",variant:"变体",pad:"内边距",axis:"滚动方向",tone:"语气",truncate:"超出省略",label:"文字",text:"文字",size:"尺寸",disabled:"禁用",loading:"加载中",icon:"图标",placeholder:"占位文字",value:"值",invalid:"校验错误",checked:"开启",selected:"选中",removable:"可移除",interactive:"可交互"},Ts={start:"起",center:"中",end:"末",stretch:"拉伸",baseline:"基线",between:"两端",compact:"紧凑改纵",never:"保持横排",medium:"中等以下",none:"不处理",more:"收进更多",plain:"常规",raised:"浮起",glass:"磨砂",neutral:"常规",ghost:"幽灵",primary:"主要",danger:"危险",accent:"强调",ok:"成功",warn:"警告",body:"正文",title:"标题",heading:"大标题",caption:"说明",default:"默认",muted:"次要",sm:"小",md:"中",lg:"大",y:"纵向",x:"横向",both:"双向"},BE=new Set(Object.keys(Rm)),$E={Stack:{gap:"3",align:"stretch",items:[]},Row:{gap:"2",align:"center",justify:"start",wrap:!0,collapse:"never",overflow:"none",items:[]},Grid:{gap:"3",minItem:180,cols:0,items:[]},Split:{side:"start",sideWidth:220,collapse:"compact",aside:[],items:[]},Surface:{variant:"plain",pad:"4",items:[]},ScrollArea:{axis:"y",items:[]},Spacer:{},Text:{label:"文字内容",variant:"body",tone:"default",truncate:!1},Button:{label:"按钮",variant:"neutral",size:"md",disabled:!1,loading:!1},IconButton:{icon:"star",label:"操作",variant:"ghost",size:"md"},Chip:{label:"芯片",selected:!1,removable:!1,size:"md"},TextField:{placeholder:"请输入",value:"",size:"md",invalid:!1,disabled:!1},Switch:{checked:!0,size:"md",disabled:!1},SegmentedControl:{value:"a",size:"sm"},Badge:{label:"状态",variant:"neutral"},Card:{variant:"raised",interactive:!1,items:[]}},HE={tier:"core",desc:"文本展示",class:"ui-text",variants:["body","title","heading","caption"],props:{label:"text",variant:"variant",tone:["default","muted"],truncate:"bool"}};function qE(e,t){const n={"data-puck-id":t.id,"data-board-type":e},o=t.items,i=t.aside;switch(e){case"Stack":return u.jsx(t_,{...n,"data-board-container":"1",gap:t.gap||"3",align:t.align||"stretch",children:typeof o=="function"?u.jsx(o,{className:"cz-board-slot"}):null});case"Row":{const a=t.overflow==="more";return u.jsxs(e_,{...n,"data-board-container":"1","data-board-overflow":a?"more":void 0,gap:t.gap||"2",align:t.align||"center",justify:t.justify||"start",wrap:!a&&t.wrap!==!1,collapse:t.collapse||"never",overflow:"none",children:[typeof o=="function"?u.jsx(o,{className:"cz-board-slot"}):null,a&&u.jsx(Xr,{size:"md",variant:"neutral","aria-label":"更多",tabIndex:-1,children:u.jsx(Ge,{name:"more",size:14})})]})}case"Grid":return u.jsx(Qm,{...n,"data-board-container":"1",gap:t.gap||"3",minItem:Number(t.minItem)||180,cols:Number(t.cols)||0,children:typeof o=="function"?u.jsx(o,{className:"cz-board-slot"}):null});case"Split":return u.jsx(Jm,{...n,"data-board-container":"1",side:t.side||"start",sideWidth:Number(t.sideWidth)||220,collapse:t.collapse||"compact",aside:typeof i=="function"?u.jsx(i,{className:"cz-board-slot"}):null,children:typeof o=="function"?u.jsx(o,{className:"cz-board-slot"}):null});case"Surface":return u.jsx(Xm,{...n,"data-board-container":"1",variant:t.variant||"plain",pad:t.pad||"4",children:typeof o=="function"?u.jsx(o,{className:"cz-board-slot"}):null});case"ScrollArea":return u.jsx(Km,{...n,"data-board-container":"1",axis:t.axis||"y",children:typeof o=="function"?u.jsx(o,{className:"cz-board-slot"}):null});case"Spacer":return u.jsx(Ym,{...n});case"Text":return u.jsx(Gm,{...n,variant:t.variant||"body",tone:t.tone||"default",truncate:!!t.truncate,children:String(t.label??t.text??"文字内容")});case"Button":return u.jsx("span",{...n,className:"cz-board-leaf",children:u.jsx(tr,{variant:t.variant||"neutral",size:t.size||"md",disabled:!!t.disabled,loading:!!t.loading,tabIndex:-1,children:String(t.label??"按钮")})});case"IconButton":return u.jsx("span",{...n,className:"cz-board-leaf",children:u.jsx(Xr,{variant:t.variant||"ghost",size:t.size||"md","aria-label":String(t.label??"操作"),tabIndex:-1,children:u.jsx(Ge,{name:t.icon||"star",size:14})})});case"Chip":return u.jsx("span",{...n,className:"cz-board-leaf",children:u.jsx(Um,{size:t.size||"md",selected:!!t.selected,onRemove:t.removable?()=>{}:void 0,tabIndex:-1,children:String(t.label??"芯片")})});case"TextField":return u.jsx("span",{...n,className:"cz-board-leaf cz-board-leaf--field",children:u.jsx(zn,{size:t.size||"md",placeholder:String(t.placeholder??"请输入"),defaultValue:t.value?String(t.value):void 0,invalid:!!t.invalid,disabled:!!t.disabled,tabIndex:-1})});case"Switch":return u.jsx("span",{...n,className:"cz-board-leaf",children:u.jsx(Bp,{size:t.size||"md",checked:!!t.checked,disabled:!!t.disabled,"aria-label":"开关",tabIndex:-1})});case"SegmentedControl":return u.jsx("span",{...n,className:"cz-board-leaf",children:u.jsx(Gi,{size:t.size||"sm",value:String(t.value||"a"),onChange:()=>{},items:[{value:"a",label:"选项一"},{value:"b",label:"选项二"}]})});case"Badge":return u.jsx("span",{...n,className:"cz-board-leaf",children:u.jsx(In,{variant:t.variant||"neutral",children:String(t.label??"状态")})});case"Card":return u.jsx(Zm,{...n,"data-board-container":"1",variant:t.variant||"raised",children:typeof o=="function"?u.jsx(o,{className:"cz-board-slot"}):null});default:return u.jsx("div",{...n,children:e})}}function WE(e){var g,h,_,y;const t=e,r=((h=(g=t.scales)==null?void 0:g.space)==null?void 0:h.steps)??["1","2","3","4","5","6"],n={...t.components??{}};n.text||(n.text=HE);const o=[];for(const[S,I]of Object.entries(n)){const m=FE(S);BE.has(m)&&o.push({specKey:S,type:m,comp:I})}const i=o.map(S=>S.type),a=new Set,s={},l={},c=[],d=[];for(const{specKey:S,type:I,comp:m}of o){const b=m.tier==="layout"?"layout":"core";b==="layout"?(a.add(I),c.push(I)):d.push(I);const E=Rm[I]??{label:I,icon:"compact"},x={},A=[],w=[],j={...m.props??{}};I==="Row"&&j.overflow===void 0&&(j.overflow=["none","more"]);for(const[R,$]of Object.entries(j)){const N=NE[R]??R,F=I==="Row"&&R==="collapse"||I==="Split"&&R==="collapse"?"compact":void 0;if($==="slot")x[R]={type:"slot",allow:i},w.push(R);else if(Array.isArray($)){const H=$.map(q=>({value:String(q),label:Ts[String(q)]??String(q)}));x[R]=H.length<=4?{type:"radio",label:N,options:H}:{type:"select",label:N,options:H},A.push({key:R,label:N,kind:"enum",options:H,scope:F})}else if($==="variant"&&((_=m.variants)!=null&&_.length)){const H=m.variants.map(q=>({value:q,label:Ts[q]??q}));x[R]=H.length<=4?{type:"radio",label:N,options:H}:{type:"select",label:N,options:H},A.push({key:R,label:N,kind:"enum",options:H})}else if($==="size"&&((y=m.sizes)!=null&&y.length)){const H=m.sizes.map(q=>({value:q,label:Ts[q]??q}));x[R]={type:"radio",label:N,options:H},A.push({key:R,label:N,kind:"enum",options:H})}else if($==="space"){const H=r.map(q=>({value:q,label:q}));x[R]={type:"select",label:N,options:H},A.push({key:R,label:N,kind:"enum",options:H})}else $==="bool"?(x[R]={type:"radio",label:N,options:[{label:"是",value:!0},{label:"否",value:!1}]},A.push({key:R,label:N,kind:"bool"})):$==="number"?(x[R]={type:"number",label:N},A.push({key:R,label:N,kind:"number"})):($==="text"||$==="icon")&&(x[R]={type:"text",label:N},A.push({key:R,label:N,kind:"text"}))}const k=!!m.container||I==="Card"||w.length>0;k&&w.length===0&&(I==="Split"&&(x.aside={type:"slot",allow:i},w.push("aside")),x.items={type:"slot",allow:i},w.push("items"));const P={...$E[I]??{}};for(const R of w)Array.isArray(P[R])||(P[R]=[]);s[I]={type:I,specKey:S,label:E.label,icon:E.icon,tier:b,isContainer:k,slotKeys:w,fields:A,defaultProps:P};const M={label:E.label,fields:x,defaultProps:P,render:R=>qE(I,R)};l[I]=M}const p={components:l,categories:{layout:{title:"布局",components:c},core:{title:"组件",components:d}},root:{render:({children:S})=>u.jsx("div",{className:"cz-board-root",children:S})}},f=[{group:"布局",items:c.map(S=>s[S])},{group:"组件",items:d.map(S=>s[S])}].filter(S=>S.items.length>0);return{config:p,meta:s,layoutTypes:a,registeredTypes:i,paletteGroups:f}}function VE(e,t){const r=t[e],n={...(r==null?void 0:r.defaultProps)??{},id:Pa(e)};for(const o of(r==null?void 0:r.slotKeys)??[])n[o]=[];return{type:e,props:n}}const Nl="cz-board-design-vars",Mp="cz-board-overlay-css",Dp="data-cz-board-cloned",ZE=`
html, body {
  height: auto !important;
  min-height: 100%;
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
}
.cz-board-root {
  min-height: 120px;
  padding: var(--sp-3);
}
.cz-board-leaf {
  display: inline-flex;
  max-width: 100%;
}
.cz-board-leaf--field {
  flex: 1 1 160px;
  min-width: 140px;
}
.cz-board-leaf--field > * {
  width: 100%;
}
/* 让 Puck Slot 容器透明继承父级布局容器的 flex / grid 排列 */
.ui-stack > .cz-board-slot {
  display: flex;
  flex-direction: column;
  gap: inherit;
  align-items: inherit;
  width: 100%;
  min-width: 0;
}
.ui-row > .cz-board-slot {
  display: flex;
  flex-wrap: inherit;
  flex-direction: inherit;
  align-items: inherit;
  justify-content: inherit;
  gap: inherit;
  flex: 1 1 auto;
  min-width: 0;
}
.ui-row > .cz-board-slot > * {
  flex-shrink: 0;
}
.ui-row > .cz-board-slot > .cz-board-leaf--field,
.ui-row > .cz-board-slot > div:has(> .cz-board-leaf--field) {
  flex: 1 1 160px;
  min-width: 140px;
}
@media (max-width: 599px) {
  .ui-row--collapse > .cz-board-slot > .cz-board-leaf--field,
  .ui-row--collapse > .cz-board-slot > div:has(> .cz-board-leaf--field) {
    flex: none;
    width: 100%;
  }
}
.ui-row[data-board-overflow="more"] > .cz-board-slot {
  flex: 0 1 auto;
}
@media (max-width: 599px) {
  .ui-row[data-board-overflow="more"] > .cz-board-slot > :nth-child(n + 3) {
    display: none;
  }
}
.ui-grid > .cz-board-slot {
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(var(--ui-grid-min, 220px), 1fr));
  gap: inherit;
  width: 100%;
  min-width: 0;
}
.ui-grid--fixed > .cz-board-slot {
  grid-template-columns: repeat(var(--ui-grid-cols, 2), minmax(var(--ui-grid-min, 220px), 1fr));
}
.ui-surface > .cz-board-slot,
.ui-card > .cz-board-slot,
.ui-scroll > .cz-board-slot,
.ui-split__side > .cz-board-slot,
.ui-split__main > .cz-board-slot {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  width: 100%;
  min-width: 0;
}
[data-puck-id] {
  position: relative;
  outline: 1px solid transparent;
  outline-offset: 2px;
  border-radius: var(--r-xs);
  transition: outline-color var(--dur-fast) var(--ease);
}
[data-puck-id].cz-board-is-hov {
  outline: 1px dashed color-mix(in srgb, var(--accent) 55%, transparent);
}
[data-puck-id].cz-board-is-sel {
  outline: 2px solid var(--accent);
  box-shadow: 0 0 0 6px color-mix(in srgb, var(--accent) 14%, transparent);
}
[data-puck-id].cz-board-is-sel::before {
  content: attr(data-board-type);
  position: absolute;
  left: -2px;
  top: -20px;
  padding: 1px var(--sp-1);
  border-radius: var(--r-xs) var(--r-xs) 0 0;
  background: var(--accent);
  color: var(--on-accent);
  font-size: var(--fs-2xs);
  font-family: var(--font-mono);
  line-height: 1.5;
  pointer-events: none;
  z-index: 20;
}
[data-puck-id].cz-board-is-bad {
  outline: 2px solid var(--danger);
  background: color-mix(in srgb, var(--danger) 8%, transparent);
}
`;function Tp(e){const t=e.head;if(!t)return;t.querySelectorAll(`[${Dp}]`).forEach(o=>o.remove());const r=t.querySelector(`#${Nl}`);document.head.querySelectorAll('style, link[rel="stylesheet"]').forEach(o=>{if(o.id==="cz-design-tryon")return;const i=o.cloneNode(!0);i.setAttribute(Dp,"1"),r?t.insertBefore(i,r):t.appendChild(i)})}function Fm(e){Tp(e);let t=e.getElementById(Mp);t||(t=e.createElement("style"),t.id=Mp,t.textContent=ZE,e.head.appendChild(t));const r=new MutationObserver(()=>{Tp(e)});return r.observe(document.head,{childList:!0,subtree:!0,characterData:!0}),()=>r.disconnect()}function Nm(e,t,r,n){e.documentElement.dataset.theme=n;let o=e.getElementById(Nl);o?o.parentNode===e.head&&e.head.appendChild(o):(o=e.createElement("style"),o.id=Nl,e.head.appendChild(o)),o.textContent=r?a_(t,r):""}function Bm(e,t,r,n){var o,i;e.querySelectorAll(".cz-board-is-sel, .cz-board-is-hov, .cz-board-is-bad").forEach(a=>a.classList.remove("cz-board-is-sel","cz-board-is-hov","cz-board-is-bad")),t&&((o=e.querySelector(`[data-puck-id="${CSS.escape(t)}"]`))==null||o.classList.add("cz-board-is-sel")),r&&r!==t&&((i=e.querySelector(`[data-puck-id="${CSS.escape(r)}"]`))==null||i.classList.add("cz-board-is-hov")),n.forEach(a=>{var s;(s=e.querySelector(`[data-puck-id="${CSS.escape(a)}"]`))==null||s.classList.add("cz-board-is-bad")})}const UE='<!doctype html><html><head></head><body><div id="cz-board-mount"></div></body></html>';function Op({width:e,config:t,data:r,spec:n,design:o,mode:i,selectedId:a,hoveredId:s,badIds:l,interactive:c=!0,onDocReady:d,onHeightChange:p,onSelect:f,onHover:g}){const h=v.useRef(null),[_,y]=v.useState(null),[S,I]=v.useState(null),m=v.useRef(d);m.current=d;const b=v.useRef(p);b.current=p;const E=v.useRef(f);E.current=f;const x=v.useRef(g);x.current=g;const A=()=>{var k,P;const w=((k=h.current)==null?void 0:k.contentDocument)??null;if(!w)return;let j=w.getElementById("cz-board-mount");j||(j=w.createElement("div"),j.id="cz-board-mount",w.body.appendChild(j)),I(w),y(j),(P=m.current)==null||P.call(m,w)};return v.useEffect(()=>()=>{var w;(w=m.current)==null||w.call(m,null)},[]),v.useEffect(()=>{if(S)return Fm(S)},[S]),v.useEffect(()=>{S&&Nm(S,n,o,i)},[S,n,o,i]),v.useEffect(()=>{S&&Bm(S,a,s,l)},[S,a,s,l,r]),v.useEffect(()=>{if(!S||!_)return;const w=()=>{var P;const k=Math.max(200,Math.ceil(_.scrollHeight||S.body.scrollHeight||280));(P=b.current)==null||P.call(b,k)};w();const j=new ResizeObserver(w);return j.observe(_),()=>j.disconnect()},[S,_,r,e]),v.useEffect(()=>{if(!S||!c)return;const w=M=>{var R;return((R=M==null?void 0:M.closest)==null?void 0:R.call(M,"[data-puck-id]"))??null},j=M=>{var $;const R=w(M.target);M.preventDefault(),M.stopPropagation(),($=E.current)==null||$.call(E,(R==null?void 0:R.dataset.puckId)??null)},k=M=>{var $;const R=w(M.target);($=x.current)==null||$.call(x,(R==null?void 0:R.dataset.puckId)??null)},P=()=>{var M;return(M=x.current)==null?void 0:M.call(x,null)};return S.addEventListener("click",j,!0),S.addEventListener("mousemove",k),S.addEventListener("mouseleave",P),()=>{S.removeEventListener("click",j,!0),S.removeEventListener("mousemove",k),S.removeEventListener("mouseleave",P)}},[S,c]),u.jsx("iframe",{ref:h,title:`画板预览 ${e}px`,srcDoc:UE,onLoad:A,className:"cz-board-iframe",sandbox:"allow-same-origin allow-scripts",children:_&&an.createPortal(u.jsx(tm,{config:t,data:r}),_)})}const Lp=lI();function Rp(){return{root:{props:{}},content:[{type:"Surface",props:{id:Pa("Surface"),variant:"plain",pad:"4",items:[{type:"Stack",props:{id:Pa("Stack"),gap:"3",align:"stretch",items:[]}}]}}]}}function Fp(){return new Promise(e=>requestAnimationFrame(()=>e()))}function GE({doc:e,spec:t,design:r,mode:n,selectedId:o,hoveredId:i,badIds:a,onDocReady:s,onHeightChange:l,onHover:c,children:d}){const p=v.useRef(s);p.current=s;const f=v.useRef(l);f.current=l;const g=v.useRef(c);return g.current=c,v.useEffect(()=>{if(!e)return;p.current(e);const h=Fm(e);return()=>{h(),p.current(null)}},[e]),v.useEffect(()=>{e&&Nm(e,t,r,n)},[e,t,r,n]),v.useEffect(()=>{e&&Bm(e,o,i,a)},[e,o,i,a]),v.useEffect(()=>{if(!e)return;const h=()=>{var S;const y=Math.max(200,Math.ceil(((S=e.body)==null?void 0:S.scrollHeight)||280));f.current(y)};h();const _=new ResizeObserver(h);return e.body&&_.observe(e.body),()=>_.disconnect()},[e]),v.useEffect(()=>{if(!e)return;const h=y=>{var I;const S=(I=y.target)==null?void 0:I.closest("[data-puck-id]");g.current((S==null?void 0:S.dataset.puckId)??null)},_=()=>g.current(null);return e.addEventListener("mousemove",h),e.addEventListener("mouseleave",_),()=>{e.removeEventListener("mousemove",h),e.removeEventListener("mouseleave",_)}},[e]),u.jsx(u.Fragment,{children:d})}function YE({sessionId:e,cwd:t,spec:r,design:n,mode:o,built:i,viewports:a,boards:s,boardId:l,boardName:c,saveState:d,saveError:p,data:f,editVp:g,hoveredId:h,previewPatch:_,issues:y,checking:S,vpDocsRef:I,previewDocsRef:m,heights:b,onHeightChange:E,onEditVpChange:x,onHoverChange:A,onPreviewPatchChange:w,onCommitData:j,onSwitchBoard:k,onCreateBlank:P,onDeleteCurrent:M,onGenerateBoard:R,onSyncSelectedId:$,onRunMeasure:N}){var Mt,$r;const F=Lp(O=>O.selectedItem),H=Lp(O=>O.history.hasPast),q=cI(),G=((Mt=F==null?void 0:F.props)==null?void 0:Mt.id)??null;v.useEffect(()=>{$(G)},[G,$]);const[Z,ae]=v.useState("props"),[fe,pe]=v.useState("fit"),[_e,ne]=v.useState(.5),[se,de]=v.useState(!1),[K,C]=v.useState(null),[T,L]=v.useState(null),[V,U]=v.useState(!1),[X,le]=v.useState(!1),[ce,be]=v.useState(null),[Fe,Te]=v.useState(!1),[te,oe]=v.useState(!1),[ee,ze]=v.useState(""),[it,jt]=v.useState(!1),[_r,At]=v.useState(""),[cr,Pt]=v.useState(""),Xt=v.useRef(null),Ee=v.useCallback(O=>{var Y;return((Y=i.meta[O])==null?void 0:Y.slotKeys)??[]},[i.meta]),br=v.useCallback(O=>{var Y;return!!((Y=i.meta[O])!=null&&Y.isContainer)},[i.meta]);v.useLayoutEffect(()=>{const O=Xt.current;if(!O)return;const Y=()=>{if(fe==="100"){ne(1);return}const ue=Math.max(240,O.clientWidth-40),ye=Math.max(240,O.clientHeight-40),Ue=24,me=24;let pt=.2;for(let Me=1;Me>=.2;Me-=.01){let ke=0,Qe=0,Si=0;for(const Ii of a){const Au=Ii.width*Me,$m=(b[Ii.width]??320)*Me+me;ke>0&&ke+Ue+Au>ue&&(Si+=Qe+Ue,ke=0,Qe=0),ke+=(ke>0?Ue:0)+Au,Qe=Math.max(Qe,$m)}if(Si+=Qe,Si<=ye&&a.every(Ii=>Ii.width*Me<=ue)){pt=Me;break}}ne(pt)};Y();const Q=new ResizeObserver(Y);return Q.observe(O),()=>Q.disconnect()},[fe,a,b]);const _t=v.useCallback(O=>{const{dispatch:Y}=q();if(!O){Y({type:"setUi",ui:{itemSelector:null}});return}const Q=Ln(f,O,Ee);Q&&Y({type:"setUi",ui:{itemSelector:{index:Q.index,zone:Q.zone}}})},[f,q,Ee]),bt=v.useCallback(O=>{const{dispatch:Y}=q();Y({type:"setData",data:O,recordHistory:!0}),j(O)},[q,j]),Jt=v.useCallback((O,Y,Q)=>{const ue=Ui(f,O,{[Y]:Q},Ee);bt(ue)},[f,bt,Ee]),wi=v.useCallback(()=>{if(!G)return;const O=Ln(f,G,Ee),Y=CE(f,G,Ee);if(bt(Y),O!=null&&O.parentId){const Q=Ln(Y,O.parentId,Ee),{dispatch:ue}=q();ue({type:"setUi",ui:{itemSelector:Q?{index:Q.index,zone:Q.zone}:null}})}else _t(null)},[G,f,Ee,bt,q,_t]),yr=v.useCallback(O=>{var me,pt;const Y=VE(O,i.meta);let Q=null,ue="items";if(G){const Me=sa(f,G,Ee);if(Me&&((me=i.meta[Me.type])!=null&&me.isContainer))Q=Me.props.id,ue=i.meta[Me.type].slotKeys[0]??"items";else{const ke=Ln(f,G,Ee);ke!=null&&ke.parentId&&ke.slotKey&&(Q=ke.parentId,ue=ke.slotKey)}}if(!Q&&!i.layoutTypes.has(O)){const Me=(f.content??[]).find(ke=>{var Qe;return(Qe=i.meta[ke.type])==null?void 0:Qe.isContainer});Me&&(Q=Me.props.id,ue=((pt=i.meta[Me.type])==null?void 0:pt.slotKeys[0])??"items")}let ye=jE(f,Q,ue,Y,void 0,Ee);ye=Fl(ye,i.layoutTypes).data,bt(ye),setTimeout(()=>{const Me=Ln(ye,Y.props.id,Ee);Me&&q().dispatch({type:"setUi",ui:{itemSelector:{index:Me.index,zone:Me.zone}}})},0)},[i.meta,i.layoutTypes,G,f,Ee,bt,q]),ur=v.useMemo(()=>_?Ui(f,_.id,_.patch,Ee):null,[f,_,Ee]),Qt=v.useCallback((O,Y)=>{w(null),C(null);const Q=Ui(f,O,Y.patch,Ee);bt(Q),L(Y.key),window.setTimeout(()=>L(null),1400)},[f,Ee,bt,w]),dt=G?sa(f,G,Ee):null,xe=dt?i.meta[dt.type]??null:null,Pe=v.useMemo(()=>G?y.filter(O=>O.id===G):[],[y,G]),he=Pe[0]??y[0]??null,$e=he?sa(f,he.id,Ee):null,$t=v.useMemo(()=>he&&$e?RE(he,$e):[],[he,$e]),xr=v.useCallback(async()=>{if(!he||!$e||$t.length===0)return;de(!0),C(null);const O=y.filter(ye=>ye.id!==he.id).length;let Y=null,Q=1/0,ue=null;try{for(const ye of $t){const Ue=Ui(f,he.id,ye.patch,Ee);w({id:he.id,patch:ye.patch}),await Fp(),await Fp();const me=[];for(const ke of a){const Qe=ke.width===g?m.current.get(ke.width)??I.current.get(ke.width):I.current.get(ke.width);Qe&&me.push(...Lm(Qe,ke,Ue,i.meta))}const pt=me.some(ke=>ke.id===he.id),Me=me.filter(ke=>ke.id!==he.id).length;if(!pt&&Me<=O){ue=ye;break}me.length<Q&&(Q=me.length,Y=ye)}w(null),ue?Qt(he.id,ue):Y?(Qt(he.id,Y),C("已应用问题最少的方案，建议检查其余尺寸微调")):C("暂无可直接消除该问题的属性修法")}finally{de(!1)}},[he,$e,$t,y,f,Ee,w,a,g,m,I,i.meta,Qt]),kr=v.useCallback(async()=>{if(V&&ce){U(!1);return}U(!0),le(!0);try{const O=await rr.designCodegen(e,{id:l,data:f,name:c},t);be(O)}catch(O){be({code:`// 生成失败：${O instanceof Error?O.message:String(O)}`,components:[],errors:[],lint:{total:0,issues:[]}})}finally{le(!1)}},[V,ce,e,l,f,c,t]),vn=v.useCallback(()=>{var O;ce!=null&&ce.code&&((O=navigator.clipboard)==null||O.writeText(ce.code).catch(()=>{}),Te(!0),window.setTimeout(()=>Te(!1),1200))},[ce]),po=v.useMemo(()=>AE(f,Ee,br),[f,Ee,br]),er=v.useMemo(()=>new Set(y.map(O=>O.id)).size,[y]);return u.jsxs("div",{className:"cz-board",onClick:()=>_t(null),children:[u.jsxs("div",{className:"cz-board-bar",onClick:O=>O.stopPropagation(),children:[u.jsxs(r_,{children:[u.jsx(n_,{asChild:!0,children:u.jsxs(tr,{size:"sm",variant:"ghost",children:[u.jsx(Ge,{name:"file",size:13}),u.jsx("span",{children:c||"未命名画板"}),u.jsx(Ge,{name:"chevron-down",size:12})]})}),u.jsxs(o_,{align:"start",children:[s.map(O=>u.jsx(i_,{checked:O.id===l,onSelect:()=>k(O.id),children:O.name||O.id},O.id)),s.length>0&&u.jsx(Pu,{}),u.jsxs(Qa,{onSelect:()=>oe(!0),children:[u.jsx(Ge,{name:"plus",size:13}),"新建空白画板"]}),u.jsxs(Qa,{onSelect:()=>jt(!0),children:[u.jsx(Ge,{name:"wand",size:13}),"按描述生成画板…"]}),s.length>1&&u.jsxs(u.Fragment,{children:[u.jsx(Pu,{}),u.jsxs(Qa,{onSelect:()=>void M(),children:[u.jsx(Ge,{name:"trash",size:13}),"删除当前画板"]})]})]})]}),u.jsxs(Mu,{open:te,onOpenChange:oe,children:[u.jsx(Du,{asChild:!0,children:u.jsx(Xr,{size:"sm","aria-label":"新建空白画板",children:u.jsx(Ge,{name:"plus",size:13})})}),u.jsxs(Tu,{align:"start",children:[u.jsx("div",{className:"ui-popover__title",children:"新建空白画板"}),u.jsxs("div",{className:"cz-board-popform",children:[u.jsx(zn,{size:"sm",placeholder:"画板名称（如：设置页）",value:ee,onChange:O=>ze(O.target.value),onKeyDown:O=>{O.key==="Enter"&&ee.trim()&&P(ee.trim()).then(()=>{ze(""),oe(!1)})},autoFocus:!0}),u.jsxs("div",{className:"cz-board-popform__ft",children:[u.jsx(tr,{size:"sm",variant:"ghost",onClick:()=>oe(!1),children:"取消"}),u.jsx(tr,{size:"sm",variant:"primary",disabled:!ee.trim(),onClick:()=>{P(ee.trim()).then(()=>{ze(""),oe(!1)})},children:"创建"})]})]})]})]}),u.jsxs(Mu,{open:it,onOpenChange:jt,children:[u.jsx(Du,{asChild:!0,children:u.jsxs(tr,{size:"sm",variant:"ghost",children:[u.jsx(Ge,{name:"wand",size:13}),"按描述生成"]})}),u.jsxs(Tu,{align:"start",children:[u.jsx("div",{className:"ui-popover__title",children:"按描述生成画板"}),u.jsxs("div",{className:"cz-board-popform",children:[u.jsx(zn,{size:"sm",placeholder:"画板名称（如：模型配置页）",value:_r,onChange:O=>At(O.target.value),autoFocus:!0}),u.jsx(zn,{size:"sm",placeholder:"页面内容描述",value:cr,onChange:O=>Pt(O.target.value)}),u.jsxs("div",{className:"cz-board-popform__ft",children:[u.jsx(tr,{size:"sm",variant:"ghost",onClick:()=>jt(!1),children:"取消"}),u.jsx(tr,{size:"sm",variant:"primary",disabled:!_r.trim()||!cr.trim(),onClick:()=>{R(_r.trim(),cr.trim()),At(""),Pt(""),jt(!1)},children:"交给模型生成"})]})]})]})]}),u.jsx("span",{className:"cz-board-bar__state",children:d==="saving"?"· 保存中…":d==="saved"?"· 已保存":""}),d==="error"&&p&&u.jsxs("span",{className:"cz-board-bar__err",children:["保存失败：",p]}),u.jsx("span",{className:"cz-board-grow"}),u.jsx(Xr,{size:"sm","aria-label":"撤销",disabled:!H,onClick:()=>q().history.back(),children:u.jsx(Ge,{name:"undo",size:14})}),u.jsx(Gi,{size:"sm",value:fe,onChange:pe,items:[{value:"fit",label:"适配"},{value:"100",label:"100%"}]}),u.jsxs(tr,{size:"sm",variant:"neutral",loading:X,onClick:()=>void kr(),children:[u.jsx(Ge,{name:"terminal",size:13}),"生成代码"]})]}),u.jsxs("div",{className:"cz-board-body",children:[u.jsxs("aside",{className:"cz-board-left",onClick:O=>O.stopPropagation(),children:[i.paletteGroups.map(O=>u.jsxs("section",{className:"cz-board-sec",children:[u.jsx("div",{className:"cz-board-sec__h",children:O.group}),u.jsx("div",{className:"cz-board-pal",children:u.jsx(li,{children:O.items.map(Y=>u.jsx(li.Item,{name:Y.type,children:()=>u.jsxs("div",{className:"cz-board-pal__it",onDoubleClick:()=>yr(Y.type),title:"拖进编辑尺寸，或双击插入到选中的容器",children:[u.jsx(Ge,{name:Y.icon,size:14}),u.jsx("span",{children:Y.label})]})},Y.type))})})]},O.group)),u.jsxs("section",{className:"cz-board-sec cz-board-sec--grow",children:[u.jsx("div",{className:"cz-board-sec__h",children:"大纲"}),po.map(O=>{var ue;const Y=y.some(ye=>ye.id===O.id),Q=((ue=i.meta[O.type])==null?void 0:ue.label)??O.type;return u.jsxs("button",{type:"button",className:`cz-board-ol${G===O.id?" is-on":""}${h===O.id?" is-hov":""}`,style:{"--cz-depth":O.depth},onClick:()=>{_t(O.id),ae(Y?"fix":"props")},onMouseEnter:()=>A(O.id),onMouseLeave:()=>A(null),children:[u.jsx("span",{className:`cz-board-ol__k${O.isContainer?" is-box":""}`}),u.jsx("span",{className:"cz-board-ol__n",children:Q}),u.jsx("span",{className:"cz-board-ol__v",children:O.summary}),Y&&u.jsx(gn,{tone:"danger"})]},O.id)})]})]}),u.jsx("main",{className:"cz-board-stage",ref:Xt,children:u.jsx("div",{className:"cz-board-frames",children:a.map(O=>{const Y=y.filter(me=>me.vp===O.width),Q=new Set(Y.map(me=>me.id)),ue=O.width===g,ye=b[O.width]??320,Ue={"--cz-fw-w":`${Math.round(O.width*_e)}px`,"--cz-fw-h":`${Math.round(ye*_e)}px`,"--cz-vp-w":`${O.width}px`,"--cz-vp-h":`${ye}px`,"--cz-scale":String(_e)};return u.jsxs("div",{className:`cz-board-fw${Y.length?" has-bad":""}${ue?" is-editing":""}${ur?" is-preview":""}`,style:Ue,onClick:me=>me.stopPropagation(),children:[u.jsxs("div",{className:"cz-board-fw__lbl",children:[u.jsxs("button",{type:"button",className:"cz-board-fw__pill",onClick:()=>x(O.width),title:"点击切换为当前可编辑尺寸",children:[u.jsx("span",{className:"cz-board-fw__w",children:O.width}),u.jsx("span",{className:"cz-board-fw__name",children:O.name}),u.jsx("span",{className:"cz-board-fw__tier",children:O.tierLabel}),ue&&u.jsx("span",{className:"cz-board-fw__edit",children:"· 编辑"})]}),Y.length>0?u.jsxs("button",{type:"button",className:"cz-board-fw__bad",onClick:()=>{_t(Y[0].id),ae("fix")},title:Y[0].msg,children:[u.jsx(gn,{tone:"danger"}),Y.length]}):u.jsx("span",{className:`cz-board-fw__ok${S?" is-checking":""}`,children:u.jsx(gn,{tone:S?"muted":"ok"})})]}),u.jsx("div",{className:"cz-board-fw__clip",children:u.jsx("div",{className:`cz-board-frame${ue?" cz-board-frame--puck":""}`,children:ue?u.jsxs(u.Fragment,{children:[u.jsx(hn.Preview,{}),ur&&u.jsx("div",{className:"cz-board-preview-overlay",children:u.jsx(Op,{width:O.width,config:i.config,data:ur,spec:r,design:n,mode:o,selectedId:G,hoveredId:h,badIds:Q,interactive:!1,onDocReady:me=>{me?m.current.set(O.width,me):m.current.delete(O.width)}})})]}):u.jsx(Op,{width:O.width,config:i.config,data:ur??f,spec:r,design:n,mode:o,selectedId:G,hoveredId:h,badIds:Q,onDocReady:me=>{me?I.current.set(O.width,me):I.current.delete(O.width)},onHeightChange:me=>E(O.width,me),onSelect:me=>{_t(me),me&&ae(y.some(pt=>pt.id===me)?"fix":"props")},onHover:A})})})]},O.width)})})}),u.jsxs("aside",{className:"cz-board-right",onClick:O=>O.stopPropagation(),children:[u.jsx("div",{className:"cz-board-right__tabs",children:u.jsx(Gi,{size:"sm",value:Z,onChange:ae,items:[{value:"props",label:"属性"},{value:"fix",label:u.jsxs("span",{className:"cz-board-tablbl",children:["修复",er>0&&u.jsx("span",{className:"cz-board-tabcount",children:er})]})}]})}),Z==="props"&&(dt&&xe?u.jsxs("div",{className:"cz-board-props",children:[u.jsxs("div",{className:"cz-board-props__hd",children:[u.jsx("span",{className:"cz-board-props__kind",children:xe.label}),u.jsx("code",{className:"cz-board-muted cz-board-props__id",title:dt.props.id,children:dt.props.id}),u.jsx("span",{className:"cz-board-grow"}),u.jsx(Xr,{size:"sm","aria-label":"删除节点",onClick:wi,children:u.jsx(Ge,{name:"trash",size:13})})]}),xe.fields.map(O=>{var Q;const Y=dt.props[O.key];return u.jsxs("div",{className:"cz-board-field",children:[u.jsxs("div",{className:"cz-board-field__l",children:[O.label,O.scope==="compact"&&u.jsx(In,{variant:"accent",children:"分档"})]}),O.kind==="enum"&&O.options&&u.jsx(Gi,{size:"sm",value:String(Y??((Q=O.options[0])==null?void 0:Q.value)??""),onChange:ue=>Jt(dt.props.id,O.key,ue),items:O.options}),O.kind==="bool"&&u.jsx(Bp,{size:"sm",checked:!!Y,onCheckedChange:ue=>Jt(dt.props.id,O.key,ue)}),O.kind==="number"&&u.jsx(zn,{size:"sm",type:"number",value:Y==null?"":String(Y),onChange:ue=>{const ye=Number(ue.target.value);Jt(dt.props.id,O.key,Number.isFinite(ye)?ye:0)}}),O.kind==="text"&&u.jsx(zn,{size:"sm",value:Y==null?"":String(Y),onChange:ue=>Jt(dt.props.id,O.key,ue.target.value)})]},O.key)}),Pe.length>0&&u.jsxs("button",{type:"button",className:"cz-board-props__warn",onClick:()=>ae("fix"),children:[u.jsx(gn,{tone:"danger"}),u.jsxs("span",{children:[Pe.map(O=>O.vp).join("、")," 下有问题"]}),u.jsx("span",{className:"cz-board-grow"}),"去修复",u.jsx(Ge,{name:"chevron-right",size:12})]})]}):u.jsxs("div",{className:"cz-board-blank",children:[u.jsx(Ge,{name:"wand",size:18}),u.jsx("div",{children:"在任一尺寸里点选节点"}),u.jsx("div",{className:"cz-board-muted",children:"选中会在所有尺寸同步高亮"})]})),Z==="fix"&&(he&&$e?u.jsxs("div",{className:"cz-board-fix",children:[u.jsxs("div",{className:"cz-board-fix__cause",children:[u.jsxs("div",{className:"cz-board-fix__where",children:[u.jsx(In,{variant:"danger",children:he.badge}),u.jsx("span",{children:(($r=i.meta[$e.type])==null?void 0:$r.label)??$e.type}),u.jsx("code",{className:"cz-board-muted cz-board-props__id",children:$e.props.id})]}),u.jsx("div",{className:"cz-board-fix__msg",children:he.msg}),u.jsx("div",{className:"cz-board-fix__vps",children:a.map(O=>{const Y=y.find(Q=>Q.id===he.id&&Q.vp===O.width);return u.jsxs("span",{className:`cz-board-fix__vp${Y?" is-bad":""}`,children:[O.width,Y&&Y.need>Y.have&&u.jsxs("span",{className:"cz-board-muted",children:[" +",Y.need-Y.have]})]},O.width)})}),u.jsx("div",{className:"cz-board-meter",children:u.jsx("i",{style:{"--cz-meter-pct":`${Math.min(100,Math.max(8,Math.round(he.have/Math.max(1,he.need)*100)))}%`}})})]}),u.jsx("div",{className:"cz-board-sec__h",children:"候选修法 · 悬停预览所有尺寸"}),u.jsx("div",{className:"cz-board-fix__list",onMouseLeave:()=>w(null),children:$t.map(O=>u.jsxs("button",{type:"button",className:`cz-board-fixit${T===O.key?" is-done":""}`,onMouseEnter:()=>w({id:he.id,patch:O.patch}),onFocus:()=>w({id:he.id,patch:O.patch}),onClick:()=>Qt(he.id,O),children:[u.jsxs("span",{className:"cz-board-fixit__t",children:[O.title,O.scope==="all"?u.jsx(In,{variant:"ok",children:"所有尺寸"}):u.jsx(In,{children:"仅紧凑档"})]}),u.jsx("span",{className:"cz-board-fixit__d",children:O.desc})]},O.key))}),u.jsxs(tr,{variant:"primary",loading:se,disabled:$t.length===0,onClick:()=>void xr(),children:[u.jsx(Ge,{name:"wand",size:13}),"帮我修"]}),K&&u.jsx("div",{className:"cz-board-fix__note",children:K}),u.jsx("div",{className:"cz-board-muted cz-board-fix__foot",children:"修法只用规范里已有的属性，不写死宽度；应用后自动复查所有尺寸。"})]}):u.jsxs("div",{className:"cz-board-blank",children:[u.jsx(gn,{tone:"ok"}),u.jsx("div",{children:"所有尺寸都没有问题"}),u.jsx("div",{className:"cz-board-muted",children:"停止编辑后自动检查截断、溢出与触控尺寸"})]}))]})]}),u.jsxs("footer",{className:"cz-board-status",onClick:O=>O.stopPropagation(),children:[a.map(O=>{const Y=y.filter(Q=>Q.vp===O.width).length;return u.jsxs("span",{className:"cz-board-status__vp",children:[u.jsx(gn,{tone:S?"muted":Y?"danger":"ok"}),O.width]},O.width)}),u.jsx("span",{className:"cz-board-status__sep"}),u.jsx("span",{className:"cz-board-muted",children:S?"检查中…":er>0?`${er} 处问题`:"全部通过"}),u.jsx("span",{className:"cz-board-grow"}),u.jsxs(tr,{size:"sm",variant:"ghost",onClick:()=>N(),children:[u.jsx(Ge,{name:"refresh",size:12}),"重新测量"]}),u.jsx("span",{className:"cz-board-status__sep"}),u.jsx("span",{className:"cz-board-muted",children:ce?`lint 违规 ${ce.lint.total}`:"lint 新增违规 0"})]}),V&&u.jsxs("div",{className:"cz-board-code",onClick:O=>O.stopPropagation(),children:[u.jsxs("div",{className:"cz-board-code__hd",children:[u.jsx("span",{children:"生成的 JSX"}),ce&&u.jsx(In,{variant:ce.lint.total===0?"ok":"danger",children:ce.lint.total===0?"lint 通过":`lint ${ce.lint.total} 处问题`}),u.jsx("span",{className:"cz-board-grow"}),u.jsx(Xr,{size:"sm","aria-label":"复制代码",onClick:vn,children:u.jsx(Ge,{name:Fe?"check":"copy",size:13})}),u.jsx(Xr,{size:"sm","aria-label":"关闭代码面板",onClick:()=>U(!1),children:u.jsx(Ge,{name:"close",size:13})})]}),ce&&ce.errors.length>0&&u.jsx("div",{className:"cz-board-code__errs",children:ce.errors.map((O,Y)=>u.jsxs("div",{children:[u.jsx("code",{children:O.path}),"：",O.message]},`${O.path}-${Y}`))}),u.jsx("pre",{children:X?"生成中…":(ce==null?void 0:ce.code)??""})]})]})}function KE({root:e,sessionId:t,cwd:r,spec:n,design:o,mode:i,onGenerate:a}){const s=v.useMemo(()=>WE(n),[n]),l=v.useMemo(()=>ME(n),[n]),c=v.useMemo(()=>{var te;return l.reduce((oe,ee)=>ee.width>oe?ee.width:oe,((te=l[0])==null?void 0:te.width)??1280)},[l]),[d,p]=v.useState([]),[f,g]=v.useState("default"),[h,_]=v.useState("新建画板"),[y,S]=v.useState(()=>Rp()),[I,m]=v.useState(0),[b,E]=v.useState(!1),[x,A]=v.useState(c),[w,j]=v.useState(null),[k,P]=v.useState(null),[M,R]=v.useState(null),[$,N]=v.useState([]),[F,H]=v.useState(!1),[q,G]=v.useState("idle"),[Z,ae]=v.useState(null),[fe,pe]=v.useState({}),_e=v.useRef(new Map),ne=v.useRef(new Map),se=v.useRef(null),de=v.useRef(null),K=v.useRef(y);K.current=y,v.useEffect(()=>{let te=!0;return(async()=>{try{const oe=await rr.designBoards(t,r);if(!te)return;if(p(oe.boards),oe.boards.length>0){const ee=oe.boards[0],ze=await rr.designBoardGet(t,ee.id,r);if(!te)return;g(ze.id),_(ze.name),S(ze.data),G("saved"),m(it=>it+1)}}catch{}finally{te&&E(!0)}})(),()=>{te=!1}},[t,r]),v.useEffect(()=>()=>{se.current!==null&&window.clearTimeout(se.current),de.current!==null&&window.clearTimeout(de.current)},[]);const C=v.useCallback((te,oe,ee)=>{se.current!==null&&window.clearTimeout(se.current),G("saving"),ae(null),se.current=window.setTimeout(async()=>{se.current=null;try{await rr.designBoardPut(t,te,{name:oe,data:ee},r),G("saved");const ze=await rr.designBoards(t,r);p(ze.boards)}catch(ze){G("error"),ae(ze instanceof Error?ze.message:"保存失败")}},800)},[t,r]),T=v.useCallback(()=>{const te=[];for(const oe of l){const ee=_e.current.get(oe.width);ee&&te.push(...Lm(ee,oe,K.current,s.meta))}return N(te),H(!1),te},[l,s.meta]);v.useEffect(()=>{if(!(!b||M))return H(!0),de.current!==null&&window.clearTimeout(de.current),de.current=window.setTimeout(()=>{de.current=null,T()},400),()=>{de.current!==null&&window.clearTimeout(de.current)}},[y,b,M,x,o,i,T]);const L=v.useCallback(te=>{const ee=Fl(te,s.layoutTypes).data;S(ee),C(f,h,ee)},[s.layoutTypes,f,h,C]),V=v.useCallback(te=>{const ee=Fl(te,s.layoutTypes);S(ee.data),ee.changed&&m(ze=>ze+1),C(f,h,ee.data)},[s.layoutTypes,f,h,C]),U=v.useCallback(async te=>{if(te!==f)try{const oe=await rr.designBoardGet(t,te,r);g(oe.id),_(oe.name),S(oe.data),G("saved"),R(null),m(ee=>ee+1)}catch(oe){G("error"),ae(oe instanceof Error?oe.message:"加载画板失败")}},[f,t,r]),X=v.useCallback(async te=>{const oe=Ou(te,d.map(it=>it.id)),ee=Rp();g(oe),_(te),S(ee),R(null),m(it=>it+1),await rr.designBoardPut(t,oe,{name:te,data:ee},r),G("saved");const ze=await rr.designBoards(t,r);p(ze.boards)},[d,t,r]),le=v.useCallback(async()=>{if(d.length<=1)return;await rr.designBoardDelete(t,f,r);const te=await rr.designBoards(t,r);p(te.boards),te.boards[0]&&await U(te.boards[0].id)},[d.length,t,f,r,U]),ce=v.useCallback((te,oe)=>{const ee=Ou(te,d.map(jt=>jt.id)),ze=`${e.replace(/[\\/]+$/,"")}/design/boards/${ee}.json`,it=[`请按设计系统画板格式，在 ${ze} 生成一个页面布局 JSON：`,`- id：${ee}`,`- 名称（name）：${te}`,`- 页面描述：${oe}`,`- 格式为 { "id": "${ee}", "name": "${te}", "data": { "root": { "props": {} }, "content": [...] } }，根层 content 只放 layout 容器（Surface/Stack/Row/Grid/Split）。`,"- 组件名使用 design/ui-spec.json 组件 key 的大驼峰，每个节点带唯一 props.id，容器子项放在 props.items（Split 侧栏放 props.aside）。",`- 写完后运行 \`node server/src/uiDesign/assets/scripts/ui.mjs spec codegen ${ze} --check\` 确认契约与 lint 全部通过。`].join(`
`);a==null||a(it,e)},[d,e,a]),be=v.useCallback((te,oe)=>{pe(ee=>ee[te]===oe?ee:{...ee,[te]:oe})},[]),Fe=v.useMemo(()=>new Set($.filter(te=>te.vp===x).map(te=>te.id)),[$,x]),Te=v.useMemo(()=>({iframe:({children:te,document:oe})=>u.jsx(GE,{doc:oe,spec:n,design:o,mode:i,selectedId:w,hoveredId:k,badIds:Fe,onDocReady:ee=>{ee?_e.current.set(x,ee):_e.current.delete(x)},onHeightChange:ee=>be(x,ee),onHover:P,children:te})}),[n,o,i,w,k,Fe,x,be]);return u.jsx(hn,{config:s.config,data:y,onChange:V,iframe:{enabled:!0},overrides:Te,children:u.jsx(YE,{root:e,sessionId:t,cwd:r,spec:n,design:o,mode:i,built:s,viewports:l,boards:d,boardId:f,boardName:h,saveState:q,saveError:Z,data:y,editVp:x,hoveredId:k,previewPatch:M,issues:$,checking:F,vpDocsRef:_e,previewDocsRef:ne,heights:fe,onHeightChange:be,onEditVpChange:A,onHoverChange:P,onPreviewPatchChange:R,onCommitData:L,onSwitchBoard:te=>void U(te),onCreateBlank:X,onDeleteCurrent:le,onGenerateBoard:ce,onSyncSelectedId:j,onRunMeasure:T})},I)}const pC=Object.freeze(Object.defineProperty({__proto__:null,DesignBoard:KE},Symbol.toStringTag,{value:"Module"}));export{Ul as A,pC as D,Cf as E,Tb as H,zx as L,Kl as S,B as _,W as a,D as b,Ef as c,Ve as d,tx as e,nx as f,ix as g,Ma as h,z as i,re as j,uC as o,Hp as s,Ae as u};
