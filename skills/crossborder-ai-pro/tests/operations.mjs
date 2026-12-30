// No network. Run with Node 24+ in a copy of the package. The native publisher may only plan or dry-run.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile,mkdir,cp,mkdtemp,realpath,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL,fileURLToPath} from 'node:url';
const skill=fileURLToPath(new URL('../配套/',import.meta.url));
const base=await realpath(tmpdir());
const home=await mkdtemp(path.join(base,'cb2-check-'));
const reply=x=>Response.json(x);
const assertTemp=async()=>{assert.equal(path.dirname(await realpath(home)),base);assert.match(path.basename(home),/^cb2-check-[a-z0-9]+$/i)};
const site=['us','de','fr','it','es'];
const zones=['America/Los_Angeles','Europe/Berlin','Europe/Paris','Europe/Rome','Europe/Madrid'];
const date=ms=>new Date(ms).toISOString().slice(0,10);
function account(i,market='us',kind='official'){
 return {id:'acct'+i,creatorId:'cid'+i,username:'fixture_'+i,kind,country:market.toUpperCase(),channel:kind==='business'?'business':'shop'};
}
const product={productId:'1000000000000000001',source:'SHOP',title:'Cushion cover'};
const item=(i,market='us')=>({videoId:'QA_video_'+i,scriptId:'S'+Math.floor(i/2),market,channel:'shop',product,title:'Test title '+i});
const series=(n,mapper)=>Array.from({length:n},(_,i)=>mapper(i));
const iso=x=>new Date(x).getTime();
const realFetch=globalThis.fetch;
globalThis.fetch=async()=>{throw Error('Unexpected network')};
try{
 await assertTemp();
 const runtime=path.join(skill,'../AI项目');
 for(const name of ['ai视频分工助手','ai视频分发助手'])await cp(path.join(runtime,name),path.join(home,name),{recursive:true});
 const pub=path.join(home,'ai视频分工助手');
 const worker=path.join(home,'ai视频分发助手');
 const src=(root,file)=>import(pathToFileURL(path.join(root,file)));
 const dist=await src(worker,'distribution.mjs');
 const pricing=await src(worker,'batch-engine.mjs');
 const {profileFor}=await src(worker,'regions.mjs');
 const {classifyCountry}=await src(worker,'live-check.mjs');
 const model={id:'local-model',billingMode:'per_second',resolution:['720p'],duration_options:[10,15],
            normalPointsPerSecond:2,memberPointsPerSecond:1.5,priceOverrides:{'720p':{'15':32}}};
 const quote=(model,opts={})=>pricing.catalogQuote({data:[model],...opts},'kanhai','local-model',
   [{id:'one',seconds:15,size:'720x1280'}],{data:{balance:42}});
 assert.equal((await quote(model)).prices[0].price,32);
 assert.equal((await quote({...model,priceOverrides:undefined})).prices[0].price,30);
 await assert.rejects(()=>quote(model,{stale:true}),/缓存/);
 await assert.rejects(()=>quote({...model,enabled:false}),/不可用/);
 await assert.rejects(()=>quote({...model,resolution:['1080p']}),/不支持/);
 const get=async p=>p.endsWith('models')?{data:[model]}:{data:{available:'41'}};
 const table=await pricing.marketPrices('kanhai',[10,15],'720x1280',get);
 assert.deepEqual(table.items.map(x=>x.upper),[20,32]);
 assert.equal(table.available,41);
 assert.equal(classifyCountry({country:'美国',registerRegion:'fr'}),'conflict');
 const prefs={defaults:{market:'us',tz:zones[0],account:account(1),product,allowedUsernames:['fixture_1']}};
 for(const [i,m] of site.entries()){
   const profile=profileFor(prefs,{market:m});
   assert.equal(profile.market,m);assert.equal(profile.tz,zones[i]);
   if(i){assert.equal(profile.product,undefined);assert.equal(profile.account,undefined);assert.deepEqual(profile.allowedUsernames,[])}
 }
 assert.throws(()=>profileFor(prefs,{market:'de'},'fr'));
 console.log('PASS pricing, stale/disabled models, market isolation');
 const anchor=iso('2026-03-07T11:00:00Z');
 const fixture={requestId:'offline',accounts:series(12,i=>account(i,'us',i<7?'official':'white')),
      items:series(42,i=>item(i)),date:'2026-03-08',minGapMin:60,hours:series(17,i=>6+i),latestMinute:1370,rollover:true};
 const rows=dist.plan(fixture,{},anchor).map(x=>x.row);
 assert.equal(rows.length,42);
 for(const r of rows){
   assert.ok(r.dayCount<=(r.kind==='white'?8:3));
   assert.equal(rows.filter(x=>x.pair===r.pair&&x.creatorId===r.creatorId).length,2);
   assert.equal(r.local.slice(0,10),'2026-03-08');
   assert.equal(new Date(r.scheduledAt).getUTCHours(),(Number(r.local.slice(11,13))+7)%24);
 }
 const only={...fixture,accounts:[account(0)],items:[item(1)],rollover:false};
 assert.throws(()=>dist.plan({...only,accounts:[{...account(0),dailyLimit:4}]},{},anchor));
 assert.throws(()=>dist.plan({...only,accounts:[account(0,'de')]},{},anchor));
 assert.throws(()=>dist.plan({...only,items:[item(1),item(1)]},{},anchor));
 assert.throws(()=>dist.plan({...only,hours:[2]},{},anchor));
 assert.throws(()=>dist.plan({...only,items:series(4,i=>item(i))},{},anchor));
 const eight=dist.plan({...only,accounts:[account(0,'us','white')],items:series(8,i=>item(i))},{},anchor);
 assert.equal(eight.at(-1).row.dayCount,8);
 const busy=eight.slice(0,3).map(({row:r},i)=>({...r,postId:String(i+1),status:'SCHEDULED'}));
 assert.throws(()=>dist.plan({...only,items:[item(40)]},{remote:busy},anchor));
 const valid=dist.plan({...only,items:[item(40)]},{remote:busy.slice(0,1),local:busy.slice(0,1)},anchor);
 assert.equal(valid[0].row.dayCount,2);
 console.log('PASS 42 paired videos, 12 accounts, day caps 3/8, daylight-saving skip, history deduplication');
 const {handlePublisher}=await src(pub,'publisher.ts');
 const ctx={root:pub,outputDir:path.join(pub,'output')};
 for(const name of ['output','meta','pub'])await mkdir(path.join(pub,name),{recursive:true});
 // Use the same catalogue as the workbench and inspect every request before model transport.
 const promptURL=new URL('http://127.0.0.1:28787/api/pub/video-prompts');
 const catalogue=await handlePublisher(new Request(promptURL),promptURL,ctx);
 assert.equal(catalogue.status,200);
 const {hooklib}=await catalogue.json();
 assert.equal(hooklib.length,20);
 assert.equal(new Set(hooklib.map(c=>c.key)).size,20);
 const labels=hooklib.flatMap(c=>c.subs.map(sub=>c.name+' / '+sub));
 assert.equal(labels.length,86);
 assert.equal(new Set(labels).size,86);
 const {genVideoPrompt,hookLibRule}=await src(pub,'promptgen.ts');
 const noNetwork=globalThis.fetch;
 const cfg={base_url:'https://model.example.org',api_key:'test',model:'offline'};
 let sent=0;
 try{
   for(const label of labels){
     globalThis.fetch=async(url,options)=>{
       assert.equal(url,cfg.base_url+'/v1/messages');
       const body=JSON.parse(options.body);
       const rule=hookLibRule(label);
       assert.ok(rule.includes(label));
       assert.ok(body.messages[0].content.at(-1).text.includes(rule));
       assert.ok(body.system.includes('===PROMPT==='));
       sent++;
       return reply({content:[{type:'text',text:'===PROMPT===\nOffline sample\n===NOTES===\nFixture'}]});
     };
     const result=await genVideoPrompt(cfg,{title:'Cushion',desc:'',hook:'auto',seconds:15,
       lang:'English',images:[],variant:1,total:1,hooklib:label});
     assert.equal(result.prompt,'Offline sample');
   }
 }finally{globalThis.fetch=noNetwork}
 assert.equal(sent,86);
 console.log('PASS workbench 20 categories, all 86 hooks in model requests (mock responses only)');
 const accounts=site.map((m,i)=>account(i,m,i===3?'business':'official'));
 const clips=await readFile(path.join(skill,'assets','operations','media','lamp.mp4'));
 const items=site.map((m,i)=>({...item(i,m),channel:accounts[i].channel,product:i===3?null:{...product,source:i%2?'SHOWCASE':'SHOP'},
               sha256:createHash('sha256').update(clips).digest('hex')}));
 const auth={'允许平台发布':true,'各站发布账号':Object.fromEntries(accounts.map(a=>[a.country.toLowerCase(),[a.username]]))};
 await writeFile(path.join(home,'本机设置.json'),JSON.stringify(auth));
 const native=async(url,init)=>{
    assert.ok(['/api/pub/plan','/api/pub/dryrun','/api/pub/approved'].includes(url.pathname));
    return handlePublisher(new Request(url,init),url,ctx);
 };
 for (const x of items){
    await writeFile(path.join(ctx.outputDir,x.videoId+'.mp4'),clips);
    await writeFile(path.join(pub,'meta',x.videoId+'.json'),JSON.stringify({id:x.videoId,market:x.market,product:'Cushion'}));
    const resp=await native(new URL('http://127.0.0.1:28787/api/pub/approved'),
       {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:x.videoId,approved:true})});
    assert.ok(resp.ok);
 }
 const submitted=[];
 let offline=false;
 let reported='PENDING';
 globalThis.fetch=async (link,init={})=>{
    const u=new URL(link);
    assert.equal(u.origin,'http://127.0.0.1:28787');
    const query=k=>u.searchParams.get(k);
    const body=init.body?JSON.parse(init.body):null;
    const list=items=>reply({code:0,data:{list:items,total:items.length}});
    switch(u.pathname){
     case '/api/workspace/health':return reply({app:'video-workbench',root:pub,mode:'live',sandbox:false});
     case '/api/pub/accounts':return list(accounts.filter(a=>a.channel===query('channel')));
     case '/api/pub/config':return reply({has_key:true});
     case '/api/pub/posts':return list([]);
     case '/api/pub/published':return reply({items:submitted,realCap:100});
     case '/api/pub/products':return list(offline?[]:[{...product,source:query('source').toUpperCase()}]);
     case '/api/pub/approved':case '/api/pub/plan':case '/api/pub/dryrun':return native(u,init);
     case '/api/pub/publish-one':{
       assert.equal(body.confirm,true);
       const d=body.draft;
       const record={...d,draftId:d.id,status:'created',postId:'fixture-post-'+submitted.length};
       submitted.push(record);
       return reply({ok:true,record});
     }
     case '/api/pub/post':return reply({data:{postId:query('postId'),status:reported,platformPostId:'1000000000000000099'}});
     default:throw Error('Unknown operation '+u.pathname);
    }
 };
 const input={requestId:'test-5',date:date(Date.now()+2*86400000),accounts,items,hours:[10,15,18]};
 const api=(mode,x={})=>dist.execute({mode,online:true,...x});
 const preview=await api('prepare',{input});
 assert.equal(preview.jobs.length,5);
 assert.deepEqual(await api('prepare',{input}),preview);
 assert.equal(submitted.length,0);
 const job=preview.jobs[0];
 assert.throws(()=>dist.verifyDraft(job,{...job.draft,creatorId:'other'}));
 assert.throws(()=>dist.verifyDraft(job,{...job.draft,product:{...job.draft.product,productId:'9999'}}));
 offline=true;
 await assert.rejects(()=>api('send',{job,confirm:true}),/商品/);
 offline=false;
 assert.equal(submitted.length,0);
 for(const j of preview.jobs){
   const sent=await api('send',{job:j,confirm:true});
   assert.equal(sent.record.draftId,j.draft.id);
   assert.equal((await api('check',{draft:j.draft})).published,false);
 }
 reported='COMPLETED';
 assert.equal((await api('check',{draft:job.draft})).published,true);
 assert.equal(submitted.length,5);
 console.log('PASS five original plan + dry-run handlers, simulated receipts, catalogue removal and original-ID checks (network disabled)');
} finally {
 globalThis.fetch=realFetch;
 await assertTemp();
 await rm(home,{recursive:true,force:false});
}
