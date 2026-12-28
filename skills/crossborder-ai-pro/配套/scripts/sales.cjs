// 与选品观察台共用原生数据和度量逻辑，默认“本次运行 · 全部日期”。
'use strict';
const path=require('node:path');
const dir=path.resolve(__dirname,'../../AI项目/选品程序');
const {loadShops,readJson}=require(path.join(dir,'collector/store.js'));
const {groupsForTargets}=require(path.join(dir,'collector/targets.js'));
const {prepareMetricStore,sixHourSales,readTime,hasExact}=require(path.join(dir,'sales-metrics.js'));
const [mode,count,search,period='run',sort='latest',clock='now']=process.argv.slice(2);
const t=readJson('targets.json',{}),live=readJson('live.json',{}), mon=readJson('monitor.json',{});
const groups=new Map();
for (const row of [...loadShops(),...groupsForTargets(t.targets||[])]) {
 if(row?.shop?.id && Array.isArray(row.samples))groups.set(String(row.shop.id),row);
}
const confirmed=new Map((t.confirmations||[]).map(r=>[r.groupId+':'+r.productId,r]));
const excluded=new Set(t.autoConfirmationPolicy?.excluded||[]);
const q=(search||'').trim().toLowerCase();
const views=[...groups].map(([id,g])=>[id,prepareMetricStore(g,live[id])]);
const now=Date.now(),at=clock==='sample'?Math.max(0,...views.map(([,v])=>v.latestAt)):now;
const filter=period==='run'&&!mon.sessionId?'all':period;
const rows=[];
const desc=(a,b)=>a===b?0:a==null?1:b==null?-1:b-a;
function change(s,id){
 const prev=s?.priorReadings.get(id);
 const a=s?.rows.get(id),b=prev?.rows.get(id);
 if(!hasExact(a)||!hasExact(b)||readTime(s,id)<=readTime(prev,id))return null;
 return {value:a.soldExact-b.soldExact,from:new Date(readTime(prev,id)).toISOString(),to:new Date(readTime(s,id)).toISOString()};
}
for(const [groupId,view] of views) {
 const seen=new Set(),group=view.data;
 for(const sample of [...view.samples].reverse()){
   if(filter==='run'?sample.sessionId!==mon.sessionId:filter!=='all'&&sample.day!==filter)continue;
   for(const [id,reading] of sample.readings){
     if(seen.has(id))continue;seen.add(id);
     const item=reading.rows.get(id), key=groupId+':'+id;
     const latest=sample.skipped.has(id)&&!sample.errors.has(id)?sample.readings.get(id):sample;
     const delta=change(latest,id);
     const metric=sixHourSales(view,id,at);
     const confirmation=confirmed.get(key);
     const target=group.shop.type==='products'?(t.targets||[]).find(x=>x.type==='product'&&String(x.id)===id):null;
     const owner=group.shop.type==='products'?(item.storeName||target?.storeName||groups.get(String(item.storeId||target?.storeId))?.shop.name||''):group.shop.name;
     rows.push({groupId,productId:id,shop:owner||group.shop.name,product:item.en||item.name||item.title||'',
       url:item.url||target?.url||null,confirmed:!!confirmation,confirmedAt:confirmation?.confirmedAt||null,
       source:confirmation?.source||null,excluded:excluded.has(key),
       sold:hasExact(item)?item.soldExact:null,
       measuredAt:new Date(readTime(reading,id)).toISOString(),latestChange:delta?.value??null,priorAt:delta?.from??null,
       sixHourSales:metric?.diff??null,from:metric?new Date(metric.start).toISOString():null,to:metric?new Date(metric.end).toISOString():null,
       match:!q||[owner,group.shop.name,item.name,item.en,item.title,id].some(v=>String(v??'').toLowerCase().includes(q))});
   }
 }
}
const list=rows.filter(x=>(mode!=='confirmed'||x.confirmed)&&x.match);
list.sort((a,b)=>(sort==='six'?desc(a.sixHourSales,b.sixHourSales)||desc(a.latestChange,b.latestChange):desc(a.latestChange,b.latestChange)||desc(a.sixHourSales,b.sixHourSales))||Date.parse(b.measuredAt)-Date.parse(a.measuredAt));
const result={period:filter,sort,readAt:new Date(now).toISOString(),windowAt:at?new Date(at).toISOString():null,windowMode:clock,lastRoundAt:mon.lastRoundAt||null,round:mon.round||null,paused:mon.paused,shops:groups.size-Number(groups.has('products')),
total:rows.length,confirmed:rows.filter(row=>row.confirmed).length,matched:list.length,rows:list.slice(0,Number(count)||20).map(({match,...row})=>row)};
process.stdout.write(JSON.stringify(result,null,2)+'\n');
