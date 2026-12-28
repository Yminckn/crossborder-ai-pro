// Native account survey, offline planning, per-video submission and original-ID reconciliation.
import {readFile, realpath, stat} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import path from 'node:path';
import {marketCode,verifyZone,zones} from './regions.mjs';
import {openApi,verifyAccountProduct,survey} from './live-check.mjs';
import {selectAvailableRoute,readRouting,assertRoutedDraft} from './routing.mjs';
import {prepareLivePublication,submitLivePublication,reconcilePublication} from './publisher-adapter.mjs';

const workbenchRoot=fileURLToPath(new URL('../ai视频分工助手/',import.meta.url));
const opt={workbenchRoot};
const handle=s=>String(s||'').replace(/^@/,'').trim().toLowerCase();
const check=(v,x)=>{if(!v)throw Error(x);};
const hash=o=>createHash('sha256').update(JSON.stringify(o)).digest('hex');
const gate=new Set(['business','shop']);
const idRE=/^[a-zA-Z0-9_-]{1,96}$/;
const isId=v=>typeof v==='string'&&idRE.test(v);
const validName=v=>typeof v==='string'&&/^@?[a-zA-Z0-9._]{1,64}$/.test(v);
const eq=(a,b)=>a.id===b.id&&a.creatorId===b.creatorId&&handle(a.username)===handle(b.username)&&a.country===b.country;
const names=(cfg,k)=>cfg?.['各站发布账号']?.[k]||[];
const permits=(cfg,a)=>Array.isArray(names(cfg,a.country.toLowerCase()))&&names(cfg,a.country.toLowerCase()).some(n=>handle(n)===handle(a.username));
const localTime=(n,tz)=>new Intl.DateTimeFormat('sv-SE',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(n);
const inRange=(v,a,b)=>Number.isInteger(v)&&v>=a&&v<=b;
const cfgFile=fileURLToPath(new URL('../本机设置.json',import.meta.url));
async function config(){return JSON.parse((await readFile(cfgFile,'utf8')).replace(/^\uFEFF/,''));}
function account(raw) {
 const c=marketCode(raw.country);
 check(c&&gate.has(raw.channel)&&validName(raw.username)&&isId(raw.id)&&isId(raw.creatorId),'需要完整的授权账号、地区与渠道');
 const caps={official:3,channel:3,white:8,business:3};
 check(Object.hasOwn(caps,raw.kind)&&(raw.kind==='business')===(raw.channel==='business'),'请按店铺或 Business 渠道选择账号类型');
 const daily=raw.dailyLimit??caps[raw.kind];
 check(inRange(daily,1,caps[raw.kind]),'该类型的单日上限为 '+caps[raw.kind]);
 const tz=raw.tz||zones[c]; verifyZone(c,tz);
 return {id:raw.id,creatorId:raw.creatorId,username:raw.username,country:c.toUpperCase(),tz,channel:raw.channel,kind:raw.kind,daily};
}
function profile(a,i,x){
 const hours=i.hours??x.hours??Array.from({length:14},(_,k)=>9+k);
 const latestMinute=x.latestMinute??1320, gap=x.minGapMin??90, global=x.globalDailyCap??0;
 check(Array.isArray(hours)&&hours.length>0&&hours.every(h=>inRange(h,0,23))&&inRange(latestMinute,0,1439)&&inRange(gap,1,720)&&inRange(global,0,500),'排期小时、截止时间或间隔错误');
 let product=null;
 if(a.channel==='shop'){
  const p=i.product;
  check(p&&typeof p.productId==='string'&&/^[1-9]\d{0,31}$/.test(p.productId)&&['SHOP','SHOWCASE'].includes(p.source)&&
   typeof p.title==='string'&&p.title.trim()&&Array.from(p.title.trim()).length<=30,'挂车需要商品编号文本、来源和 1–30 字标题');
  product={productId:p.productId,source:p.source,title:p.title.trim()};
 } else check(!i.product,'Business 不能带购物车');
 return {account:{id:a.id,creatorId:a.creatorId,username:a.username,country:a.country},channel:a.channel,product,market:a.country.toLowerCase(),
  tz:a.tz,hours,latestMinute,minGapMin:gap,jitterMin:0,dailyPerAccount:a.daily,globalDailyCap:global,visibleTraceCode:false};
}
function marketItem(i) {
 const code=marketCode(i.market);
 check(code&&gate.has(i.channel)&&isId(i.videoId)&&isId(i.scriptId)&&typeof i.title==='string'&&i.title.trim()&&Array.from(i.title).length<=2200,'请检查成片编号、脚本编号、标题、渠道与市场');
 if(i.username!=null)check(validName(i.username),'指定账号名错误');
 return code;
}
export function plan(input,history={},now=Date.now()){
 const accounts=input.accounts.map(account), items=input.items;
 check(accounts.length>0&&accounts.length<=100&&items.length>0&&items.length<=200,'每批 1–100 个账号、1–200 条视频');
 for(const key of ['creatorId','username','id'])check(new Set(accounts.map(a=>key==='username'?handle(a.username):a[key])).size===accounts.length,'账号身份重复，请核对授权');
 check(new Set(items.map(i=>i.videoId)).size===items.length,'同一成片不得重复排期');
 const local=history.local??input.history??[],remote=history.remote??[];
 const reservations=[],jobs=[],groups=new Map();
 const plannedByPerson=new Map();
 for(const i of items){
  const market=marketItem(i);
  check(![...local,...remote].some(v=>v.videoId===i.videoId&&!['CANCELLED','FAILED','SUBMIT_FAILED','PRE_CHECK_REJECTED'].includes(String(v.remoteStatus||v.status||'').toUpperCase())),'该成片已有排期或发布记录 '+i.videoId);
  const key=i.pairId!=null?i.pairId:market+'_'+i.channel+'_'+i.scriptId;
  check(isId(key)||i.pairId==null,'配对组编号格式有误');
  if(!groups.has(key))groups.set(key,{market,key,channel:i.channel,items:[]});
  const group=groups.get(key);
  const first=group.items[0];
  if(first)check(group.market===market&&group.channel===i.channel&&first.scriptId===i.scriptId&&
    first.product?.productId===i.product?.productId&&first.product?.source===i.product?.source,'同一配对组须对应同一脚本、市场、渠道和商品');
  group.items.push(i);
 }
 // Reserve the entire pair together. Fixed usernames and dates take priority before flexible groups.
 const priority=g=>g.items.some(i=>i.username)?0:g.items.some(i=>i.rollover===false||i.date)?1:2;
 const queue=[...groups.values()].sort((a,b)=>priority(a)-priority(b)||b.items.length-a.items.length);
 for(const g of queue){
  const {market,key}=g;
  const pool=accounts.filter(a=>a.country===market.toUpperCase()&&a.channel===g.channel&&
     g.items.every(i=>!i.username||handle(a.username)===handle(i.username)));
  check(pool.length,'没有与站点、渠道、配对或账号相符的可用授权 '+key);
  const routes=[];
  for(const a of pool){
   const placed=[],held=[];
   try{
    for(const i of g.items){
     const p=profile(a,i,input);
     const r=selectAvailableRoute({profile:p,accounts:[a],allowlist:[a.username],remote,local,reservations:[...reservations,...held],
        now,date:i.date||input.date,nextAvailable:i.rollover??input.rollover??true});
     const code='OP-'+hash([input.requestId,i.videoId,a.creatorId,i.scriptId,r.scheduledAt]).slice(0,20);
     held.push({draftId:code,creatorId:a.creatorId,username:a.username,scheduledAt:r.scheduledAt,status:'SCHEDULED'});
     const row={market,videoId:i.videoId,scriptId:i.scriptId,pair:key,username:a.username,creatorId:a.creatorId,accountId:a.id,kind:a.kind,
       scheduledAt:r.scheduledAt,local:localTime(r.scheduledAt,a.tz),tz:a.tz,utc:new Date(r.scheduledAt).toISOString(),
       dayCount:r.used+1,limit:a.daily,channel:p.channel,productId:p.product?.productId||'',source:p.product?.source||'',cartTitle:p.product?.title||'',
       title:i.title.trim(),trace:code,sha256:i.sha256||''};
     placed.push({row,profile:{...p,routeDate:r.date,routeAt:r.scheduledAt,occupancy:r.records}});
    }
    const days=placed.map(x=>x.profile.routeDate).sort();
    routes.push({a,held,placed,finish:days.at(-1),days:new Set(days).size,first:placed[0].row});
   }catch(e){if(e.code!=='accounts_full')throw e;}
  }
  check(routes.length,'整组没有可用档期，请核对每日限额、时间与占用记录 '+key);
  routes.sort((u,v)=>u.finish.localeCompare(v.finish)||u.days-v.days||u.first.dayCount-v.first.dayCount||
    u.first.scheduledAt-v.first.scheduledAt||(plannedByPerson.get(u.a.creatorId)||0)-(plannedByPerson.get(v.a.creatorId)||0)||
    u.a.username.localeCompare(v.a.username,'en'));
  const {a,held,placed}=routes[0];
  reservations.push(...held);
  jobs.push(...placed);
  plannedByPerson.set(a.creatorId,(plannedByPerson.get(a.creatorId)||0)+held.length);
 }
 return jobs;
}

async function videoEvidence(videoId,approved){
 check(isId(videoId)&&approved.includes(videoId),'成片不在已审核清单 '+videoId);
 const file=path.join(workbenchRoot,'output',videoId+'.mp4');
 const metaFile=path.join(workbenchRoot,'meta',videoId+'.json');
 for (const f of [file,metaFile]){
  const dir=await realpath(workbenchRoot);
  check(path.relative(dir,await realpath(f))===path.relative(workbenchRoot,f),'成片或元数据必须位于本机工作台');
 }
 const meta=JSON.parse(await readFile(metaFile,'utf8'));
 const market=marketCode(meta.market);
 check(market&&(!meta.id||String(meta.id)===videoId)&&(await stat(file)).size>0,'成片元数据或目标市场错误');
 const h=createHash('sha256');for await (const part of createReadStream(file))h.update(part);
 return {videoId,market,sha256:h.digest('hex')};
}
async function verifyVideo(row,approved){
 const f=await videoEvidence(row.videoId,approved);
 check(f.market===row.market&&f.sha256===row.sha256,'成片国家或内容与核对记录不一致 '+row.videoId);
}
export function verifyDraft(job,draft){
 const {row:r,profile:p}=job;
 check(isId(draft.id)&&draft.videoId===r.videoId&&draft.market===r.market&&draft.channel===p.channel&&draft.isAiGenerated===true&&
 draft.scheduledAt===r.scheduledAt&&draft.scheduledTz===p.tz&&draft.accountId===r.accountId&&draft.creatorId===r.creatorId&&
 handle(draft.username)===handle(r.username)&&draft.title===r.title&&marketCode(draft.accountCountry)===r.market,'原生草稿与已核对成片、账号、时间或标题不符');
 if(p.channel==='shop')check(draft.product?.productId===r.productId&&draft.product?.source===r.source&&draft.product?.title===r.cartTitle,'原生草稿的挂车商品与核对记录不符');
 else check(!draft.product?.productId,'Business 草稿出现意外挂车商品');
}
async function prepare(input){
 const cfg=await config();
 const groups=[...new Set(input.items.map(i=>i.channel))];
 const auth=new Map();
 let history;
 for(const channel of groups){
  check(gate.has(channel),'渠道无效');
  const all=await readRouting({...opt,profile:{channel}});
  auth.set(channel,all.accounts);
  history={remote:all.remote,local:all.local}; // Both native histories are global, channel only scopes survey.
 }
 for(const a of input.accounts.map(account)){
  check(permits(cfg,a),'账号未被列入本站允许范围 '+a.username);
  check((auth.get(a.channel)||[]).filter(x=>eq(a,x)).length===1,'授权账号名、ID、国家与任务单不符或渠道闲置 '+a.username);
 }
 const available=await (await openApi(opt))('/api/pub/approved');
 const planned=plan(input,history);
 const result=[];
 for(const item of planned){
  const {row,profile}=item;
  await verifyVideo(row,available.ids);
  await verifyAccountProduct({...opt,profile});
  const stage=await prepareLivePublication({...opt,profile,videoId:row.videoId,traceCode:row.trace,title:row.title});
  verifyDraft(item,stage.draft);
  const {occupancy,...release}=profile;
  result.push({row,profile:release,draft:stage.draft});
 }
 return result;
}
function minimal(r){
 const keep=['postId','draftId','videoId','creatorId','username','scheduledAt','platformPostId','status','remoteStatus','publishedAt'];
 return Object.fromEntries(keep.filter(k=>r?.[k]!=null).map(k=>[k,r[k]]));
}
export async function execute(msg){
 if(msg.mode==='plan')return {rows:plan(msg.input,{},msg.asOf??Date.now()).map(j=>j.row)};
 check(msg.online===true,'需要联网核对');
 if(msg.mode==='import'){
  const cfg=await config();
  check(msg.confirm===true&&cfg['允许成片入库']===true,'需先开启本机成片入库并核对文件');
  const clip=msg.clip;
  check(isId(clip.scriptId)&&marketCode(clip.market)===clip.market&&clip.product?.trim()&&
    path.isAbsolute(clip.video)&&!/^[/\\]{2}/.test(clip.video)&&path.extname(clip.video).toLowerCase()==='.mp4','成片来源、脚本或市场错误');
  check((await stat(clip.video)).size<=120*1024*1024,'视频超过本地工作台的大小上限');
  await openApi(opt);
  const bytes=await readFile(clip.video);
  check(createHash('sha256').update(bytes).digest('hex')===clip.sha256,'成片发生改变');
  const data=new FormData();
  data.set('file',new Blob([bytes],{type:'video/mp4'}),path.basename(clip.video));
  data.set('market',clip.market);
  data.set('reviewFirst','true');
  data.set('product_context',JSON.stringify({title:clip.product,desc:''}));
  const resp=await fetch('http://127.0.0.1:' + Number(process.env.CB_VIDEO_PORT || 8787) + '/api/pub/videos/import',{method:'POST',body:data,redirect:'error',signal:AbortSignal.timeout(1200000)});
  const body=await resp.json();
  check(resp.ok&&body.ok===true&&/^EXT-[A-F0-9]{12}$/.test(body.id)&&body.market===clip.market,'入库未确认，请在工作台核对原文件和编号');
  const proof=await videoEvidence(body.id,[body.id]);
  const approved=await (await openApi(opt))('/api/pub/approved');
  check(body.duplicate||!approved.ids.includes(body.id),'新片意外进入审核列表，请先人工核实');
  return {...proof,duplicate:!!body.duplicate,normalized:proof.sha256!==clip.sha256,alreadyApproved:approved.ids.includes(body.id)};
 }
 if(msg.mode==='snapshot'){
  const accounts=await survey(opt),get=await openApi(opt);
  const list=await get('/api/pub/approved');
  const videos=[];
  for(const id of list.ids){try{videos.push(await videoEvidence(id,list.ids));}catch{videos.push({videoId:id,issue:'本机文件或市场未核实'});}}
  return {accounts:Object.entries(accounts).flatMap(([channel,x])=>x.accounts.map(a=>({...a,channel}))),videos};
 }
 if(msg.mode==='prepare')return {jobs:await prepare(msg.input)};
 if(msg.mode==='send'){
  const cfg=await config();
  const {row,profile,draft}=msg.job;
  check(msg.confirm===true&&cfg['允许平台发布']===true&&permits(cfg,profile.account),'发布开关或站点名单不符');
  verifyDraft(msg.job,draft);
  await verifyVideo(row,(await (await openApi(opt))('/api/pub/approved')).ids);
  await verifyAccountProduct({...opt,profile});
  const route=await assertRoutedDraft({...opt,profile,draft,allowlist:[row.username]});
  check(eq(route.account,profile.account),'执行前账号授权已改变');
  const sent=await submitLivePublication({...opt,draft,confirm:true});
  check(sent.record&&sent.record.videoId===row.videoId&&sent.record.draftId===draft.id,'未获得同号发布回执，请回查');
  return {record:minimal(sent.record),submitted:sent.submitted,recovered:sent.recovered};
 }
 if(msg.mode==='check'){
  const draft=msg.draft;
  check(isId(draft.id)&&isId(draft.videoId)&&validName(draft.username)&&isId(draft.creatorId),'请导入原始发布草稿');
  const status=await reconcilePublication({...opt,draft});
  return {record:minimal(status.record),state:status.state,reason:status.reason,published:status.published,platformPostId:status.platformPostId};
 }
 if(msg.mode==='stats'||msg.mode==='refresh'){
  const get=await openApi(opt);
  const market=msg.market==='all'?'all':marketCode(msg.market);
  check(market,'统计市场错误');
  if(msg.mode==='refresh'){
   const cfg=await config();
   check(msg.confirm===true&&cfg['允许复盘刷新']===true&&inRange(msg.limit,1,60)&&['play','oldest','recent'].includes(msg.order),'请先核对刷新范围');
   const r=await fetch('http://127.0.0.1:' + Number(process.env.CB_VIDEO_PORT || 8787) + '/api/pub/stats/refresh',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({confirm:true,market,mode:msg.order,limit:msg.limit}),redirect:'error',signal:AbortSignal.timeout(240000)});
   const reply=await r.json();
   check(r.ok&&reply.ok!==false,'刷新未确认，请查看原记录');
   return {requested:msg.limit,updated:reply.updated??null,failed:reply.failed??null};
  }
  const stats=await get('/api/pub/stats',{market});
  check(Array.isArray(stats.rows),'工作台统计返回格式错误');
  return {rows:stats.rows,cacheUpdated:stats.cacheUpdated};
 }
 throw Error('未识别的排期操作');
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
 try { let raw=''; process.stdin.setEncoding('utf8'); for await(const chunk of process.stdin)raw+=chunk;
   process.stdout.write(JSON.stringify(await execute(JSON.parse(raw))));
 }catch(err){console.error(String(err.message).slice(0,420));process.exitCode=1;}
}
