import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const execute = promisify(execFile);
const thisFile = fileURLToPath(import.meta.url);
const json = value => JSON.stringify(value, null, 2) + '\n';
const mime = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const digest = data => createHash('sha256').update(data).digest('hex');
const types = ["account-market.js", "account-schedule.js", "archive.ts", "carousel-plan.ts", "fx-batch-voice.js", "image-download.ts", "image-drafts.ts", "image-post-form.js", "image-publish.js", "imagegen.ts", "imagetext.js", "labels.ts", "launch.mjs", "lingtu-case-config.ts", "lingtu-case-pages.ts", "lingtu-inspirations.ts", "miaoshou_image.ts", "model-pricing.js", "product-context.ts", "prompt-management.mjs", "promptgen.ts", "pub.js", "publisher.ts", "server.ts", "speech.ts", "ux.js", "video-import.ts", "workbench-markets.js"];

function generationError(status, reason, videoId) {
  return Object.assign(new Error(reason), { generationStatus: status, videoId });
}

async function save(path, value) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  await writeFile(tmp, json(value));
  await rename(tmp, path);
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function fileSha(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function mediaTool(dir, name, args) {
  return execute(process.env[name.toUpperCase()] || name, args, {
    windowsHide: true, timeout: 240000, maxBuffer: 1024 * 1024,
  });
}

async function inspectVideo(workflowDir, file, seconds, size) {
  const { stdout } = await mediaTool(workflowDir, 'ffprobe', ['-v', 'error', '-show_entries',
    'format=duration:stream=codec_type,codec_name,width,height', '-of', 'json', file]);
  const details = JSON.parse(stdout);
  const video = details.streams.find(s => s.codec_type === 'video');
  const audio = details.streams.find(s => s.codec_type === 'audio');
  const duration = Number(details.format.duration);
  if (!video || !audio || !Number.isFinite(duration) || Math.abs(duration - seconds) > 0.75 ||
      video.width + 'x' + video.height !== size) {
    throw Error('视频的音轨、时长或尺寸与选定脚本参数不匹配 ' + json(details));
  }
  await mediaTool(workflowDir, 'ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-i', file, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-']);
  return { duration, width: video.width, height: video.height, audioCodec: audio.codec_name, videoCodec: video.codec_name, decoded: true };
}

async function renderFixture(input) {
  const { workflowDir, runDir, script, settings } = input;
  const [w, h] = settings.size.split('x').map(Number);
  const file = join(runDir, 'REHEARSAL-provider.mp4');
  const tmp = join(runDir, 'REHEARSAL-' + randomUUID() + '.mp4');
  const image = script.refs[0];
  const source = image ? ['-loop', '1', '-framerate', '12', '-i', image] :
    ['-f', 'lavfi', '-i', 'color=c=gray:s=' + settings.size + ':r=12'];
  const filter = ['scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease',
    'pad=' + w + ':' + h + ':(ow-iw)/2:(oh-ih)/2', 'setsar=1',
    "drawtext=fontfile='C\\:/Windows/Fonts/arial.ttf':text='REHEARSAL ONLY':fontsize=h/25:fontcolor=white:box=1:boxcolor=black@0.8:x=(w-tw)/2:y=h/12"].join(',');
  await mediaTool(workflowDir, 'ffmpeg', ['-nostdin', '-loglevel', 'error', ...source, '-f', 'lavfi', '-i',
    'anullsrc=channel_layout=mono:sample_rate=44100', '-t', String(settings.seconds), '-vf', filter,
    '-threads', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', tmp]);
  await rename(tmp, file);
}

async function referenceFiles(paths) {
  return Promise.all(paths.map(async path => {
    const type = mime[extname(path).toLowerCase()];
    if (!type) throw Error('不支持的参考图格式 ' + path);
    const bytes = await readFile(path);
    if (!bytes.length || bytes.length > 10 * 1024 * 1024) throw Error('参考图大小不符合分工助手要求 ' + path);
    return { name: basename(path), type, bytes, sha: digest(bytes) };
  }));
}

// Both providers expose duration_options. Autonimbus can put the resolution
// in the display name only, while Kanhai normally returns a resolution array.
export function validateModel(model, settings, script) {
  const raw = model.duration_options ?? model.durations ?? model.seconds;
  const numbers = [...String(raw ?? '').matchAll(/\d+/g)].map(m => Number(m[0]));
  const range = !Array.isArray(raw) && /^\s*\d+\s*[~–-]\s*\d+\s*(?:s|秒)?\s*$/.test(String(raw));
  const seconds = Number(settings.seconds);
  if (!(range ? seconds >= numbers[0] && seconds <= numbers[1] : numbers.includes(seconds))) {
    throw Error('该模型无法确认支持所选时长 ' + seconds + ' 秒，清单为 ' + String(raw ?? '未列出'));
  }
  const cap = String(model.resolution || model.resolutions || model.name || '');
  const resolutions = [...cap.matchAll(/(?:^|[^\d])(\d{3,4})\s*p\b/gi)].map(m => Number(m[1]));
  const shortSide = Math.min(...settings.size.split('x').map(Number));
  if (!resolutions.includes(shortSide)) throw Error('该模型无法确认支持所选分辨率 ' + settings.size + '，清单或名称为 ' + cap);
  if ([false,0,'0','false'].includes(model.enabled)||[false,0,'0','false'].includes(model.available)||[true,1,'1','true'].includes(model.maintenance)||
      /下线|停用|维护|关闭|maintenance|offline|disabled|unavailable/i.test(model.status || '')) throw Error('所选模型已下线或停用');
  const textCap = Number(model.max_prompt_length || model.prompt_max_length || 0);
  if (textCap > 0 && script.prompt.length > textCap) throw Error('脚本超过模型标注的 ' + textCap + ' 字符上限');
  const imageCap = model.max_images ?? model.max_reference_images ?? /(?:最多\s*)?(\d+)\s*(?:张参考图|张图|图)(?!片段)/.exec(model.name || '')?.[1];
  if (imageCap != null && Number.isFinite(Number(imageCap)) && script.refs.length > Number(imageCap)) {
    throw Error('参考图超过当前模型标注的上限 ' + Number(imageCap));
  }
}

export async function waitForKnownVideo(id, readStatus, hasVideo, pause = delay) {
  const deadline = Date.now() + 3 * 3600000;
  let consecutiveErrors = 0;
  while (!hasVideo()) {
    if (Date.now() >= deadline) throw generationError('unresolved','生成仍未完成，沿当前运行记录续查 ' + id,id);
    let job;
    try {
      job = await readStatus(id);
      consecutiveErrors = 0;
    } catch (error) {
      // The native background tracker atomically renames its .part file even when this GET fails.
      if (hasVideo()) return;
      if (++consecutiveErrors >= 5) throw generationError('unresolved','原生成任务状态连续查询失败：' + error.message,id);
      await pause(Math.min(8000 * consecutiveErrors, 30000));
      continue;
    }
    if (job.status === 'succeeded') return;
    if (['failed', 'cancelled', 'canceled', 'rejected'].includes(job.status)) {
      const reason = String(job.error?.message || job.error?.code || job.status).slice(0,400);
      throw generationError('failed',`原生成任务 ${id} ${job.status}：${reason}`,id);
    }
    await pause(8000);
  }
}

export function createSubmissionGate() {
  let tail = Promise.resolve();
  return action => {
    const result = tail.then(action);
    tail = result.catch(() => {});
    return result;
  };
}

const nativeSubmissionGate = createSubmissionGate();

async function prepareNativeJob(input, request, workbenchDir) {
  const { mode, settings, script, runDir, workflowDir } = input;
  const simulated = mode === 'rehearsal';
  const steps = [];
  if (!simulated) {
    const { ensureWorkspace } = await import(pathToFileURL(join(workflowDir, 'launch.mjs')).href);
    await ensureWorkspace(Number(process.env.CB_VIDEO_PORT || 8787));
  }
  const native = async (path, options = {}) => {
    const res = await request(path, options);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const reason = simulated ? body.error?.message : body.error?.code;
      throw Error(path.split('?')[0] + ' HTTP ' + res.status + (reason ? ' (' + String(reason).slice(0, 180) + ')' : ''));
    }
    return res;
  };
  const data = async (path, options) => (await native(path, options)).json();
  const post = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const health = await data('/api/workspace/health');
  const canonical = async p => (await realpath(p)).toLowerCase();
  if (health.app !== 'video-workbench' || health.mode !== 'live' || health.sandbox !== false ||
      await canonical(health.root) !== await canonical(workbenchDir) ||
      await canonical(health.outputDir) !== await canonical(join(workbenchDir, 'output'))) throw Error('分工助手服务根目录/身份不匹配');
  const refs = await referenceFiles(script.refs);
  const statePath = join(runDir, 'production-state.json');
  const signature = digest(JSON.stringify([mode, workbenchDir, script.prompt, refs.map(r => r.sha),
    settings.provider, settings.model, settings.seconds, settings.size, settings.market, settings.product]));
  const state = await readJson(statePath) || { signature };
  if (state.signature !== signature) throw Error('本运行记录已绑定其他脚本、参考图或生成参数');
  if (!state.videoId && existsSync(join(runDir, 'generation-attempt.json'))) throw generationError('unresolved','生成请求已有记录，尚未核清回执，已阻止重复下单');
  const labelApi = await import(pathToFileURL(join(workflowDir, 'labels.ts')).href);
  const promptKey = labelApi.promptKey(script.prompt);
  const kh = settings.provider === 'kanhai';
  const api = kh ? '/api/kanhai/videos' : '/api/videos';
  if (!state.videoId) {
    try {
      const models = await data(kh ? '/api/kanhai/models' : '/api/models');
      const chosen = models.data?.find(m => m.id === settings.model);
      if (models.stale || !chosen) throw Error('无法从供应商当前清单确认所选模型 ' + settings.model);
      validateModel(chosen, settings, script);
    } catch (error) { throw generationError('unavailable','提交前模型核验失败：' + error.message); }
  }
  const desc = '分发' + signature.slice(0, 12);
  if (!state.promptFile) {
    // Recover a succeeded native save when its HTTP reply or local checkpoint was lost.
    const lib = await data('/api/prompts');
    const matching = [...(lib.items || []), ...(lib.deletedItems || [])].filter(i => i.id?.includes('_' + desc + '_'));
    if (matching.length > 1 || matching[0]?.deleted) throw Error('原生库存在重复或已移除的入库记录，请核对 ' + desc);
    if (matching.length === 1) {
      if (matching[0].key !== promptKey || matching[0].text !== script.prompt.trim().replace(/\r\n/g, '\n')) throw Error('恢复入库记录时提示词不一致');
      state.promptFile = matching[0].id.replace(/#1$/, '');
      await save(statePath, state);
    }
  }
  if (!state.promptFile) {
    const form = new FormData();
    form.set('product', settings.product);
    form.set('product_context', JSON.stringify({ title: settings.product, desc: settings.productDescription || '' }));
    form.set('title', script.title);
    form.set('desc', desc);
    form.set('prompt', script.prompt);
    if (/^[a-z]{2,3}$/.test(settings.market || '')) form.set('market', settings.market);
    for (const f of refs) {
      form.append('file', new Blob([f.bytes], { type: f.type }), f.name);
      form.append('label', f.name);
    }
    try { await writeFile(join(runDir, 'library-attempt.json'), json({ signature, desc }), { flag: 'wx' }); }
    catch (error) { if (error.code === 'EEXIST') throw Error('入库请求已发起，尚未找回对应条目 ' + desc); throw error; }
    const lib = await data('/api/prompts/save', { method: 'POST', body: form });
    if (!lib.ok || !lib.file || (lib.assets?.count || 0) !== refs.length) throw Error('分工助手未完整绑定参考图');
    state.promptFile = lib.file;
    await save(statePath, state);
  }
  const library = await data('/api/prompts');
  const item = library.items?.find(i => i.id === state.promptFile + '#1');
  if (!item || item.deleted || item.key !== promptKey || item.text !== script.prompt.trim().replace(/\r\n/g, '\n')) throw Error('原生库中的脚本与提交快照不匹配');
  for (const [index, f] of refs.entries()) {
    const bound = await native('/api/assets/' + (index + 1) + '?file=' + encodeURIComponent(state.promptFile));
    if (digest(Buffer.from(await bound.arrayBuffer())) !== f.sha) throw Error('@Image ' + (index + 1) + ' 素材指纹不符');
  }
  steps.push('分工助手入库，并逐张核对绑定图片 SHA-256 与顺序');
  if (!state.videoId) {
    const image = [];
    for (const f of refs) {
      if (kh) image.push('data:' + f.type + ';base64,' + f.bytes.toString('base64'));
      else {
        const form = new FormData();
        form.set('kind', 'image');
        form.set('file', new Blob([f.bytes], { type: f.type }), f.name);
        let uploaded;
        try { uploaded = await data('/api/upload', { method: 'POST', body: form }); }
        catch (error) { throw generationError('unavailable','创建视频任务前参考图上传失败：' + error.message); }
        if (!uploaded.url || !/^https:\/\//.test(uploaded.url)) throw generationError('unavailable','创建视频任务前参考图上传未取得地址');
        image.push(uploaded.url);
      }
    }
    const body = { model: settings.model, prompt: script.prompt, seconds: String(settings.seconds), size: settings.size, product_context: item.product_context };
    if (image.length) body.image = image;
    const options = post(body);
    Object.assign(options.headers, { 'X-Prompt-Key': promptKey, 'X-Market': settings.market, 'X-Product': encodeURIComponent(settings.product) });
    if (settings.reviewedPrice) {
      // Refresh the approved per-item ceiling immediately before each creation. No automatic price substitution.
      const {catalogQuote}=await import('./batch-engine.mjs');
      const before=settings.reviewedPrice;
      const catalog=await data(kh?'/api/kanhai/models':'/api/models');
      const balance=await data(kh?'/api/kanhai/account':'/api/credits');
      const quote=await catalogQuote(catalog,settings.provider,settings.model,[{id:before.id,seconds:settings.seconds,size:settings.size}],balance);
      const at=Date.parse(before.manualAt||'');
      if (JSON.stringify(quote.prices[0])!==JSON.stringify(before.quote) || quote.balance==null || quote.balance<Number(before.upper) ||
          (before.quote.price==null && !(Date.now()>=at && Date.now()-at<=1800000)))
        throw generationError('unavailable','下单前报价、余额或人工核算时间已变化，请按原任务核对');
      const cfg=await readJson(join(workbenchDir,'..','本机设置.json'));
      if(cfg?.['允许批量生成']!==true || cfg?.['允许付费出片']!==true || !(Number(cfg['单批预算'])>=before.total)
         || !(Number(cfg['单批最大条数'])>=before.count))throw generationError('unavailable','本机付费授权或预算已改变');
    }
    // An interrupted or ambiguous POST must never become a second paid job.
    try { await writeFile(join(runDir, 'generation-attempt.json'), json({ mode, signature, provider: settings.provider, model: settings.model, promptKey, createdAt: new Date().toISOString() }), { flag: 'wx' }); }
    catch (error) { if (error.code === 'EEXIST') throw Error('此运行已有生成请求，回执待核对，已阻止重复下单'); throw error; }
    let job;
    try { job = await data(api, options); }
    catch (error) { throw generationError('unresolved','已发起生成，回执不明确：' + error.message); }
    if (!/^[\w-]+$/.test(String(job.id || '')) || (!simulated && /^rehearsal_/i.test(job.id))) throw generationError('unresolved','生成任务回执不明确，需核对原订单');
    state.videoId = job.id;
    await save(statePath, state);
  }
  steps.push('沿用已登记的原生视频任务 ' + state.videoId);
  return { id:state.videoId, promptFile:state.promptFile, promptKey, data, post, canonical, api, steps };
}

async function perform(input, request, workbenchDir, options = {}) {
  const { settings, script, workflowDir } = input;
  const simulated = input.mode === 'rehearsal';
  const gate = options.submissionGate ?? nativeSubmissionGate;
  const { id, promptFile, promptKey, data, post, canonical, api, steps } =
    await gate(() => prepareNativeJob(input, request, workbenchDir));
  await options.onSubmitted?.({videoId:id, provider:settings.provider, model:settings.model});
  const rec = await data('/api/videos/' + id + '/meta');
  if (rec.prompt_key !== promptKey || rec.request?.prompt !== script.prompt || rec.market !== settings.market || rec.product !== settings.product) throw Error('成片任务的原生脚本/市场/产品与运行记录不匹配');
  const videoPath = join(workbenchDir, 'output', id + '.mp4');
  await waitForKnownVideo(id, key => data(api + '/' + key), () => existsSync(videoPath));
  if (!existsSync(videoPath)) {
    const saved = await data('/api/videos/' + id + '/save', { method: 'POST' });
    if (await canonical(saved.path) !== await canonical(videoPath)) throw Error('原生保存路径不正确');
  }
  const media = await inspectVideo(workflowDir, videoPath, Number(settings.seconds), settings.size);
  const videoSha256 = await fileSha(videoPath);
  steps.push('原生保存成片，核对尺寸、时长、音轨并完整解码');
  let approved = (await data('/api/pub/approved')).ids?.includes(id) || false;
  if (!approved && (simulated || settings.review === 'technical')) {
    approved = (await data('/api/pub/approved', post({ id, approved: true }))).ids?.includes(id) || false;
  }
  if (!approved) throw Error('原生审核清单尚未放行 ' + id + '（已保存原任务，审核后可续跑）');
  steps.push(simulated ? '隔离审核清单已放行演练样片' : '已核对原生审核清单');
  return { videoId: id, videoPath, videoSha256, media, simulated, approved, promptKey, label: rec.label, promptFile, steps, workbenchDir, review: simulated ? 'fixture' : settings.review };
}

function normalized(options) {
  const { mode = 'rehearsal', script } = options;
  if (!['rehearsal', 'live'].includes(mode)) throw Error('未知运行模式');
  if (!script?.prompt?.trim() || !Array.isArray(script.refs) || !script.title) throw Error('缺少脚本正文、标题或图序');
  const defaults = mode === 'rehearsal' ? { provider: 'kanhai', model: 'rehearsal-seedance', seconds: script.seconds || 15, size: '720x1280', market: 'us', product: '演练商品', review: 'technical' } : {};
  const settings = { ...defaults, ...options.settings };
  if (!['autonimbus', 'kanhai'].includes(settings.provider) || !settings.model || !settings.product ||
      !/^[a-z]{2,3}$/.test(settings.market || '') || !Number.isInteger(Number(settings.seconds)) || Number(settings.seconds) <= 0 ||
      !/^\d{2,4}x\d{2,4}$/.test(settings.size || '')) throw Error('缺少对应的生成渠道、模型、市场、产品、时长或尺寸');
  if (mode === 'live') {
    if (settings.allowOneGeneration !== true || !['technical', 'existing-approval'].includes(settings.review)) throw Error('正式运行需要配置单次指定模型生成授权与成片审核方式');
    if (settings.maxCredits != null) throw Error('分工助手没有可核验的本单实时报价，无法执行积分上限');
    if (/\[hem height\]/i.test(script.prompt)) throw Error('成品长度占位仍未填写');
    if (!['1280x720','1920x1080','720x1280','1080x1920','1024x1024','960x1280','1280x960','1680x720'].includes(settings.size)) throw Error('尺寸不在正式工作台提供的选项中');
  }
  if (script.prompt.length > 8000 || /^\x60\x60\x60/m.test(script.prompt)) throw Error('提示词超过工作台生成编辑器 8000 字符上限，或包含不能入库的代码围栏');
  const slots = [...script.prompt.matchAll(/@Image\s*(\d+)/gi)].map(m => Number(m[1]));
  if (slots.some(n => n < 1 || n > script.refs.length)) throw Error('至少一处 @Image 引用缺少对应参考图');
  return { mode, script, settings, runDir: resolve(options.runDir), workflowDir: resolve(options.workflowDir) };
}

export async function runProduction(options) {
  const input = normalized(options);
  const { mode, runDir, workflowDir } = input;
  await mkdir(runDir, { recursive: true });
  if (mode === 'live') {
    const request = (path, init) => fetch(('http://127.0.0.1:' + Number(process.env.CB_VIDEO_PORT || 8787)) + path, {
      ...init, redirect: 'error', signal: AbortSignal.timeout(240000),
    });
    return perform(input, request, workflowDir, options);
  }
  const workbenchDir = join(runDir, 'workbench');
  await mkdir(join(workbenchDir, 'library'), { recursive: true });
  for (const file of types) await copyFile(join(workflowDir, file), join(workbenchDir, file));
  await renderFixture(input);
  await save(join(runDir, 'production-input.json'), input);
  const bin = [process.env.BUN, join(process.env.USERPROFILE || '', '.bun', 'bin', 'bun.exe'),
    join(process.env.USERPROFILE || '', '.cherrystudio', 'bin', 'bun.exe')].find(p => p && existsSync(p));
  if (!bin) throw Error('缺少原生分工助手使用的 Bun 运行时');
  const env = { FFMPEG: process.env.FFMPEG, FFPROBE: process.env.FFPROBE, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: process.env.TEMP, TMP: process.env.TMP,
    WORKSPACE_AUTO_SYNC: '0', AUTONIMBUS_API_KEY: 'fixture', KANHAI_API_KEY: 'fixture', PROMPT_DIR: join(workbenchDir, 'library') };
  try {
    await execute(bin, ['--no-env-file', thisFile, '--fixture-worker', runDir], { cwd: workbenchDir, env, windowsHide: true, timeout: 300000, maxBuffer: 131072 });
  } catch (error) {
    const problem = await readJson(join(runDir,'production-error.json'));
    if (problem) throw generationError(problem.status, problem.message, problem.videoId);
    throw Error('隔离分工助手演练失败 ' + (error.stderr || error.message));
  }
  return await readJson(join(runDir, 'production-result.json'));
}

// In this child only, capture Bun's request handler without opening a listening socket.
// No fallback to native fetch. Every upstream call must match a fixture contract.
async function fixtureWorker(runDir) {
  const input = await readJson(join(runDir, 'production-input.json'));
  const root = join(runDir, 'workbench');
  const { script, settings } = input;
  if (input.mode !== 'rehearsal' || await realpath(process.cwd()) !== await realpath(root)) throw Error('演练工作区不匹配');
  const id = 'rehearsal_' + digest(runDir + script.id).slice(0, 16);
  const expected = await referenceFiles(script.refs);
  const uploaded = new Map();
  globalThis.fetch = async (target, init = {}) => {
    const url = new URL(String(target));
    const model = { id: settings.model, name: '演练模型', seconds: Number(settings.seconds), duration_options: [Number(settings.seconds)],
      resolution: [Math.min(...settings.size.split('x').map(Number)) + 'p'], ...settings.fixtureModel };
    if (url.href === 'https://api.autonimbus.xyz/v1/uploads') return Response.json({ upload_url: 'https://fixture.invalid/ref' });
    if (url.href === 'https://fixture.invalid/ref') {
      const file = init.body.get('file');
      const hash = digest(Buffer.from(await file.arrayBuffer()));
      const url = 'https://fixture.invalid/' + hash;
      uploaded.set(url, hash);
      return Response.json({ url });
    }
    let path;
    if (url.origin === 'https://yioapp.top' && url.pathname.startsWith('/openapi/v1/')) path = url.pathname.slice('/openapi/v1'.length);
    else if (url.origin === 'https://api.autonimbus.xyz' && url.pathname.startsWith('/v1/')) path = url.pathname.slice('/v1'.length);
    else throw Error('隔离演练已拒绝未知网络目标');
    if (path === '/models') return Response.json({ data: [model] });
    if (path === '/videos' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      const images = body.image_urls || body.image || [];
      const digests = images.map(v => uploaded.get(v) || digest(Buffer.from(v.split(',')[1], 'base64')));
      if (body.model !== settings.model || body.prompt !== script.prompt || Number(body.seconds || body.duration) !== Number(settings.seconds) ||
          JSON.stringify(digests) !== JSON.stringify(expected.map(f => f.sha))) throw Error('供应商边界的脚本、参数或图序校验失败');
      return Response.json({ id, status: 'queued' });
    }
    if (path === '/videos/' + id) return Response.json({ id, status: 'succeeded' });
    if (path === '/videos/' + id + '/content') {
      const content = await readFile(join(runDir, 'REHEARSAL-provider.mp4'));
      return new Response(new Uint8Array(content), { headers: { 'content-type': 'video/mp4', 'content-length': String(content.length) } });
    }
    throw Error('隔离演练已拒绝未定义的供应商接口 ' + path);
  };
  let handler;
  Bun.serve = options => { handler = options.fetch; return {}; };
  // This mock server has no listening socket and all requests are already handled by local fixtures.
  await save(join(runDir,'本机设置.json'), {'仅供模拟工作台':true, '允许付费出片': true, '允许平台发布': false});
  await import(pathToFileURL(join(root, 'server.ts')).href);
  if (!handler) throw Error('无法获取原生请求处理函数');
  const request = (path, init) => handler(new Request(('http://127.0.0.1:' + Number(process.env.CB_VIDEO_PORT || 8787)) + path, { ...init, headers: { host: ('127.0.0.1:' + Number(process.env.CB_VIDEO_PORT || 8787)), ...init?.headers } }));
  const result = await perform(input, request, root);
  await save(join(runDir, 'production-result.json'), result);
}

if (process.argv[2] === '--fixture-worker' && process.argv[1] && resolve(process.argv[1]) === thisFile) {
  try { await fixtureWorker(resolve(process.argv[3])); process.exit(0); }
  catch (error) {
    await save(join(resolve(process.argv[3]),'production-error.json'), { status:error.generationStatus || 'blocked', message:error.message, videoId:error.videoId });
    console.error(error.stack || error.message); process.exit(1);
  }
}
