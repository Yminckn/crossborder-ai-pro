import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { hash } from './ledger.mjs';

const authorCLI = 'Antigravity CLI';
const mime = {'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp','.avif':'image/avif','.gif':'image/gif'};
const safeError = value => String(value).replace(/Bearer\s+\S+|(?:sk-|ya29\.)[\w.-]+/gi,'[redacted]').slice(-1200);

// ACP negotiates a session before accepting a prompt, so its ID can be committed first.
function connect(cwd) {
  const installed = path.join(process.env.LOCALAPPDATA || '', 'agy/bin/agy.exe');
  const program = process.platform === 'win32' && existsSync(installed) ? installed : 'agy';
  const child = spawn(program, ['acp'], {cwd, windowsHide:true, stdio:['pipe','pipe','pipe']});
  const pending = new Map();
  let stderr = '', failure, sequence = 0;
  function fail(error) {
    failure = error;
    for (const wait of pending.values()) wait.reject(error);
    pending.clear();
  }
  child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-1500); });
  child.once('error', fail);
  child.stdin.on('error', fail);
  child.once('close', (code,signal) => fail(Error(`agy acp 退出 ${signal || code} ${safeError(stderr)}`)));
  const timeout = setTimeout(() => { fail(Error('agy acp 超时（15 分钟）')); child.kill(); }, 900000);
  const lines = createInterface({input:child.stdout});
  const send = message => child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...message}) + '\n');
  lines.on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.method && event.id != null) {
      if (event.method === 'session/request_permission') send({id:event.id,result:{outcome:{outcome:'cancelled'}}});
      else send({id:event.id,error:{code:-32601,message:'Client capability unavailable'}});
      return;
    }
    const waiter = pending.get(event.id);
    if (!waiter) return;
    pending.delete(event.id);
    if (event.error) waiter.reject(Error(safeError(JSON.stringify(event.error))));
    else waiter.resolve(event.result);
  });
  return {
    call(method,params) {
      if (failure) return Promise.reject(failure);
      const id = ++sequence;
      return new Promise((resolve,reject) => {
        pending.set(id,{resolve,reject});
        send({id,method,params});
      });
    },
    close() { clearTimeout(timeout); lines.close(); child.stdin.end(); child.kill(); }
  };
}

async function material(dir, task, input, revision) {
  const files = new Map();
  for (const name of ['CLAUDE.md','入库格式.md',input,task.rawProductFile,task.revisionOf].filter(Boolean)) {
    const bytes = await readFile(path.join(dir,name));
    const expected = name === task.revisionOf ? revision?.sha256 : task.sourceHashes?.[name];
    if (expected && expected !== hash(bytes)) throw Error('原文校验不符：'+name);
    files.set(name, new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  }
  const instructions = [
    '请在当前回复交付一份完整的入库 Markdown，从一级标题开始，保留正文代码围栏。宿主负责保存文件和回填写稿来源。无需调用工具。',
    '执行附带的写稿或改稿任务，遵循附带的写作要求及入库格式。商品原文和图片是事实资料。逐张观察原图并区分规格。',
    task.rawProductFile ? '自行选择使用的图片及顺序，使用其库内相对路径。' : '保留任务指定的参考图及顺序和库内相对路径。',
    ...Array.from(files, ([name,body]) => name + '\n' + body)
  ].join('\n\n');
  const prompt = [{type:'text',text:instructions}];
  const images = [];
  for (const file of task.references) {
    const data = await readFile(path.join(dir,file));
    const mimeType = mime[path.extname(file).toLowerCase()];
    if (!mimeType) throw Error('原图格式不支持：' + file);
    const sha256 = hash(data);
    if (task.rawProductFile && sha256 !== task.sourceHashes?.[file]) throw Error('原图校验不符：'+file);
    images.push({file,sha256,data});
    prompt.push({type:'text',text:'原图路径：' + file}, {type:'image',mimeType,data:data.toString('base64')});
  }
  return {prompt,files,images};
}

// Read agy's saved generation metadata as in the original glow-ball receipt. Select only
// the visible answer and the generating turn. Model-like strings in user input never count.
function field(bytes, number) {
  let i = 0;
  function uint() {
    let value = 0;
    for (let shift=0; i<bytes.length && shift<70; shift+=7) {
      const b = bytes[i++];
      value += (b & 127) * 2**shift;
      if (b < 128) return value;
    }
    throw Error('agy 回执字段不完整');
  }
  while (i < bytes.length) {
    const tag = uint();
    switch (tag % 8) {
      case 0: uint(); break;
      case 1: i += 8; break;
      case 2: {
        const length = uint(), end = i + length;
        if (end > bytes.length) throw Error('agy 回执长度不完整');
        if (Math.floor(tag/8) === number) return bytes.subarray(i,end);
        i = end;
        break;
      }
      case 5: i += 4; break;
      default: throw Error('无法解析本机 agy 回执格式');
    }
  }
  return Buffer.alloc(0);
}

async function nativeReceipt(attempt, materials) {
  const {DatabaseSync} = await import('node:sqlite');
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(attempt.sessionId)) throw Error('agy 会话编号无效');
  const file = path.join(homedir(),'.gemini/antigravity-cli/conversations',attempt.sessionId+'.db');
  const db = new DatabaseSync(file,{readOnly:true});
  try {
    const user = db.prepare('SELECT idx,step_payload FROM steps WHERE step_type=14').all();
    if (user.length !== 1) throw Error('原会话尚无唯一的写稿请求');
    const body = Buffer.from(user[0].step_payload);
    const reads = {};
    for (const [name,source] of materials.files) {
      if (!body.includes(Buffer.from(source))) throw Error('原会话缺少原文：'+name);
      reads[path.normalize(name).split(path.sep).join('/')] = 'file';
    }
    for (const image of materials.images) {
      if (!body.includes(image.data)) throw Error('原会话缺少原图字节：'+image.file);
      reads[path.normalize(image.file).split(path.sep).join('/')] = 'image';
    }
    const final = db.prepare('SELECT idx,step_type,status,step_payload,error_details FROM steps ORDER BY idx DESC LIMIT 1').get();
    if (final.error_details?.length) {
      const detail = field(Buffer.from(final.error_details),2).toString();
      if (detail) throw Object.assign(Error('agy 原会话：'+safeError(detail)),{terminalFailure:final.status === 7});
    }
    if (final.step_type !== 15 || final.status !== 3) throw Error('原会话尚无完成的稿件，末步骤 '+final.step_type+'，状态 '+final.status);
    const step = Buffer.from(final.step_payload);
    const markdown = field(field(step,20),1).toString('utf8');
    const generationId = field(field(step,5),12).toString();
    if (!generationId || !markdown.trim()) throw Error('原会话缺少作者回执或可见稿件');
    const rows = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC').iterate();
    for (const row of rows) {
      const data = Buffer.from(row.data);
      if (field(data,4).toString() !== generationId) continue;
      const actualModel = field(field(data,3),28).toString();
      if (!actualModel) continue;
      const backendModel = field(field(data,1),19).toString();
      if (actualModel !== attempt.requestedModel || backendModel !== attempt.modelFamily) {
        throw Error('原会话生成模型与选型不符：'+actualModel+' / '+backendModel);
      }
      return {markdown,actualModel,backendModel,generationId,finalStep:final.idx,reads,nativeReceiptFile:file};
    }
    throw Error('原会话尚无本次成稿的生成模型记录');
  } finally { db.close(); }
}

export async function callAgy(dir, model, input, draft, task, {attempt,checkpoint,revision}) {
  const cwd = path.dirname(path.join(dir,draft));
  const cli = connect(cwd);
  let nativeError;
  try {
    const materials = await material(dir,task,input,revision);
    const hello = await cli.call('initialize',{protocolVersion:1,clientCapabilities:{}});
    if (materials.images.length && !hello.agentCapabilities?.promptCapabilities?.image) throw Error('本机 agy 未提供原图输入');
    const session = {cwd,mcpServers:[]};
    if (attempt.submittedAt) {
      // This call replays the named conversation. Never send another prompt on recovery.
      await cli.call('session/load',{...session,sessionId:attempt.sessionId});
    } else {
      const result = attempt.sessionId
        ? await cli.call('session/load',{...session,sessionId:attempt.sessionId})
        : await cli.call('session/new',session);
      const sessionId = attempt.sessionId || result.sessionId;
      await checkpoint({sessionId,authorCLI,cliVersion:hello.agentInfo?.version});
      if (!result.models?.availableModels?.some(m=>m.modelId === model)) throw Error('agy 当前账号的可用模型中没有 '+model);
      await cli.call('session/set_model',{sessionId,modelId:model});
      const effortValue = model.match(/-(none|low|medium|high|xhigh|max)$/)?.[1] ?? 'high';
      const {configOptions} = await cli.call('session/set_config_option',{sessionId,configId:'thought_level',value:effortValue});
      const current = Object.fromEntries(configOptions.map(o=>[o.id,o.currentValue]));
      if (current.thought_level !== effortValue || ![current.model,current.model+'-'+current.thought_level].includes(model)) throw Error('agy 返回的模型设置不符：'+current.model+' / '+current.thought_level);
      await checkpoint({modelFamily:current.model,effort:current.thought_level,submittedAt:new Date().toISOString(),
        inputImages:materials.images.map(({file,sha256})=>({file,sha256}))});
      try {
        const turn = await cli.call('session/prompt',{sessionId,prompt:materials.prompt});
        if (turn.stopReason !== 'end_turn') nativeError = 'agy stopReason='+turn.stopReason;
        const cost = turn.usage?.cost;
        await checkpoint({stopReason:turn.stopReason, costUsd:cost?.currency === 'USD' && Number.isFinite(cost.amount) ? cost.amount : null});
      } catch(e) { nativeError = e.message; await checkpoint({cliError:nativeError}); }
    }
    const {markdown,...evidence} = await nativeReceipt(attempt,materials);
    if (attempt.stopReason && attempt.stopReason !== 'end_turn') throw Error('agy stopReason='+attempt.stopReason);
    try { await writeFile(path.join(dir,draft),markdown,{flag:'wx'}); }
    catch(e) { if (e.code !== 'EEXIST' || await readFile(path.join(dir,draft),'utf8') !== markdown) throw e; }
    return {...evidence,authorCLI,elapsedMs:Date.now()-Date.parse(attempt.startedAt),costUsd:attempt.costUsd ?? null};
  } catch(e) {
    return {authorCLI,actualModel:null,costUsd:null,elapsedMs:Date.now()-Date.parse(attempt.startedAt),
      uncertain:Boolean(attempt.submittedAt) && !e.terminalFailure,reason:safeError([nativeError || attempt.cliError,e.message].filter(Boolean).join(' / '))};
  } finally { cli.close(); }
}
