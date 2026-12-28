import path from 'node:path';
import { existsSync } from 'node:fs';
import { link, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { callAgy } from './agy-writer.mjs';
import { sourceScripts } from './catalog.mjs';
import { hash, optionalJson, readJson, root, runsRoot, saveJson } from './ledger.mjs';

const recordsDir = path.join(runsRoot, 'writing');
const modelFile = path.join(root, 'agy写稿模型顺序.json');
const utf8 = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const batchFile = request => path.join(recordsDir, hash(request) + '.json');

async function readModelOrder(file) {
  const order = await readJson(file);
  if (!Array.isArray(order) || !order.length || order.some(m=>typeof m !== 'string' || !/^[a-z][a-z0-9.-]+$/.test(m)) || new Set(order).size !== order.length) {
    throw Error(path.basename(file) + ' 无效');
  }
  return order;
}

async function libraryFile(dir, relative) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) throw Error('需要库内相对路径');
  const file = await realpath(path.join(dir, relative));
  const local = path.relative(dir, file);
  if (!local || local.startsWith('..' + path.sep) || path.isAbsolute(local) || !(await stat(file)).isFile()) throw Error('文件超出任务目录或不是文件');
  return file;
}

function checkTask(t) {
  for (const key of ['product', 'productInfo', 'platform', 'market', 'aspectRatio', 'outputFile']) {
    if (typeof t[key] !== 'string' || !t[key].trim()) throw Error('任务缺少 ' + key);
  }
  if (!/^[A-Z]{2}$/.test(t.market) || !/^\d+:\d+$/.test(t.aspectRatio) || !Number.isInteger(t.seconds) || t.seconds < 1 || !Array.isArray(t.references)) throw Error('请检查市场、画幅、时长和参考图列表');
  if (!/^[^<>:"/\\|?*\x00-\x1f.][^<>:"/\\|?*\x00-\x1f]*\.md$/i.test(t.outputFile) ||
      /^(CLAUDE|入库格式)\.md$/i.test(t.outputFile)) throw Error('outputFile 须为库根目录内的新稿文件名');
}

function observedReads(events, dir, draft) {
  const readCalls = new Map();
  const completed = new Map();
  const local = file => path.relative(dir, path.resolve(dir, file)).split(path.sep).join('/');
  // Only successful reads delivered before the final draft was written count.
  let beforeWrite = new Map();
  for (const event of events) {
    const blocks = event.message?.content;
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      if (event.type === 'assistant' && block.type === 'tool_use' && typeof block.input?.file_path === 'string') {
        const file = local(block.input.file_path);
        if (block.name === 'Read') readCalls.set(block.id, file);
        if (block.name === 'Write' && file === local(draft)) beforeWrite = new Map(completed);
      }
      if (event.type === 'user' && block.type === 'tool_result' && !block.is_error && readCalls.has(block.tool_use_id)) {
        const image = event.tool_use_result?.type === 'image' || blocks.some(b => b.type === 'image') ||
          (Array.isArray(block.content) && block.content.some(b => b.type === 'image'));
        completed.set(readCalls.get(block.tool_use_id), image ? 'image' : 'file');
      }
    }
  }
  return Object.fromEntries(beforeWrite);
}

export function summarizeReply(stdout, stderr, exitError, requestedModel, dir, draft) {
  let result;
  try { result = JSON.parse(stdout); } catch { /* Startup and permission errors can be plain text. */ }
  const events = Array.isArray(result) ? result : [];
  const receipt = events.findLast(e => e.type === 'result') ?? result ?? {};
  const modelUsage = receipt.modelUsage ?? {};
  const reported = events.filter(e => e.type === 'assistant' && e.message?.content?.some(block => block.type === 'tool_use' && block.name === 'Write')).at(-1)?.message?.model;
  const models = Object.keys(modelUsage);
  const actualModel = reported ?? (models.length === 1 ? models[0] : null);
  let reason;
  if (exitError || receipt.type !== 'result' || receipt.is_error || receipt.subtype !== 'success') {
    reason = [exitError?.killed && 'Claude Code 超时（15 分钟）', receipt.result, receipt.errors?.join(' '), stderr, !result && stdout, exitError?.code].filter(Boolean).join(' ').trim() || 'Claude Code 没有成功回执';
  } else if (!actualModel || actualModel.replace(/\[(?:1m|2m)\]$/i,'') !== requestedModel) {
    reason = '回执无法确认指定写稿模型，实际模型 ' + (actualModel ?? models.join(','));
  }
  // Keep only provider diagnostics. Never persist raw CLI output, prompts, env or tokens.
  reason = reason?.replace(/(?:sk-|Bearer\s+)[A-Za-z0-9._-]+/gi,'[redacted]').replace(/((?:key|token|authorization)["'\s:=]+)[\w./+=-]{12,}/gi,'$1[redacted]').slice(0,600);
  return {authorCLI:'Claude Code', actualModel, models, ...(dir && draft && {reads:observedReads(events,dir,draft)}), costUsd: typeof receipt.total_cost_usd === 'number' ? receipt.total_cost_usd : null,
    cliDurationMs: receipt.duration_ms ?? null, sessionId:receipt.session_id ?? null, reason};
}

export async function validateDraft(dir, task, actualModel, draft, authorCLI, inputImages = []) {
  const headerEnd = draft.search(/^#{2,3}\s+(?:脚本|提示词)/m);
  const header = draft.slice(0,headerEnd);
  const source = /^-[ \t]*写稿来源[ \t]*[:：][^\r\n]*$/gm;
  if (headerEnd < 0 || [...header.matchAll(source)].length !== 1) throw Error('稿件文件头需要一行写稿来源');
  if (!authorCLI || !actualModel) throw Error('稿件缺少可核验的写稿来源');
  const text = header.replace(source,() => '- 写稿来源：' + authorCLI + ' + ' + actualModel) + draft.slice(headerEnd);
  const file = path.join(dir,task.outputFile);
  const scripts = await sourceScripts(dir,file,new Map(),Buffer.from(text));
  const s = scripts[0];
  if (scripts.length !== 1 || s.product !== task.product || s.platform !== task.platform || s.market !== task.market ||
      s.durationSeconds !== task.seconds || s.aspectRatio !== task.aspectRatio || s.prompt.length > 8000 || s.placeholders.length ||
      !new RegExp('^-[ \\t]*规格[ \\t]*[:：][^\\r\\n]*?' + task.seconds + '\\s*秒','m').test(header) ||
      !new RegExp('[（(]\\s*'+task.seconds+'\\s*(?:s|秒)\\s*[）)]$','i').test(s.section) ||
      !new RegExp('^.*?\\b'+task.seconds+'\\s+seconds?\\b','i').test(s.prompt)) throw Error('校验失败，请核对唯一正文、产品、市场、平台、画幅、时长和占位符');
  const refs=await Promise.all(task.references.map(ref=>libraryFile(dir,ref)));
  if (task.rawProductFile) {
    if ((refs.length && !s.refs.length) || new Set(s.refs).size !== s.refs.length || s.refs.some(f => !refs.includes(f)))
      throw Error('成稿需要从已读原图中选择参考图并连续编号');
  } else if (JSON.stringify(s.refs)!==JSON.stringify(refs)) throw Error('成稿参考图或上传顺序与任务不同');
  const sentHashes=new Map(inputImages.map(i=>[i.file,i.sha256]));
  if (inputImages.length && s.refs.some((f,i)=>sentHashes.get(task.references[refs.indexOf(f)])!==s.referenceSha256[i])) throw Error('参考图在写稿后发生变化');
  return {text, scriptId:s.id, sha256:hash(text), promptSha256:s.promptSha256};
}

function operatorIssue(reason) {
  if (/trust (?:this |the )?(?:directory|folder|workspace)|trust dialog|信任.*(?:目录|文件夹)/i.test(reason))
    return '请在本机确认写稿目录的访问权限。';
  if (/invalid.*(?:api.?key|token)|(?:no|missing).*?(?:api.?key|auth token)|not logged in|please (?:log in|run \/login)|authentication_error|auth.required|unauthenticated|unauthorized|HTTP 401/i.test(reason))
    return '请用本机 agy login 恢复登录。';
  if (/\bENOENT\b|\bEACCES\b/.test(reason)) return '请检查本机 agy 程序及原文件的访问权限。';
}

async function installDraft(item) {
  if (!existsSync(item.output)) {
    await link(item.readyFile, item.output); // Atomic publication; never replace an existing source.
  }
  if (hash(await readFile(item.output)) !== item.sha256) throw Error('目标稿已被其他内容占用：' + item.output);
}

export async function runWriter(sourceDir, {request, task:taskName, trial=false}, services={}) {
  if (!request?.trim() || !taskName) throw Error('用法：write --request 批次 --task 任务文件.json [--trial]');
  const dir=await realpath(sourceDir);
  const tasks=await realpath(path.join(dir,'写稿任务'));
  const taskFile=await libraryFile(tasks,taskName);
  const inputBytes=await readFile(taskFile);
  const task=JSON.parse(utf8(inputBytes));
  checkTask(task);
  let revision;
  if (task.revisionOf) {
    const original = await libraryFile(dir,task.revisionOf);
    const bytes = await readFile(original);
    const scripts = await sourceScripts(dir,original,new Map(),bytes);
    revision = {sourceFile:task.revisionOf,sha256:hash(bytes),scriptIds:scripts.map(s=>s.id)};
  }
  const originals = task.rawProductFile ? [task.rawProductFile, ...task.references] : task.references;
  for (const ref of originals) {
    const file = await libraryFile(dir,ref);
    if (task.rawProductFile && hash(await readFile(file)) !== task.sourceHashes?.[ref])
      throw Error('商品原件校验不符：' + ref);
  }
  const ledger=services.recordsDir ?? recordsDir;
  const log=path.join(ledger,hash(request)+'.json');
  const batch=await optionalJson(log) ?? {request,trial,order:await readModelOrder(services.modelFile ?? modelFile),index:0,authorCLI:'Antigravity CLI',items:[]};
  if (batch.trial !== trial) throw Error('请沿用原批次的试写/正式模式');
  const taskKey=hash(inputBytes);
  let item=batch.items.find(i=>i.taskFile === taskFile);
  if (item && item.taskKey !== taskKey) throw Error('此任务文件已修改，请用新任务文件或新批次');
  if (item?.readyFile) { await installDraft(item); return {...item,log}; }
  if (!batch.authorCLI && !services.invoke) throw Error('此批已绑定历史写稿工具。请先核对原回执：'+log);
  if (item?.revision && item.revision.sha256 !== revision?.sha256) throw Error('改稿来源在本次任务期间发生变化：'+task.revisionOf);
  if (trial && batch.items.length && !item) throw Error('试写每批仅一条');
  const approval=await optionalJson(path.join(ledger,'approved.json'));
  if (!trial && !approval?.[batch.order[0]]) throw Error('首选模型需要单条试写并获得用户确认');
  const output=path.join(dir,task.outputFile);
  if (existsSync(output)) throw Error('稿件已存在，请为改稿选择新文件名');
  if (!item) {item={taskFile,taskKey,output,...(revision && {revisionOf:task.revisionOf,revision}),attempts:[]};batch.items.push(item);}
  const work=path.join(tasks,hash(request).slice(0,20));
  await mkdir(work,{recursive:true});
  while (batch.index<batch.order.length) {
    const model=batch.order[batch.index];
    const previous=item.attempts.at(-1);
    let attempt=previous?.status === 'running' ? previous : null;
    const relative=file=>path.relative(dir,file).split(path.sep).join('/');
    if (!attempt) {
      const base=hash(taskFile).slice(0,12)+'-'+(item.attempts.length+1);
      const draft=path.join(work,base+'.md');
      const assignment=path.join(work,base+'.json');
      await saveJson(assignment,{...task,delivery:relative(draft),finalFile:task.outputFile,
        operation:task.revisionOf?'改稿：先读取 revisionOf 原文件，再另存新稿。':'写一条新稿。'});
      attempt={requestedModel:model,startedAt:new Date().toISOString(),status:'running',assignment,draft};
      item.attempts.push(attempt);
      await saveJson(log,batch);
    }
    const pending=attempt.draft;
    const checkpoint=async patch=>{Object.assign(attempt,patch);await saveJson(log,batch);};
    const reply=await (services.invoke ?? callAgy)(dir,model,relative(attempt.assignment),relative(pending),task,{attempt,checkpoint,revision});
    Object.assign(attempt,reply,{reason:reply.reason,uncertain:reply.uncertain});
    if (attempt.uncertain) {
      await saveJson(log,batch);
      throw Error('写稿回执待核对，请沿用原批次查询原会话 '+attempt.sessionId+'。'+attempt.reason+'；日志 '+log);
    }
    if (!attempt.reason) {
      const missing = [...originals,...(task.revisionOf?[task.revisionOf]:[])].filter(file => {
        const read = attempt.reads?.[path.normalize(file).split(path.sep).join('/')];
        return file === task.rawProductFile || file === task.revisionOf ? !read : read !== 'image';
      });
      if (missing.length) attempt.reason = '写稿回执缺少原件：' + missing.join('、');
    }
    if (!attempt.reason) {
      try {
        const data=await validateDraft(dir,task,attempt.actualModel,utf8(await readFile(pending)),attempt.authorCLI,attempt.inputImages);
        const readyFile=pending.slice(0,-3)+'.ready.md';
        try { await writeFile(readyFile,data.text,{flag:'wx'}); }
        catch(e) { if (e.code !== 'EEXIST' || hash(await readFile(readyFile)) !== data.sha256) throw e; }
        Object.assign(item,{readyFile,scriptId:data.scriptId,sha256:data.sha256,promptSha256:data.promptSha256,
          authorCLI:attempt.authorCLI,actualModel:attempt.actualModel,sessionId:attempt.sessionId,costUsd:attempt.costUsd,elapsedMs:attempt.elapsedMs});
        attempt.status='success';
      } catch(e) { attempt.reason='稿件未通过入库检查：'+e.message; }
    }
    if (attempt.status==='success') {
      await saveJson(log,batch);
      await installDraft(item);
      return {...item,log};
    }
    attempt.status='failed';
    const stop=operatorIssue(attempt.reason);
    if (!stop) {
      batch.index++;
      attempt.nextModel=batch.order[batch.index] ?? null;
    }
    await saveJson(log,batch);
    if (stop) throw Error(stop+' '+attempt.reason+'；日志 '+log);
  }
  throw Error('本批写稿候选均已失败。'+item.attempts.map(a=>a.requestedModel+' '+a.reason).join(' / ')+'；日志 '+log);
}

export async function approveWriter(request, reason) {
  if (!request || !reason?.trim()) throw Error('请提供试写批次和用户确认原话');
  const batch=await readJson(batchFile(request));
  const item=batch.items[0];
  if (!batch.trial || !item?.readyFile || hash(await readFile(item.output))!==item.sha256) throw Error('找不到可核验的试稿');
  const file=path.join(recordsDir,'approved.json');
  const approvals=await optionalJson(file) ?? {};
  // An upgrade must earn approval with its own sample, even if an older fallback is healthy.
  if (Object.keys(approvals).length && !approvals[batch.order[0]] &&
      item.actualModel.replace(/\[(?:1m|2m)\]$/i,'') !== batch.order[0]) {
    throw Error('这条稿由备用模型完成，新首选模型还需要用自己的试稿确认');
  }
  approvals[batch.order[0]]={request,model:item.actualModel,order:batch.order,sha256:item.sha256,reason,at:new Date().toISOString()};
  await saveJson(file,approvals);
  return approvals[batch.order[0]];
}
