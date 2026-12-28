// Exercise the actual dispatch pipeline with a synthetic provider. Never open a port, spend points or call a network.
import assert from 'node:assert/strict';
import {readFile,writeFile,cp,mkdir,mkdtemp,realpath,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
const base=await realpath(tmpdir());
const root=await mkdtemp(path.join(base,'cb2-batch-'));
const checkRoot=async()=>{assert.equal(path.dirname(await realpath(root)),base);assert.match(path.basename(root),/^cb2-batch-\w+$/)};
const skill=fileURLToPath(new URL('../配套/',import.meta.url));
const runtime=path.join(skill,'../AI项目');
const dir=path.join(root,'ai视频分发助手'),video=path.join(root,'ai视频分工助手'),lib=path.join(root,'ai提示词库');
const json=(file,obj)=>writeFile(file,JSON.stringify(obj));
const mod=(p,filename)=>import(pathToFileURL(path.join(p,filename)));
const realFetch=globalThis.fetch;
globalThis.fetch=async()=>{throw Error('Network disabled')};
try {
 await checkRoot();
 for(const name of ['ai视频分工助手','ai视频分发助手'])await cp(path.join(runtime,name),path.join(root,name),{recursive:true});
 await writeFile(path.join(video,'launch.mjs'),"export async function ensureWorkspace(port){if(port!==28787)throw Error('bad test port');}");
 const out=path.join(video,'output');
 await mkdir(out,{recursive:true});await mkdir(lib);
 const pic=await readFile(path.join(skill,'assets/operations/media/source-01.png'));
 await writeFile(path.join(lib,'fixture.png'),pic);
 const fixture=path.join(root,'offline.mp4');
 execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-i',path.join(skill,'assets/operations/media/lamp.mp4'),
    '-f','lavfi','-i','anullsrc=channel_layout=stereo:sample_rate=48000','-t','15','-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','aac',fixture],{windowsHide:true});
 const countries=['de','es','fr','it','us'];
 for(const m of countries){
    const doc='# Test '+m+'\n\n- 产品：QA fixture\n- 市场：'+m.toUpperCase()+'\n- 平台：TikTok Shop\n- 规格：9:16，15 秒\n- 写稿来源：offline QA fixture\n- 参考图：@Image1 = '+String.fromCharCode(96)+'fixture.png'+String.fromCharCode(96)+'\n\n## 脚本 1｜Test '+m+'（15s）\n\n~~~text\n9:16, 15 seconds. Offline QA fixture '+m+'. @Image1\n~~~\n';
    await writeFile(path.join(lib,'test-'+m+'.md'),doc);
 }
 await json(path.join(root,'本机设置.json'),{'允许付费出片':true,'允许批量生成':true,'允许平台发布':false,'单批最大条数':5,'单批预算':'76.00'});
 await json(path.join(dir,'preferences.json'),{sourceDir:lib,workbenchRoot:video,products:{},history:[],markets:{},
    defaults:{market:'us',channel:'business',generationMode:'per-request',allowOneGeneration:false,review:'technical',
       postProcessing:'original',size:'720x1280',tz:'America/Los_Angeles',hours:[9,12,15,18,21],dailyPerAccount:3,
       latestMinute:1320,minGapMin:90,jitterMin:0,accountMode:'rotate',allowedUsernames:[],replacements:{},musicDefault:false,titleTemplate:'{title}'}});
 const engine=await mod(dir,'batch-engine.mjs');
 const {promptKey}=await mod(video,'labels.ts');
 const {listScripts}=await mod(dir,'catalog.mjs');
 const scripts=await listScripts(lib);
 assert.equal(scripts.length,5);
 const items=scripts.map(s=>({market:s.market.toLowerCase(),id:s.id,seconds:s.durationSeconds,size:'720x1280'}));
 const order={request:'local-batch',provider:'kanhai',model:'simulated-model',items};
 const catalog={id:order.model,available:true,resolution:'720p',duration_options:[15],billing:'per_second',normalPointsPerSecond:1};
 const library=[],ids=[],posts=[],metadata=new Map();
 const res=obj=>Response.json(obj);
 let variant='',drift=false;
 const replies=new Set(),wire=[];
 globalThis.fetch=async (link,init={})=>{
   const u=new URL(link);
   assert.equal(u.origin,'http://127.0.0.1:28787');
   const p=u.pathname;
   wire.push(p);
   if(p==='/api/workspace/health')return res({app:'video-workbench',mode:'live',sandbox:false,root:video,outputDir:out});
   if(p==='/api/kanhai/models')return res({data:[drift||variant==='de'?{...catalog,normalPointsPerSecond:2}:catalog]});
   if(p==='/api/kanhai/account')return res({data:{balance:variant==='it'?0:99}});
   if(p==='/api/prompts')return res({items:library});
   if(p==='/api/prompts/save'){
      const form=init.body;
      variant=form.get('market');
      const file='QA_'+form.get('desc')+'_source';
      assert.deepEqual(Buffer.from(await form.get('file').arrayBuffer()),pic);
      const text=form.get('prompt');
      library.push({id:file+'#1',text:text.trim(),key:promptKey(text),product_context:{title:'QA fixture'}});
      return res({file,ok:true,assets:{count:1}});
   }
   if(p==='/api/assets/1')return new Response(pic);
   if(p==='/api/kanhai/videos'){
      const b=JSON.parse(init.body);
      const country=init.headers['X-Market'];
      assert.equal(country,variant);
      assert.equal(b.model,order.model);
      assert.ok(!posts.includes(country),'duplicate submission');
      posts.push(country);
      if(country==='fr')throw Error('simulated lost receipt');
      const id='test_video_'+country;
      metadata.set(id,{label:'QA'+country,market:country,product:'QA fixture',request:b,prompt_key:promptKey(b.prompt)});
      await cp(fixture,path.join(out,id+'.mp4'));
      return res({id});
   }
   if(p.endsWith('/meta'))return res(metadata.get(p.split('/')[3]));
   if(p==='/api/pub/approved'){
      if(init.method==='POST')ids.push(JSON.parse(init.body).id);
      return res({ids});
   }
   if(p.startsWith('/api/kanhai/videos/'))return res({id:p.split('/').at(-1),status:'succeeded',charged_credits:15});
   throw Error('unhandled local fixture '+p);
 };
 // The creation gate is serial. Each SKU sees a normal first quote, followed by a fresh quote after binding its images.
 const adapter=globalThis.fetch;
 globalThis.fetch=async(link,init)=>{
    const p=new URL(link).pathname;
    const response=await adapter(link,init);
    if(p==='/api/kanhai/account' && (variant==='de'||variant==='it'))variant='';
    if(p==='/api/kanhai/videos')variant='';
    return response;
 };
 const prep=await engine.execute({mode:'inspect',online:true,order});
 const common='3–12s: Rotate the soft block, show its edges from two sides, then hold it steady in natural daylight.';
 const pair=[{id:'A',market:'us',durationSeconds:15,prompt:'0–3s: Open the package first and lift the folded insert.\n'+common+'\n12–15s: Confirm your fit and select the matching color.'},
             {id:'B',market:'us',durationSeconds:15,prompt:'0–3s: Move across an empty desk and bring in the model.\n'+common+'\n12–15s: End this scene by putting everything away.'}];
 const similar=engine.wordingWarnings(pair);
 assert.equal(similar.length,1);
 assert.equal(similar[0].middle,100);
 assert.equal(similar[0].method,'按分镜时间');
 assert.equal(engine.wordingWarnings([pair[0],{...pair[1],prompt:'Nothing in common.'}]).length,0);
 const approved={plan:prep.plan,prices:prep.quote.prices,limits:items.map(r=>({id:r.id,upper:'15.00',manualAt:null})),total:'75.00'};
 const msg={mode:'submit',order,online:true,approved};
 assert.equal(posts.length,0);
 drift=true;
 await assert.rejects(()=>engine.execute(msg),/报价变化/);
 drift=false;
 assert.equal(posts.length,0);
 await assert.rejects(()=>engine.execute({...msg,approved:{...approved,total:'10.00'}}),/合计/);
 const result=await engine.execute(msg);
 const by=Object.fromEntries(result.entries.map(r=>[r.market,r]));
 assert.equal(result.entries.length,5);
 for(const m of ['es','us']){
    assert.equal(by[m].approved,true,JSON.stringify(by[m]));
    assert.equal(by[m].published,false);
    assert.ok(by[m].sha256?.length===64);
 }
 for(const m of ['de','it'])assert.equal(by[m].state,'generation_unavailable',JSON.stringify(by[m]));
 assert.equal(by.fr.state,'generation_unresolved');
 assert.equal(ids.length,2);
 assert.deepEqual(posts.sort(),['es','fr','us']);
 assert.ok(!wire.some(p=>p.includes('publish-one')));
 const original=await engine.execute({mode:'status',order,online:true});
 assert.equal(original.entries.filter(r=>r.billed===15).length,2);
 await assert.rejects(()=>engine.execute(msg),/原请求号|已有正式任务/);
 assert.equal(posts.length,3);
 console.log('PASS synthetic 5-task batch, 2 fully decoded fixtures, 2 price/balance stops, 1 lost receipt, no re-submission, no publishing');
} finally {
 globalThis.fetch=realFetch;
 await checkRoot();
 await rm(root,{recursive:true,force:false});
}
