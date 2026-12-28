import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { hash, saveJson, optionalJson } from './ledger.mjs';
import { openApi } from './live-check.mjs';

const offlineModel = 'offline-copy-fixture';
const validVideoId = /^[A-Za-z0-9_-]+$/;
// 标题与钩子按成片目标市场出语言。美国沿用 English，签名与历史记录保持一致。
const MARKET_LANG = { us: 'English', uk: 'English', ca: 'English', au: 'English', de: 'German', fr: 'French',
  es: 'Spanish', it: 'Italian', nl: 'Dutch', pl: 'Polish', pt: 'Portuguese' };
const marketLang = market => MARKET_LANG[String(market || 'us').toLowerCase()] || 'English';

async function offlineRequest({ workflowDir, root, route, body, prompt }) {
  const { handlePublisher } = await import(pathToFileURL(path.join(workflowDir, 'publisher.ts')).href);
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== 'https://copy.invalid/v1/messages' || init.method !== 'POST') throw Error('演练不支持该模型请求');
    const payload = JSON.parse(init.body);
    const isTitle = route.endsWith('/titles');
    const excerpt = prompt.trim().slice(0, isTitle ? 3000 : 1500);
    if (payload.model !== offlineModel || !payload.messages?.[0]?.content.includes(excerpt)) throw Error('原生文案模型协议或脚本对应关系已变更');
    if (isTitle && body.channel === 'business' && !payload.system.includes('no product attached')) throw Error('Business 演练标题不应挂车');
    calls++;
    const result = isTitle ? JSON.stringify({ title: 'Rainy day, real-life test', tags: ['rainyday','commute','outdoors','everyday'] })
      : 'Caught in this rain?\nSTYLE: {"font":"serif","size":"M","color":"cream","stroke":"thin","pos":"upper","case":"asis"}';
    return Response.json({ content: [{ type: 'text', text: result }] });
  };
  const url = new URL(route, 'http://fixture.invalid');
  const res = await handlePublisher(new Request(url, { method:'POST', body:JSON.stringify(body) }), url, { root, outputDir:path.join(root,'output') });
  const result = await res.json();
  if (!res.ok || calls !== 1) throw Error('原生文案演练失败 ' + (result.error?.message || result.results?.[0]?.error || route));
  return result;
}

if (!isMainThread && workerData?.type === 'copy-rehearsal') {
  try { parentPort.postMessage({ result: await offlineRequest(workerData) }); }
  catch (e) { parentPort.postMessage({ error:e.message }); }
}

function simulate(input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData:{ ...input, type:'copy-rehearsal' }, execArgv:[],
      env:{ ...process.env, TEXT_MODEL:offlineModel, TEXT_API_KEY:'mock-only', TEXT_API_BASE:'https://copy.invalid' },
    });
    worker.once('message', msg => msg.error ? reject(Error(msg.error)) : resolve(msg.result));
    worker.once('error', reject);
    worker.once('exit', code => { if (code !== 0) reject(Error('演练 worker 异常退出 ' + code)); });
  });
}

export async function generateCopy({ mode, production, script, profile = {}, runDir, workflowDir, baseUrl = ('http://127.0.0.1:' + Number(process.env.CB_VIDEO_PORT || 8787)), fields = ['title','hook'] }) {
  if (!['live','rehearsal'].includes(mode) || (mode === 'rehearsal') !== production?.simulated) throw Error('文案运行模式与成片记录不符');
  if (!validVideoId.test(production.videoId) || !script?.prompt?.trim()) throw Error('没有已绑定的脚本和成片');
  if (!Array.isArray(fields) || !fields.length || fields.some(k => !['title','hook'].includes(k))) throw Error('未知文案类型');
  const { videoId } = production;
  const root = await realpath(production.workbenchDir);
  if (mode === 'live' && path.relative(await realpath(workflowDir), root) !== '') throw Error('成片归属的正式目录不一致');
  const meta = JSON.parse(await readFile(path.join(root, 'meta', videoId + '.json'), 'utf8'));
  const request = typeof meta.request === 'string' ? JSON.parse(meta.request) : meta.request;
  if (request?.prompt?.trim() !== script.prompt.trim() || (meta.id && meta.id !== videoId)) throw Error('成片元数据与本次脚本正文不一致');
  const channel = profile.channel ?? 'business';
  if (!['shop','business'].includes(channel)) throw Error('文案渠道不明确');
  const product = channel === 'business' ? { productId:'', title:'', source:'SHOP' } : profile.product;
  if (channel === 'shop' && !product?.title?.trim()) throw Error('挂车标题缺少已选商品');
  const params = { lang: marketLang(profile.market), maxChars:150, tagCount:4 };
  const avoid = Array.isArray(profile.avoidHooks) ? profile.avoidHooks.slice(0,20) : [];
  const signature = hash(JSON.stringify([mode,videoId,script.prompt,meta.product_context,meta.product,channel,product,params,avoid]));
  const file = path.join(runDir, 'workflow-copy.json');
  const state = await optionalJson(file) ?? { signature, mode, videoId, promptSha256:hash(script.prompt), params };
  if (state.signature !== signature) throw Error('当前文案记录已绑定其他成片、脚本或发布设置');
  if (fields.every(key => state[key])) return state;
  if (state.pending) throw Error('上次模型文案请求缺少回执，需要先核对：' + state.pending);
  let call;
  if (mode === 'live') {
    const get = await openApi({ workbenchRoot:workflowDir, baseUrl });
    const cfg = await get('/api/pub/text-config');
    if (!cfg.has_key || !cfg.consent || !cfg.model) throw Error('分工助手文本模型配置、密钥或既有授权未就绪');
    if (state.model && state.model !== cfg.model) throw Error('此运行使用的分工助手文案模型已经变更');
    state.model = cfg.model;
    call = async (route, body) => {
      const res = await fetch(new URL(route, baseUrl), { method:'POST', redirect:'error', signal:AbortSignal.timeout(85000),
        headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(body) });
      const result = await res.json();
      if (!res.ok) throw Object.assign(Error(result?.error?.message || '原生文案接口 HTTP ' + res.status), { definite:res.status < 500 });
      return result;
    };
  } else {
    state.model = offlineModel;
    const fixtureRoot = await mkdtemp(path.join(runDir,'copy-fixture-'));
    await mkdir(path.join(fixtureRoot, 'output'));
    await mkdir(path.join(fixtureRoot, 'meta'));
    await writeFile(path.join(fixtureRoot, 'text.json'), JSON.stringify({consent:true}));
    await writeFile(path.join(fixtureRoot, 'meta', videoId + '.json'), JSON.stringify({request:{prompt:script.prompt},product:meta.product,product_context:meta.product_context,market:meta.market || profile.market || 'us'}));
    await writeFile(path.join(fixtureRoot, 'output', videoId + '.mp4'), '');
    call = (route,body) => simulate({ workflowDir, root:fixtureRoot, route, body, prompt:script.prompt });
  }
  for (const field of fields) {
    if (state[field]) continue;
    state.pending = field;
    await saveJson(file, state);
    try {
      if (field === 'title') {
        const draftId = 't_' + signature.slice(0,24);
        const res = await call('/api/pub/titles', { channel, product, items:[{draftId,videoId}], ...params });
        const row = res.results?.find(r => r.draftId === draftId);
        if (!row?.ok || !row.title?.trim()) throw Object.assign(Error(row?.error || '原生模型未返回标题'), { definite:!!row });
        state.title = row.title.trim();
      } else {
        const res = await call('/api/pub/hook-text', { id:videoId, lang:params.lang, avoid });
        if (!res.ok || !res.hadPrompt || !res.hook?.trim()) throw Error('原生模型未返回与成片脚本绑定的钩子');
        state.hook = res.hook.trim();
        state.style = res.style ?? null;
      }
      delete state.pending;
      await saveJson(file, state);
    } catch (e) {
      if (e.definite || mode === 'rehearsal') { delete state.pending; await saveJson(file, state); }
      throw e;
    }
  }
  return state;
}
