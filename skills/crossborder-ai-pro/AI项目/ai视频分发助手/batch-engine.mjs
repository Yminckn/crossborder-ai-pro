import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {readFile} from 'node:fs/promises';
import {prefFile,root,hash,records,readJson,runsRoot,optionalJson} from './ledger.mjs';
import {listScripts} from './catalog.mjs';
import {marketCode, profileFor} from './regions.mjs';
import {checkSettings} from './prefs.mjs';
import {generateApproved} from './dispatch.mjs';
import {openApi} from './live-check.mjs';
import {validateModel} from './production.mjs';

const workbenchRoot=path.resolve(root,'../ai视频分工助手');
const library=path.resolve(root,'../ai提示词库');
const check=(v,message)=>{if(!v)throw Error(message)};
async function priceModule(){
  if (!globalThis.window)globalThis.window={};
  await import(pathToFileURL(path.join(root,'quote-pricing.js')).href);
  return window.VideoModelPricing;
}

export async function catalogQuote(raw,provider,modelId,items,balance){
  check(raw&&!raw.stale&&Array.isArray(raw.data),'模型目录缺失或为历史缓存，不可下单');
  const models=raw.data.filter(x=>String(x.id??x.model)===modelId);
  check(models.length===1,'模型编号没有唯一匹配');
  const m=models[0];
  check(![false,0,'0','false'].includes(m.available) && ![false,0,'0','false'].includes(m.enabled)
      && ![true,1,'1','true'].includes(m.maintenance) && !/维护|关闭|disabled|offline|maintenance/i.test(m.status||''),'模型不可用');
  const engine=await priceModule();
  const results=items.map(i=>{
    const q=engine.quote(m,i.seconds,i.size,provider);
    check(!String(q.detail).includes('不支持'),'当前模型不支持指定时长或画幅');
    return {id:i.id,price:q.upper==null?null:Math.ceil(q.upper*100-1e-8)/100,detail:q.detail||q.label};
  });
  const b=balance?.data??balance;
  const available=provider==='kanhai'?(b.balance??b.credits??b.available):b.available;
  const normalized=available!=null && String(available).trim()!=='' && Number.isFinite(+available)?Number(available):null;
  return {prices:results,balance:normalized,models:raw.data.length};
}

// Compare wording locally. Use actual shot timestamps when present and never infer visual equivalence.
function shotText(script){
  const raw=script.prompt.normalize('NFKC').toLowerCase().replace(/@image\d+/gi,' ');
  const compact=v=>v.replace(/[^\p{L}\p{N}]/gu,'');
  const full=compact(raw);
  const marks=[...raw.matchAll(/(?:^|[\n(【\[])[ \t]*([0-9]{1,3}(?:\.\d+)?)\s*(?:s|秒)?\s*[-~–—至]\s*(\d{1,3}(?:\.\d+)?)\s*(?:s|秒)?\s*[\]】):：]?[ \t]*/gu)];
  const timed=marks.length>=3&&+marks[0][1]===0&&marks.every((m,i)=>+m[1]<+m[2]&&(!i||+m[1]>=+marks[i-1][2]));
  let clips=['','',''];
  if(timed){
    for(let i=0;i<marks.length;i++){
      const m=marks[i], start=+m[1];
      const zone=start<3?0:start<script.durationSeconds*.80?1:2;
      clips[zone]+=compact(raw.slice(m.index+m[0].length,marks[i+1]?.index));
    }
  }else{
    const a=Math.ceil(full.length*.25),b=Math.floor(full.length*.8);
    clips=[full.slice(0,a),full.slice(a,b),full.slice(b)];
  }
  const grams=s=>{
    const set=new Set();
    if(s.length>=20)for(let i=0;i+5<=s.length;i++)set.add(s.slice(i,i+5));
    return set;
  };
  return {id:script.id,market:script.market,timed,sets:[full,...clips].map(grams)};
}
function overlap(a,b){
  if(!a.size||!b.size)return null;
  let common=0;
  if(a.size>b.size)[a,b]=[b,a];
  for(const key of a)if(b.has(key))common++;
  return Math.round(100*common/(a.size+b.size-common));
}
export function wordingWarnings(scripts){
  const normalized=scripts.map(shotText),notes=[];
  for(let i=0;i<normalized.length;i++){
    const first=normalized[i];
    for(const other of normalized.slice(i+1)){
      const [whole,opening,middle,ending]=first.sets.map((s,j)=>overlap(s,other.sets[j]));
      if(whole>=68||opening>=78||middle>=68||ending>=88){
        notes.push({first:first.id,second:other.id,whole,opening,middle,ending,
                    method:first.timed&&other.timed?'按分镜时间':'按文本位置粗估',
                    suggestion:'复核重复段落和画面，模板共用文字可能偏高'});
      }
    }
  }
  return notes;
}

export async function inspect(order,prefs,readOnline=undefined) {
  check(path.resolve(prefs.workbenchRoot)===workbenchRoot && path.resolve(prefs.sourceDir)===library,'请恢复工作区的原始稿件与视频目录');
  const {items,provider,model}=order;
  const scripts=await listScripts(library);
  const originals=await records('live');
  const input=[],selectedScripts=[];
  const unique=new Set();
  for (const row of items) {
    const picked=scripts.filter(s=>s.id===row.id);
    check(picked.length===1,'请在脚本库核实 S 编号 '+row.id);
    const s=picked[0];
    selectedScripts.push(s);
    check(marketCode(s.market)===row.market && s.durationSeconds===row.seconds,'定稿国家或时长不一致 '+row.id);
    check(!unique.has(s.promptSha256),'同批有完全相同的脚本，请检查重复或多语版本');
    unique.add(s.promptSha256);
    check(!originals.some(r=>r.scriptId===s.id),'稿件已有正式任务，使用原请求号或 LT 编号查询 '+s.id);
    const profile={...profileFor(prefs,s),candidates:[{provider,model}]};
    check(profile.postProcessing==='original' && profile.titleMode!=='workflow-model','避免额外文字或后期计费，批量出片请先选原片与固定标题');
    const missing=checkSettings(s,profile);
    check(!missing.length,missing.join(' / '));
    check(profile.size===row.size && s.product && s.aspectRatio?.replace(/\s+/g,'')==='9:16','确认商品、9:16 画幅和目标分辨率 '+s.id);
    input.push({...row,sourceHash:s.sourceSha256,promptHash:s.promptSha256,images:s.referenceSha256,
                product:s.product,title:s.title,settingsHash:hash(JSON.stringify(profile))});
  }
  const plan={request:order.request,candidate:provider+':'+model,items:input,overlap:wordingWarnings(selectedScripts),preferencesHash:hash(await readFile(prefFile))};
  if(!readOnline)return {plan};
  const get=await readOnline({workbenchRoot});
  const raw=await get(provider==='kanhai'?'/api/kanhai/models':'/api/models');
  const balance=await get(provider==='kanhai'?'/api/kanhai/account':'/api/credits');
  const quote=await catalogQuote(raw,provider,model,input,balance);
  const current=raw.data.find(m=>m.id===model);
  check(current,'实际模型 ID 未找到');
  selectedScripts.forEach((s,i)=>validateModel(current,input[i],s));
  return {plan,quote};
}

export async function batchRecords(request,get=null){
  const batch=await optionalJson(path.join(runsRoot,'requests',hash(request)+'.json'));
  if(!batch)return {found:false,entries:[]};
  const results=[];
  for (const x of batch.entries) {
    check(/^LT-[0-9A-F]{16}$/.test(x.traceCode),'LT 任务编号无效');
    const dir=path.join(runsRoot,'live',x.traceCode);
    const record=(await optionalJson(path.join(dir,'record.json')))??x;
    const job=await optionalJson(path.join(dir,'production-state.json'));
    const choice=await optionalJson(path.join(dir,'generation-choice.json'));
    const production=record.production??{};
    const attempt=choice?.attempts?.at(-1);
    const id=production.videoId||job?.videoId||attempt?.videoId||null;
    const provider=production.provider||attempt?.provider||x.candidates?.[0]?.provider;
    const info={id:x.scriptId,traceCode:x.traceCode,market:x.profile.market,provider,model:production.model||attempt?.model||x.candidates?.[0]?.model,
        state:record.state,videoId:id,approved:production.approved===true&&!production.simulated&&!record.publishBlocked,
        videoFile:production.videoPath??null,sha256:production.videoSha256??null,simulated:production.simulated??null,
        billed:null,published:false};
    if (get && id && /^[A-Za-z0-9_-]+$/.test(id)) {
      try{
        const status=await get((provider==='kanhai'?'/api/kanhai/videos/':'/api/videos/')+id);
        const v=status.data??status;
        check(String(v.id??id)===String(id),'回读视频号冲突');
        info.remoteState=v.status??null;
        info.billed=v.charged_credits??v.credits_used??null;
      } catch {info.remoteState='未核实，请查原任务';}
    }
    results.push(info);
  }
  return {found:true,entries:results};
}
export async function marketPrices(provider,seconds,size,get) {
 check(['kanhai','autonimbus'].includes(provider)&&Array.isArray(seconds)&&seconds.every(x=>Number.isInteger(x)&&x>0&&x<=120),'核价输入错误');
 const raw=await get(provider==='kanhai'?'/api/kanhai/models':'/api/models');
 check(raw&&!raw.stale&&Array.isArray(raw.data)&&raw.data.length,'没有新鲜的模型目录，请核对工作台渠道');
 const balance=await get(provider==='kanhai'?'/api/kanhai/account':'/api/credits');
 const b=balance?.data??balance;
 const v=provider==='kanhai'?(b.balance??b.credits??b.available):b.available;
 const models=[];
 const engine=await priceModule();
 for (const m of raw.data){
   const id=String(m.id??m.model??'');
   if(!id)continue;
   const label=String(m.displayName??m.name??m.label??id);
   const flags=['关闭','已关闭','维护','offline','disabled','maintenance'];
   const enabled=![false,0,'0','false'].includes(m.available)&&![false,0,'0','false'].includes(m.enabled)&&
      ![true,1,'1','true'].includes(m.maintenance)&&!flags.some(f=>String(m.status||'').toLowerCase().includes(f));
   for(const t of seconds){
     const q=engine.quote(m,t,size,provider);
     const supported=!String(q.detail).includes('不支持');
     models.push({provider,model:id,label,seconds:t,size,enabled,supported:supported&&q.upper!=null?true:supported?null:false,
       upper:supported&&q.upper!=null?Math.ceil(q.upper*100-1e-8)/100:null,detail:q.detail||q.label});
   }
 }
 return {provider,items:models,count:raw.data.length,available:v!=null&&String(v).trim()!==''&&Number.isFinite(+v)?+v:null,measuredAt:raw.saved_at??null};
}
export async function execute(msg){
  if(msg.mode==='prices'&&msg.online===true)return marketPrices(msg.provider,msg.seconds,msg.size,await openApi({workbenchRoot}));
  const prefs=await readJson(prefFile);
  if(msg.mode==='status')return batchRecords(msg.order.request,msg.online?await openApi({workbenchRoot}):null);
  const preview=await inspect(msg.order,prefs,msg.online?openApi:undefined);
  if(msg.mode!=='submit')return preview;
  check(msg.online&&msg.approved && JSON.stringify(preview.plan)===JSON.stringify(msg.approved.plan)
        && JSON.stringify(preview.quote.prices)===JSON.stringify(msg.approved.prices),'执行前定稿、偏好或报价变化，请重新核价');
  const cfg=await readJson(path.join(root,'..','本机设置.json'));
  const total=Number(msg.approved.total);
  check(Number.isFinite(total)&&total>0&&total<=Number(cfg['单批预算'])&&preview.quote.balance!=null&&total<=preview.quote.balance,'无法验证预算和余额');
  check(hash(await readFile(prefFile))===preview.plan.preferencesHash,'执行前偏好改变');
  const limits=msg.approved.limits;
  check(Array.isArray(limits)&&limits.length===preview.plan.items.length,'逐条核价清单有误');
  const items=preview.plan.items.map((r,i)=>{
    const quote=preview.quote.prices[i],lim=limits[i];
    check(lim.id===r.id&&quote.id===r.id&&Number.isFinite(+lim.upper)&&+lim.upper>0&&
      (quote.price==null?lim.manualAt&&Date.now()-Date.parse(lim.manualAt)>=0&&Date.now()-Date.parse(lim.manualAt)<=1800000:
         +lim.upper===quote.price),'逐条费用、时间或原稿发生变动');
    return {...r,reviewedPrice:{...lim,quote,total,count:limits.length}};
  });
  check(items.reduce((sum,r)=>sum+Math.round(Number(r.reviewedPrice.upper)*100),0)===Math.round(total*100),'单条合计与预算不一致');
  await generateApproved(prefs,{...preview.plan,items});
  return batchRecords(msg.order.request);
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { let raw=''; process.stdin.setEncoding('utf8'); for await(const chunk of process.stdin)raw+=chunk;
    process.stdout.write(JSON.stringify(await execute(JSON.parse(raw))));
  } catch(err){console.error(String(err.message).slice(0,420));process.exitCode=1;}
}
