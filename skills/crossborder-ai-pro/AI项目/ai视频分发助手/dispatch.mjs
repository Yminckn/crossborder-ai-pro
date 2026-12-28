import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { listScripts } from './catalog.mjs';
import { selectRoute } from './routing.mjs';
import { runGeneration } from './generation-choice.mjs';
import { createSubmissionGate } from './production.mjs';
import { generateCopy } from './workflow-copy.mjs';
import { batchOptions, generationIssues } from './batch-options.mjs';
import { rehearsePublisher, preflightPublisher, prepareLivePublication, submitLivePublication, reconcilePublication } from './publisher-adapter.mjs';
import { prefFile, runsRoot, hash, saveJson, readJson, optionalJson, withLock, resolvePrompt, archiveScript, records, findRecords } from './ledger.mjs';

const print = value => console.log(JSON.stringify(value, null, 2));
const config = () => readJson(prefFile);
import {profileFor, marketCode} from './regions.mjs';
const getProfile = (prefs, script) => profileFor(prefs,script,prefs.requestMarket);
async function preparedText(script, profile) {
  const {adaptForChannel} = await import('./content.mjs');
  const rendered = resolvePrompt(script, profile.replacements);
  return {...rendered, prompt:adaptForChannel(rendered.prompt,profile.channel)};
}
async function ensureService(prefs) {
  const {ensureWorkspace} = await import(pathToFileURL(path.join(prefs.workbenchRoot,'launch.mjs')));
  await ensureWorkspace(Number(process.env.CB_VIDEO_PORT || 8787));
}
const location = (mode, code) => path.join(runsRoot, mode, code);
const db = dir => path.join(dir, 'record.json');
const checkpoint = (dir, r) => saveJson(db(dir), {...r, updatedAt:new Date().toISOString()});
function select(scripts, value) {
  const matches = scripts.filter(s => s.id === value || String(s.number ?? 0) === value || s.title === value);
  if (matches.length !== 1) throw Error('脚本选择有重名或不存在，请用 list 返回的完整编号。');
  return matches[0];
}
async function finishMedia(mode, dir, record, script, prefs) {
  // 只生成不发布时先做过一次剪辑，之后同批发布不能再叠一次钩子字幕。
  if (record.mediaReady) return;
  const profile = record.profile;
  const fields = [];
  if (profile.titleMode==='workflow-model') fields.push('title');
  if (profile.postProcessing==='hook-3s') fields.push('hook');
  if (!fields.length) return;
  const params = {mode,production:record.production,script,profile,runDir:dir,workflowDir:prefs.workbenchRoot,fields};
  record.copy = await generateCopy(params);
  if (fields.includes('title')) record.title=record.copy.title;
  if (fields.includes('hook')) {
    const {applyHookMedia} = await import('./hook-media.mjs');
    record.production = await applyHookMedia({...params,hook:{text:record.copy.hook,...record.copy.style,style:record.copy.style},music:record.music ?? false});
  }
  record.mediaReady = true;
  await checkpoint(dir,record);
}
export async function rehearse(script, prefs, options = {}) {
  const traceCode = 'SIM-' + randomUUID().slice(0,8).toUpperCase();
  const dir = location('rehearsal', traceCode);
  const profile = getProfile(prefs,script);
  const rendered = await preparedText(script, profile);
  const frozen = await archiveScript(dir, script, rendered.prompt, traceCode);
  const choices = options.candidates?.length ? options.candidates : [{provider:'autonimbus',model:'rehearsal-seedance'}];
  const record = {mode:'rehearsal', state:'running', traceCode, scriptId:script.id, section:script.section, profile,music:options.music ?? false,
    sourceFile:script.sourceFile, sourceLine:script.sourceLine, promptFile:path.join(dir,'实际提示词.txt'),
    promptSha256:frozen.promptSha256, unresolvedMarkers:rendered.remaining, realSubmission:false, createdAt:new Date().toISOString()};
  await checkpoint(dir,record);
  try {
    record.production = await runGeneration({mode:'rehearsal',script:frozen,runDir:dir,workflowDir:prefs.workbenchRoot,
      settings:{seconds:script.durationSeconds,product:'模拟商品',market:profile.market || 'us', size:profile.size || '720x1280'}},{candidates:choices});
  } catch(e) {
    Object.assign(record,{state:'generation_'+(e.generationStatus || 'blocked'),generationAttempts:e.generationAttempts,lastError:e.message});
    await checkpoint(dir,record);
    throw e;
  }
  record.generationAttempts = record.production.generationAttempts;
  await finishMedia('rehearsal',dir,record,frozen,prefs);
  const production = record.production;
  const {renderTitle} = await import('./prefs.mjs');
  const demoProfile = {...profile, channel:profile.channel || 'business',
    product:profile.channel==='shop' ? {productId:'DEMO_PRODUCT',title:'Clear umbrella',source:'SHOP'} : null,
    tz:profile.tz || 'America/New_York',hours:profile.hours || [12,19]};
  const accounts = ['A','B','C'].map((k,i)=>({id:'DEMO_'+k,creatorId:'DEMO_CREATOR_'+k,username:'DEMO_'+k+'_'+traceCode.slice(4),country:i<2?demoProfile.market.toUpperCase():'GB'}));
  const tomorrow = new Date(Date.now()+86400000);
  const date = new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:demoProfile.tz}).format(tomorrow);
  const noon = selectRoute({profile:{...demoProfile,hours:[10]},date,accounts,remote:[]}).scheduledAt;
  const occupied = [-5,-2].map((h,i)=>({creatorId:accounts[0].creatorId,username:accounts[0].username,scheduledAt:noon+h*3600000,status:'WAITING_SUBMIT',postId:'DEMO_PREVIOUS_'+i}));
  const first = selectRoute({profile:demoProfile,accounts,date,remote:occupied});
  const afterThird = [...occupied,{creatorId:first.account.creatorId,username:first.account.username,scheduledAt:first.scheduledAt,status:'WAITING_SUBMIT',postId:'DEMO_THIRD'}];
  const next = selectRoute({profile:demoProfile,accounts,date,remote:afterThird});
  const routingEvidence = {date,startingCount:first.used,third:first.account.username,next:next.account.username};
  Object.assign(demoProfile,{account:first.account,routeDate:date,routeAt:first.scheduledAt,occupancy:first.records});
  const plan = await rehearsePublisher({workbenchRoot:prefs.workbenchRoot,runDir:dir,videoId:production.videoId,videoPath:production.videoPath,
    traceCode,title:record.title || renderTitle(script,profile.titleTemplate) || ('Rehearsal '+traceCode+' rainy day'),profile:demoProfile});
  Object.assign(record,{state:'dry_run_passed',production,draft:plan.draft,validation:plan.validation,routingEvidence,receipt:null});
  await checkpoint(dir,record);
  const matches = findRecords(await records('rehearsal'), {account:record.draft.username,title:record.draft.title,time:new Date(record.draft.scheduledAt).toISOString().slice(0,16).replace('T',' ')});
  if (matches.length !== 1 || matches[0].traceCode !== traceCode || hash(await readFile(matches[0].promptFile)) !== frozen.promptSha256) throw Error('截图字段未唯一回查到原提示词');
  return {traceCode,state:record.state,video:production.videoPath,script:script.section,validation:plan.validation,routingEvidence,lookupVerified:true,record:db(dir)};
}
async function reconcile(dir, record, prefs) {
  const result = await reconcilePublication({workbenchRoot:prefs.workbenchRoot,draft:record.draft});
  record.state = result.state;
  if (result.record) record.receipt = {...record.receipt, ...result.record};
  await checkpoint(dir, record);
  return record;
}
const postedStates = new Set(['submitting','unresolved','scheduled','published','failed']);
async function runEntry(dir, record, prefs, phase='publish', submissionGate) {
  const generateOnly = phase==='generate';
  if (generateOnly && (record.production || postedStates.has(record.state))) return record;
  if (['published','failed','generation_unavailable','generation_failed'].includes(record.state)) return record;
  if (postedStates.has(record.state)) return reconcile(dir,record,prefs);
  const s = await readJson(path.join(dir,'script.json'));
  if (hash(s.prompt) !== record.promptSha256 || hash(await readFile(record.promptFile)) !== record.promptSha256) throw Error('任务提示词快照发生改变');
  for (const [i, file] of s.refs.entries()) {
    if (hash(await readFile(file)) !== s.referenceSha256[i]) throw Error('任务参考图快照发生改变');
  }
  const {routePublication,assertRoutedDraft} = await import('./routing.mjs');
  const reserved = (await records('live')).filter(r=>r.traceCode!==record.traceCode && r.draft && r.state!=='failed').map(r=>({...r.draft,draftId:r.draft.id,...r.receipt,status:r.receipt?.status || 'creating'}));
  let profile = record.profile;
  const baseOpts = {workbenchRoot:prefs.workbenchRoot,profile,allowlist:effectiveNames(profile,record.allowlist),reservations:reserved,nextAvailable:true};
  if (!generateOnly && (!record.draft || record.draft.scheduledAt < Date.now()+61*60000)) {
    const route = await routePublication(baseOpts);
    profile = {...profile,account:route.account,routeDate:route.date,routeAt:route.scheduledAt,occupancy:route.records};
    record.routing = {date:route.date,account:route.account.username,used:route.used};
  } else if (!generateOnly) profile = {...profile,account:record.routedAccount,routeDate:record.routing.date};
  const {verifyAccountProduct} = await import('./live-check.mjs');
  const opts = {workbenchRoot:prefs.workbenchRoot, profile};
  if (!generateOnly) {
    await preflightPublisher(opts);
    await verifyAccountProduct(opts);
  }
  if (!record.production || profile.postProcessing==='existing-final') {
    const choices = record.candidates || [{provider:profile.provider, model:profile.model}];
    record.production = await runGeneration({mode:'live',script:s,runDir:dir,workflowDir:prefs.workbenchRoot,submissionGate,
      settings:{...profile, seconds:s.durationSeconds,product:record.productLabel,allowOneGeneration:record.candidates?.length>0 || profile.allowOneGeneration===true}},
      {candidates:choices});
    record.generationAttempts = record.production.generationAttempts;
    if (profile.postProcessing==='existing-final') {
      const {verifyFinal} = await import('./verify-final.mjs');
      const proof = getProfile(await config(),s).finalSha256ByVideo?.[record.production.videoId];
      const checked = await verifyFinal(prefs.workbenchRoot,record.production.videoId,proof);
      if (checked.sha256 !== record.production.videoSha256) throw Error('审核后的最终片已变化');
    }
    record.state = 'approved';
    await checkpoint(dir,record);
  }
  if (generateOnly) return record;
  if (!record.production.approved || record.production.simulated) throw Error('没有可发布的正式审核成片');
  if (!record.draft && !record.mediaReady) await finishMedia('live',dir,record,s,prefs);
  if (!record.draft || record.draft.scheduledAt < Date.now()+61*60000) {
    // Generation or review may have taken hours. Pick a fresh account and slot before building a draft.
    const refreshed = await routePublication(baseOpts);
    Object.assign(profile,{account:refreshed.account,routeDate:refreshed.date,routeAt:refreshed.scheduledAt,occupancy:refreshed.records});
    record.routing = {date:refreshed.date,account:refreshed.account.username,used:refreshed.used};
    const result = await prepareLivePublication({...opts,videoId:record.production.videoId,traceCode:record.traceCode,title:record.title});
    Object.assign(record,{draft:result.draft,validation:result.validation,routedAccount:profile.account,state:'prepared'});
    await checkpoint(dir,record);
  }
  // Verify the bytes reviewed by production are still the ones being sent.
  if (hash(await readFile(record.production.videoPath)) !== record.production.videoSha256) throw Error('成片自审核后已改变，请复核');
  await verifyAccountProduct(opts);
  try {
    await assertRoutedDraft({...baseOpts,profile,draft:record.draft});
  } catch (e) {
    if (e.code==='accounts_full') { record.draft=null; record.state='approved'; e.safeToReplan=true; }
    throw e;
  }
  record.state = 'submitting';
  await checkpoint(dir,record);
  let outcome;
  try {
    outcome = await submitLivePublication({...opts,draft:record.draft,confirm:true});
  } catch (e) {
    if (e.safeToReplan === true) { record.draft=null; record.state='approved'; await checkpoint(dir,record); }
    throw e;
  }
  record.receipt = outcome.record;
  await checkpoint(dir,record);
  return reconcile(dir,record,prefs);
}
function brief(r) {
  return {traceCode:r.traceCode, promptNumber:r.scriptId, videoNumber:r.traceCode, workbenchVideoNumber:r.production?.label,
    videoFile:r.production?.videoPath, mode:r.mode, state:r.state, script:r.section, title:r.draft?.title, account:r.draft?.username,
    scheduledAt:r.draft?.scheduledAt ? new Date(r.draft.scheduledAt).toISOString() : null,
    tz:r.draft?.scheduledTz,postId:r.receipt?.postId ?? null,remoteStatus:r.receipt?.remoteStatus, generationIssues:generationIssues(r),promptFile:r.promptFile, source:r.sourceFile, line:r.sourceLine};
}
export async function generateApproved(prefs, order) {
  if (!order?.items?.length || !order.items.every(x=>/^S[A-Za-z0-9_-]+$/.test(x.id)) ||
      new Set(order.items.map(x=>x.id)).size!==order.items.length) throw Error('批次稿号无效');
  if (!/^[A-Za-z0-9_-]{1,90}$/.test(order.request)) throw Error('批次号无效');
  const cfg=await readJson(path.join(prefs.workbenchRoot,'..','本机设置.json'));
  if (cfg['允许付费出片']!==true || cfg['允许批量生成']!==true || !(order.items.length<=cfg['单批最大条数']))
    throw Error('未开启批量生成或数量超限');
  const count=order.items.length;
  return withLock(async()=>{
    const selected=order.items.map(i=>i.id).join(',');
    return publish(prefs,selected,{count:String(count),request:order.request,ordered:order.items,
      candidate:[order.candidate],music:'none','generate-only':true});
  });
}
async function publish(prefs, selector, args) {
  if (!args.request?.trim()) throw Error('正式发布需要稳定的 --request 指令编号，以便同一指令中断后续跑。');
  const generateOnly = args['generate-only'] === true;
  const count = Number(args.count || '1');
  if (!Number.isSafeInteger(count) || count <= 0 || (selector !== 'next' && count !== 1 && !args.ordered)) throw Error('数量应为正整数，多条请使用 next。');
  if (args.retry && selector === 'next') throw Error('--retry 只用于明确指定脚本号重建任务，不能与 next 同用。');
  const requestFile = path.join(runsRoot,'requests',hash(args.request) + '.json');
  let batch = await optionalJson(requestFile);
  if (batch && prefs.requestMarket && batch.entries.some(e=>e.profile.market!==prefs.requestMarket)) throw Error('原任务已绑定其他市场');
  if (args.ordered && batch) throw Error('该批次已存在，请核对原 LT 编号');
  const preset = await optionalJson(path.join(runsRoot,'account-lists',hash(args.request)+'.json'));
  const staged = await optionalJson(path.join(runsRoot,'batch-options',hash(args.request)+'.json'));
  const options = batchOptions(args,batch?.options ?? staged ?? {});
  if (batch && (args.candidate || args.music!==undefined) && JSON.stringify(batch.options)!==JSON.stringify(options)) throw Error('本批已经建档，生成渠道、模型和音乐已固定。');
  const allowlist = args.accounts ? parseNames(args.accounts) : preset?.usernames;
  if (batch && (batch.selector !== selector || batch.count !== count || batch.product !== (args.product || null))) throw Error('同一发布指令已绑定不同脚本、产品或数量。');
  if (batch && !generateOnly && allowlist?.length && !batch.allowlist && batch.entries.length === 1) {
    const entry = batch.entries[0];
    const dir = location('live', entry.traceCode);
    const rec = await optionalJson(db(dir));
    if (!rec?.production?.approved || rec.production.simulated || rec.state !== 'approved' || rec.draft || rec.publishBlocked)
      throw Error('只能给未排期且已审核的正式成片补充账号范围');
    if (rec.allowlist && JSON.stringify(rec.allowlist) !== JSON.stringify(allowlist)) throw Error('原任务已有不同的账号范围');
    rec.allowlist = entry.allowlist = batch.allowlist = allowlist;
    await checkpoint(dir,rec);
    await saveJson(requestFile,batch);
  }
  if (batch && allowlist && JSON.stringify(batch.allowlist)!==JSON.stringify(allowlist)) throw Error('本指令已绑定另一组账号。');
  if (!batch) {
    const scripts = (await listScripts(prefs.sourceDir)).filter(s => !args.product || args.product === s.product);
    const old = await records('live');
    // 明确失败且没有成片的旧任务，可以按用户明确指定的脚本重建一批重试；旧记录保留。
    const retryable = r => args.retry && ['generation_failed','generation_unavailable'].includes(r.state);
    const used = s => old.some(r=>r.scriptId===s.id && !(selector!=='next' && (r.state==='generation_unavailable' || retryable(r))));
    const chosen = args.ordered ? args.ordered.map(x=>select(scripts,x.id)) : selector === 'next' ? scripts.filter(s=>!used(s)).slice(0,count) : [select(scripts,selector)];
    if (chosen.length !== count) throw Error('可用脚本不足，请核对产品、条数或已有发布台账。');
    if (chosen.some(used)) throw Error('这条脚本已为目标账号建立过任务，请用 lookup 或 status 核对原记录。');
    const {checkSettings, renderTitle} = await import('./prefs.mjs');
    const prepared = [];
    for (const s of chosen) {
      const profile = {...getProfile(prefs,s),candidates:options.candidates};
      if (args.ordered) {
        const fixed=args.ordered.find(x=>x.id===s.id);
        if (!fixed || fixed.market!==profile.market || !s.market || fixed.sourceHash!==s.sourceSha256 || fixed.promptHash!==s.promptSha256 ||
            fixed.settingsHash!==hash(JSON.stringify(profile)) || !fixed.reviewedPrice ||
            JSON.stringify(fixed.images)!==JSON.stringify(s.referenceSha256) ||
            fixed.seconds!==s.durationSeconds || fixed.size!==profile.size || !args['generate-only'])
          throw Error('稿件、参考图或审批规格改变，已在下单前停止');
        profile.reviewedPrice=fixed.reviewedPrice;
        if(profile.titleMode==='workflow-model' || profile.postProcessing!=='original')
          throw Error('批量生成仅交原声原片，后期和文案单独执行');
      }
      const missing = checkSettings(s,profile);
      if (missing.length) throw Error(s.title+' 正式发布尚缺设置\n'+missing.join('\n'));
      prepared.push({s,profile,rendered:await preparedText(s,profile),title:renderTitle(s,profile.titleTemplate)});
    }
    await ensureService(prefs);
    // 只生成不出片时不碰账号路由和发布前置，避免占位或误判账号不足。
    if (!generateOnly) {
      const {routePublication} = await import('./routing.mjs');
      const checkedProfiles = new Set();
      for (const {profile} of prepared) {
        const key = JSON.stringify(profile);
        if (checkedProfiles.has(key)) continue;
        const route = await routePublication({profile,workbenchRoot:prefs.workbenchRoot,allowlist:effectiveNames(profile,allowlist),nextAvailable:true});
        const opts = {profile:{...profile,account:route.account},workbenchRoot:prefs.workbenchRoot};
        await preflightPublisher(opts);
        checkedProfiles.add(key);
      }
    }
    const entries = [];
    for (const {s,profile,rendered,title} of prepared) {
      if (rendered.remaining.length) throw Error('有未替换的脚本占位 '+rendered.remaining.join(', '));
      const traceCode = 'LT-' + hash(args.request+'\0'+s.id).slice(0,16).toUpperCase();
      const dir = location('live',traceCode);
      const frozen = await archiveScript(dir,s,rendered.prompt,traceCode);
      // The native workbench limits the library product name to 40 characters.
      const productLabel = profile.workbenchProduct || (s.product.length<=40 ? s.product : s.sourceFile.split(path.sep).pop().split('_Seedance')[0].replaceAll('_',' ').slice(0,40));
      entries.push({traceCode, mode:'live',state:'ready',createdAt:new Date().toISOString(),scriptId:s.id,section:s.section,
        sourceFile:s.sourceFile,sourceLine:s.sourceLine,promptFile:path.join(dir,'实际提示词.txt'),promptSha256:frozen.promptSha256,profile,allowlist,productLabel,title,
        candidates:options.candidates.length ? options.candidates : undefined,music:options.music});
    }
    batch = {selector,count,product:args.product || null,allowlist,options,entries};
    await saveJson(requestFile,batch);
  }
  // 同一批里质量不合格的成片已标 publishBlocked，用 --entries 只发指定任务号。
  const only = args.entries ? new Set(args.entries.split(/[,，\s]+/).filter(Boolean)) : null;
  const entries = only ? batch.entries.filter(entry => only.has(entry.traceCode)) : batch.entries;
  if (!entries.length) throw Error('--entries 没有匹配本批任何任务号');
  for (const entry of entries) {
    const dir = location('live',entry.traceCode);
    if (!await optionalJson(db(dir))) await checkpoint(dir,entry);
  }
  await ensureService(prefs);
  const failures=new Set();
  if(entries.length>1 || generateOnly) {
    // Only the brief native library/create operations share a gate. Known jobs render concurrently.
    const submissionGate=createSubmissionGate();
    const runStage=async(limit,action)=>{
      const queue=entries.values();
      const worker=async()=>{
        for (const entry of queue) await action(entry);
      };
      const workers=await Promise.allSettled(Array.from({length:Math.min(entries.length,limit)},worker));
      const stopped=workers.find(w=>w.status==='rejected');
      if(stopped) throw stopped.reason;
    };
    await runStage(4,async entry=>{
        const dir=location('live',entry.traceCode);
        const record=await readJson(db(dir));
        try {
          await runEntry(dir,record,prefs,'generate',submissionGate);
        } catch(e) {
          if (!e.generationStatus) throw e;
          Object.assign(record,{state:'generation_'+e.generationStatus,generationAttempts:e.generationAttempts,lastError:e.message});
          await checkpoint(dir,record);
          failures.add(record.traceCode);
        }
    });
    await runStage(3,async entry=>{
      const dir=location('live',entry.traceCode);
      const record=await readJson(db(dir));
      if(record.state!=='approved' || !record.production || record.draft || failures.has(record.traceCode)) return;
      await finishMedia('live',dir,record,await readJson(path.join(dir,'script.json')),prefs);
    });
  }
  // 只生成不发布：原片、审核、钩子字幕都做完就收工，账号路由和排期不碰。
  if (generateOnly) {
    const rows = [];
    for (const entry of entries) rows.push(brief(await readJson(db(location('live',entry.traceCode)))));
    return rows;
  }
  const results = [];
  for (const entry of entries) {
    const dir = location('live',entry.traceCode);
    const record = await readJson(db(dir));
    if(failures.has(record.traceCode)) { results.push(brief(record)); continue; }
    try {
      let result;
      try { result = await runEntry(dir,record,prefs); }
      catch (e) {
        if (!e.safeToReplan || record.state!=='approved') throw e;
        await checkpoint(dir,record);
        result = await runEntry(dir,record,prefs);
      }
      results.push(brief(result));
      if (['failed','unresolved'].includes(result.state)) break;
    } catch (error) {
      record.lastError = String(error.message);
      if (error.generationStatus) {
        record.state='generation_'+error.generationStatus;
        record.generationAttempts=error.generationAttempts;
        await checkpoint(dir,record);
        results.push(brief(record));
        continue;
      }
      await checkpoint(dir,record);
      throw Error(entry.traceCode+' '+error.message);
    }
  }
  return results;
}
async function status(prefs,code) {
  if (!/^LT-[A-F0-9]{16}$/.test(code || '')) throw Error('请提供正式 LT 编号');
  const dir = location('live',code);
  const record = await readJson(db(dir));
  if (!['scheduled','submitting','unresolved'].includes(record.state)) return brief(record);
  return brief(await reconcile(dir,record,prefs));
}
async function monitor(prefs, row) {
  let errors = 0;
  while (row.state === 'scheduled') {
    // Wake at least once a minute so interruption never loses the saved receipt.
    await delay(60000);
    if (Date.parse(row.scheduledAt) - Date.now() > 60000) continue;
    try {
      row = await withLock(()=>status(prefs,row.traceCode));
      errors = 0;
    } catch (error) {
      if (++errors >= 5) throw Error(row.traceCode+' 状态查询连续失败，可用 status 继续查询。'+error.message);
    }
    if (['PROCESSING_TIMEOUT','WAITING_SUBMIT'].includes(row.remoteStatus) && Date.now() - Date.parse(row.scheduledAt) > 3600000) throw Error(row.traceCode+' 已超过排期一小时，灵途仍为 '+row.remoteStatus+'，请查原任务。');
  }
  return row;
}
export async function main(argv) {
  const {positionals:[command,selector],values:args} = parseArgs({args:argv,allowPositionals:true,options:{
    market:{type:'string'},count:{type:'string'},product:{type:'string'},request:{type:'string'},scope:{type:'string'},patch:{type:'string'},reason:{type:'string'},task:{type:'string'},'trial-dir':{type:'string'},trial:{type:'boolean'},
    candidate:{type:'string',multiple:true},music:{type:'string'},account:{type:'string'},accounts:{type:'string'},time:{type:'string'},title:{type:'string'},rehearsal:{type:'boolean'},detach:{type:'boolean'},retry:{type:'boolean'},'generate-only':{type:'boolean'},entries:{type:'string'}}});
  const prefs = await config();
  if (args.market) {
    prefs.requestMarket=marketCode(args.market);
    if (!prefs.requestMarket) throw Error('不支持的市场');
  }
  if (command === 'write' || command === 'approve-writer') {
    const { runWriter, approveWriter } = await import('./writer.mjs');
    if (args['trial-dir'] && (command !== 'write' || !args.trial)) throw Error('--trial-dir 仅用于单条试写');
    return print(await withLock(() => command === 'write'
      ? runWriter(args['trial-dir'] || prefs.sourceDir, args)
      : approveWriter(args.request, args.reason), ':writer'));
  }
  if (command === 'list') return print((await listScripts(prefs.sourceDir)).map(({id,title,durationSeconds,placeholders,market,product})=>({id,title,durationSeconds,placeholders,market,product})));
  if (command === 'choices') {
    const {checkSettings} = await import('./prefs.mjs');
    const script = select(await listScripts(prefs.sourceDir),selector || '1');
    const staged=args.request && await optionalJson(path.join(runsRoot,'batch-options',hash(args.request)+'.json'));
    const current={...getProfile(prefs,script),...batchOptions(args,staged || {})};
    return print({script:script.title,current,missing:checkSettings(script,current)});
  }
  if (command === 'batch') {
    if (!args.request?.trim()) throw Error('需要本批指令编号 --request');
    const id=hash(args.request);
    const file=path.join(runsRoot,'batch-options',id+'.json');
    return print(await withLock(async()=>{
      const frozen=await optionalJson(path.join(runsRoot,'requests',id+'.json'));
      if (frozen && (args.candidate || args.music!==undefined)) throw Error('本批已经开始，生成选项已固定');
      if (frozen) return frozen.options;
      const data=batchOptions(args,await optionalJson(file) || {});
      if (args.candidate || args.music!==undefined) await saveJson(file,{...data,request:args.request});
      return data;
    }));
  }
  if (command === 'failures') {
    const mode=args.rehearsal?'rehearsal':'live';
    let rows=await records(mode);
    if (args.request) {
      const batch=await readJson(path.join(runsRoot,'requests',hash(args.request)+'.json'));
      const selected=new Set(batch.entries.map(r=>r.traceCode));
      rows=rows.filter(r=>selected.has(r.traceCode));
    }
    return print(rows.flatMap(generationIssues));
  }
  if (command === 'remember') {
    const {remember} = await import('./prefs.mjs');
    if (!args.patch || !args.scope || !args.reason) throw Error('需要 --scope、--patch JSON、--reason 用户原话');
    return print(await withLock(()=>remember(args.scope,JSON.parse(args.patch),args.reason)));
  }
  if (command === 'lookup') return print(findRecords(await records(args.rehearsal ? 'rehearsal' : 'live'),{query:selector,...args}).map(brief));
  if (command === 'accounts') {
    if (!args.accounts && !args.request) {
      const dir=path.join(runsRoot,'account-lists');
      let files;
      try { files=await readdir(dir); } catch(e) { if(e.code==='ENOENT') return print([]); throw e; }
      const pending=[];
      for (const file of files.filter(f=>/^[a-f0-9]{64}\.json$/.test(f))) {
        if (!await optionalJson(path.join(runsRoot,'requests',file))) pending.push(await readJson(path.join(dir,file)));
      }
      return print(pending);
    }
    if (!args.request?.trim() || !args.accounts) throw Error('指定本批 --request 和 --accounts 用户名列表');
    const usernames = parseNames(args.accounts);
    return print(await withLock(async()=>{
      if (await optionalJson(path.join(runsRoot,'requests',hash(args.request)+'.json'))) throw Error('本批已经建档，请核对原账号名单');
      const data = {request:args.request,usernames,updatedAt:new Date().toISOString()};
      await saveJson(path.join(runsRoot,'account-lists',hash(args.request)+'.json'),data);
      return data;
    }));
  }
  if (command === 'rehearse') {
    const staged=args.request && await optionalJson(path.join(runsRoot,'batch-options',hash(args.request)+'.json'));
    return print(await withLock(async()=>rehearse(select(await listScripts(prefs.sourceDir),selector || '1'),prefs,batchOptions(args,staged || {}))));
  }
  if (command === 'status') {
    await ensureService(prefs);
    return print(await withLock(()=>status(prefs,selector)));
  }
  if (command === 'publish') {
    const rows = await withLock(()=>publish(prefs,selector || 'next',args));
    print(rows);
    if (!args.detach) for (const row of rows.filter(r=>r.state==='scheduled')) print(await monitor(prefs,row));
    return;
  }
  throw Error('可用命令 list、choices、write、approve-writer、remember、batch、accounts、rehearse、publish、status、lookup、failures。');
}
function parseNames(text) {
  const names = text.split(/[,，\s]+/).filter(Boolean).map(v=>v.replace(/^@/,''));
  if (!names.length || names.some(n=>!/^\w[\w.]*$/.test(n))) throw Error('请按截图逐个确认准确的账号用户名');
  return [...new Set(names)];
}
function effectiveNames(profile, batchNames) {
  if (batchNames) return batchNames;
  if (profile.accountMode !== 'rotate' && profile.account?.username) return [profile.account.username];
  return profile.allowedUsernames?.length ? profile.allowedUsernames : undefined;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=1;});
