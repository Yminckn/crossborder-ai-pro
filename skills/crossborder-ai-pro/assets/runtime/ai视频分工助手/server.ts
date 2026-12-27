// 本地视频工作台。按生成渠道读取用户在本地配置的凭据。
import { join, relative, isAbsolute } from 'node:path';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { checkVideoMarket, handlePublisher } from './publisher.ts';
import MarketCatalog from './workbench-markets.js';
import AccountMarket from './account-market.js';
import { allLabels, assignLabel, promptKey, reuseLabel, usageByKey } from './labels.ts';
import { registerAll, registerVideo } from './archive.ts';
import { managedPromptLists, managePrompt, PromptManagementError } from './prompt-management.mjs';
import { cleanProductContext, type ProductContext } from './product-context.ts';
import { EXTERNAL_ID, importExternalVideo } from './video-import.ts';
import { handleImage } from './imagegen.ts';
import { speechLogin, speechPatch, speechSettings, speechStatus, synthesizeSpeech } from './speech.ts';

const BASE = 'https://api.autonimbus.xyz';
const KH_BASE = 'https://yioapp.top/openapi/v1'; // 文档写明不要用 /v1
const UA = 'video-client/1.0';
const PORT = Number(process.env.PORT || 8787);
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) throw new Error('服务端口必须为 1024–65535');
const ROOT = import.meta.dir;
const AUTO_SYNC = process.env.WORKSPACE_AUTO_SYNC !== '0';
// Project data directories must stay inside this workspace.
const realRoot = realpathSync(ROOT);
for (const name of ['output', 'output_orig', 'meta', 'pub', 'library', 'materials', 'scripts', 'config.json', 'lingtu.json', 'geelark.json', 'text.json']) {
  const path = join(ROOT, name);
  if (!existsSync(path)) continue;
  const rel = relative(realRoot, realpathSync(path));
  if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) throw new Error('项目数据路径指向目录外部：' + name);
}
const CONFIG_PATH = join(ROOT, 'config.json');
const OUTPUT_DIR = join(ROOT, 'output');
mkdirSync(OUTPUT_DIR, { recursive: true });
// 任务的提交内容（提示词、素材地址、参数）接口之后不再返回，创建成功时在本机记一份，页面点任务时读取。
const META_DIR = join(ROOT, 'meta');
mkdirSync(META_DIR, { recursive: true });

// 提交被上游拒掉、或生成失败的任务号。提示词算不算「用过」要排除这些：
// 失败了的提示词仍算没使用过，好让它留在「未使用」里改完重提；出过片或还在排队的照旧算用过。
const OUTCOMES = join(ROOT, 'pub', 'outcomes.json');
function failedIds(): Set<string> {
  try {
    const d = JSON.parse(readFileSync(OUTCOMES, 'utf8'));
    return new Set(Array.isArray(d && d.failed) ? d.failed.filter((x: any) => typeof x === 'string') : []);
  } catch { return new Set(); }
}
function markOutcome(id: string, failed: boolean) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return;
  const set = failedIds();
  const had = set.has(id);
  if (failed === had) return;
  if (failed) set.add(id); else set.delete(id);
  try {
    mkdirSync(join(ROOT, 'pub'), { recursive: true });
    const tmp = OUTCOMES + '.tmp';
    writeFileSync(tmp, JSON.stringify({ updated_at: Date.now(), failed: [...set] }, null, 2));
    renameSync(tmp, OUTCOMES);
  } catch (e: any) { console.log('记任务结果失败：' + (e && e.message ? e.message : e)); }
}

function readConfig(): any {
  try { return JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) || {}; } catch { return {}; }
}

function loadKey(): string {
  if (process.env.AUTONIMBUS_API_KEY) return process.env.AUTONIMBUS_API_KEY.trim();
  return String(readConfig().api_key || '').trim();
}

// 看海的密钥和 autonimbus 的分开存，互不影响：看海的在 config.json 的 kanhai_key，或环境变量 KANHAI_API_KEY。
function loadKanhaiKey(): string {
  if (process.env.KANHAI_API_KEY) return process.env.KANHAI_API_KEY.trim();
  return String(readConfig().kanhai_key || '').trim();
}

// ElevenLabs（口播配音）的密钥，同样单独存一份：config.json 的 elevenlabs_key，或环境变量 ELEVENLABS_API_KEY。
function loadElKey(): string {
  if (process.env.ELEVENLABS_API_KEY) return process.env.ELEVENLABS_API_KEY.trim();
  return String(readConfig().elevenlabs_key || '').trim();
}

function maskKey(key: string): string {
  return key.length > 12 ? key.slice(0, 6) + '…' + key.slice(-4) : '****';
}

// 模型列表的本机缓存。上游 /v1/models 卡住时页面的模型下拉是空的，连「生成中」都看不到，
// 因为 loadModels 失败时只在提示文字里写一句，下拉本身不动。缓存让上游挂了也能选上次的模型。
const MODELS_CACHE = join(ROOT, 'pub', 'models_cache.json');
const KH_MODELS_CACHE = join(ROOT, 'pub', 'kanhai_models_cache.json');

function readModelsCache(file = MODELS_CACHE): { data: unknown[]; saved_at?: number } | null {
  try {
    const c = JSON.parse(readFileSync(file, 'utf8'));
    if (c && Array.isArray(c.data) && c.data.length) return c;
  } catch {}
  return null;
}

// 多个国家工作台同时刷新时，共用该渠道正在进行的请求；下次刷新仍取上游最新价。
const modelCatalogRequests = new Map<string, Promise<Response>>();
async function modelCatalogRoute(file: string, request: () => Promise<Response>): Promise<Response> {
  let pending = modelCatalogRequests.get(file);
  if (!pending) {
    pending = refreshModelCatalog(file, request).finally(() => modelCatalogRequests.delete(file));
    modelCatalogRequests.set(file, pending);
  }
  return (await pending).clone();
}

async function refreshModelCatalog(file: string, request: () => Promise<Response>): Promise<Response> {
  let res: Response;
  try {
    res = await request();
    if (res.ok) {
      const raw = await res.json();
      const catalog = file === KH_MODELS_CACHE ? khCatalog(raw) : raw;
      if (!Array.isArray(catalog?.data)) throw new Error('模型目录格式异常');
      const saved_at = Date.now();
      if (catalog.data.length) {
        try {
          const tmp = file + '.tmp';
          writeFileSync(tmp, JSON.stringify({ saved_at, data: catalog.data }));
          renameSync(tmp, file);
        } catch {}
      }
      return json({ ...catalog, saved_at });
    }
  } catch {
    res = fail(502, '渠道模型目录暂时无法读取，请稍后刷新', 'catalog_unavailable');
  }
  const body = await res.text().catch(() => '');
  const cached = readModelsCache(file);
  if (cached) {
    let msg = '';
    try { msg = JSON.parse(body).error.message || ''; } catch {}
    return json({ data: cached.data, stale: true, stale_saved_at: cached.saved_at || 0, stale_reason: msg || ('上游返回 HTTP ' + res.status) });
  }
  return new Response(body, { status: res.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

async function modelsRoute(): Promise<Response> {
  return modelCatalogRoute(MODELS_CACHE, () => upstream('/v1/models', { timeoutMs: 12000 }));
}

const json = (data: unknown, status = 200) =>
  // no-store：这些接口全是现查的，浏览器缓存住会「加了音色但列表不变」这种事
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const fail = (status: number, message: string, code = 'proxy_error') =>
  json({ error: { message, type: 'proxy_error', code } }, status);

// 这个服务能花积分，所以只接受本机页面发来的请求，挡掉其他网站的跨站调用和 DNS 重绑定。
function sameOrigin(req: Request): boolean {
  const host = req.headers.get('host') || '';
  if (!/^(127[.]0[.]0[.]1|localhost)(:[0-9]+)?$/.test(host)) return false;
  const origin = req.headers.get('origin');
  if (!origin) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: 'Bearer ' + loadKey(), 'User-Agent': UA, Accept: 'application/json', ...extra };
}

const noKey = () => fail(400, '还没有配置 API Key，请先在页面顶部保存密钥', 'no_key');
const noKanhaiKey = () => fail(400, '还没有配置看海的密钥，请先在页面顶部保存', 'no_key');

async function upstream(path: string, init: { method?: string; body?: string; timeoutMs?: number } = {}): Promise<Response> {
  if (!loadKey()) return noKey();
  const headers = authHeaders(init.body !== undefined ? { 'Content-Type': 'application/json' } : {});
  const opt: any = { method: init.method || 'GET', headers, body: init.body };
  // 上游卡住时不能一直挂着：页面会以为「刷新没反应」。到点就断，返回 504。
  if (init.timeoutMs) opt.signal = AbortSignal.timeout(init.timeoutMs);
  let res: Response;
  try {
    res = await fetch(BASE + path, opt);
  } catch (e: any) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      return fail(504, '上游接口 ' + Math.round((init.timeoutMs || 0) / 1000) + ' 秒没响应，稍后重试', 'upstream_timeout');
    }
    throw e;
  }
  return new Response(await res.text(), {
    status: res.status,
    headers: { 'Content-Type': res.headers.get('content-type') || 'application/json' },
  });
}

// 上传：先向接口要图库地址，再把文件直接发给图库（不带密钥），一台失败就换下一台。
async function upload(req: Request): Promise<Response> {
  if (!loadKey()) return noKey();
  const form = await req.formData();
  const file = form.get('file');
  const kind = String(form.get('kind') || '');
  if (!(file instanceof File)) return fail(400, '缺少文件', 'invalid_upload');
  if (kind !== 'image' && kind !== 'audio') return fail(400, 'kind 只能是 image 或 audio', 'invalid_upload');
  if (file.size > 10 * 1024 * 1024) return fail(400, '单个文件不能超过 10MB', 'invalid_upload');

  const metaRes = await fetch(BASE + '/v1/uploads', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ kind }),
  });
  const meta: any = await metaRes.json().catch(() => ({}));
  if (!metaRes.ok) return json(meta, metaRes.status);

  const targets: string[] = [...new Set([meta.upload_url, ...(meta.upload_urls || [])].filter(Boolean))] as string[];
  const errors: string[] = [];
  for (const target of targets) {
    try {
      if (!target.startsWith('https://')) {
        errors.push('跳过非 https 图库地址');
        continue;
      }
      const fd = new FormData();
      fd.set(meta.kind_field || 'kind', kind);
      fd.set(meta.file_field || 'file', file, file.name);
      const r = await fetch(target, { method: 'POST', body: fd, headers: { 'User-Agent': UA } });
      const body: any = await r.json().catch(() => null);
      if (r.ok && body && body.url) return json(body);
      errors.push(new URL(target).host + ' 返回 HTTP ' + r.status);
    } catch (e: any) {
      errors.push(new URL(target).host + ' ' + String(e && e.message ? e.message : e));
    }
  }
  return fail(502, '所有图库都上传失败：' + errors.join('；'), 'upload_failed');
}

// 取成片：走 /v1/videos/{id}/content，带密钥拿到 302，再手动跟随跳转。
// 密钥只发给 autonimbus.xyz；跳到别的域名（对象存储）时不带密钥，也不接受非 https 的跳转。
async function openVideo(id: string, range: string | null): Promise<Response> {
  return followContent(new URL(BASE + '/v1/videos/' + id + '/content'), loadKey(),
    u => u.protocol === 'https:' && (u.hostname === 'autonimbus.xyz' || u.hostname.endsWith('.autonimbus.xyz')), range);
}

// 跟随成片地址的跳转。密钥只带给 trusted 返回 true 的地址，跳到对象存储时不带；非 https 直接拒绝。
async function followContent(start: URL, key: string, trusted: (u: URL) => boolean, range: string | null): Promise<Response> {
  let target = start;
  for (let hop = 0; hop < 5; hop++) {
    const headers: Record<string, string> = { 'User-Agent': UA };
    if (trusted(target)) headers.Authorization = 'Bearer ' + key;
    if (range) headers.Range = range;
    const res = await fetch(target, { headers, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel();
      if (!loc) throw new Error('成片地址的跳转缺少目标');
      const next = new URL(loc, target);
      if (next.protocol !== 'https:') throw new Error('成片跳转到了非 https 地址，已拒绝');
      target = next;
      continue;
    }
    return res;
  }
  throw new Error('成片地址跳转次数过多');
}

async function streamVideo(req: Request, id: string): Promise<Response> {
  if (!loadKey()) return noKey();
  const res = await openVideo(id, req.headers.get('range'));
  if (!res.ok && res.status !== 206) return fail(res.status, '下载成片失败：HTTP ' + res.status, 'download_failed');
  const headers = new Headers({ 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' });
  for (const name of ['content-length', 'content-range']) {
    const v = res.headers.get(name);
    if (v) headers.set(name, v);
  }
  return new Response(res.body, { status: res.status, headers });
}

type Saved = { path: string; bytes: number; existed: boolean };
const saving = new Map<string, Promise<Saved>>();
const watching = new Set<string>();

function fileFor(id: string): string {
  return join(OUTPUT_DIR, id + '.mp4');
}

// 已经落盘且非空就直接返回，不重复下载；同一任务同时来多个保存请求时共用一次下载。
function saveToDisk(id: string): Promise<Saved> {
  const running = saving.get(id);
  if (running) return running;
  const task = (async (): Promise<Saved> => {
    const file = fileFor(id);
    if (existsSync(file) && statSync(file).size > 0) return { path: file, bytes: statSync(file).size, existed: true };
    const res = await openVideo(id, null);
    if (!res.ok) throw new Error('下载成片失败：HTTP ' + res.status);
    const tmp = file + '.part';
    const bytes = await Bun.write(tmp, res);
    if (bytes <= 0) throw new Error('下载到的文件是空的');
    renameSync(tmp, file);
    try { await registerVideo(ROOT, OUTPUT_DIR, id); } catch (e: any) { console.log('登记成片指纹失败：' + (e && e.message ? e.message : e)); }
    return { path: file, bytes, existed: false };
  })().finally(() => saving.delete(id));
  saving.set(id, task);
  return task;
}

async function saveVideo(id: string): Promise<Response> {
  if (!loadKey()) return noKey();
  try {
    return json(await saveToDisk(id));
  } catch (e: any) {
    return fail(502, String(e && e.message ? e.message : e), 'download_failed');
  }
}

// 任务创建（或被页面查询到仍在生成）后由服务端盯着，出片就自动存到 output 目录，页面关掉也不影响。
function watchJob(id: string) {
  if (watching.has(id)) return;
  watching.add(id);
  (async () => {
    const deadline = Date.now() + 3 * 60 * 60 * 1000;
    let errors = 0;
    while (Date.now() < deadline) {
      await Bun.sleep(5000);
      try {
        const r = await fetch(BASE + '/v1/videos/' + id, { headers: authHeaders() });
        if (r.status === 401 || r.status === 404) return;
        const job: any = await r.json().catch(() => ({}));
        if (job.status === 'failed') { markOutcome(id, true); return; }
        if (job.status === 'succeeded') {
          markOutcome(id, false);
          for (let i = 0; i < 3; i++) {
            try {
              const s = await saveToDisk(id);
              console.log('已自动保存：' + s.path);
              return;
            } catch (e: any) {
              console.log('自动保存失败（第 ' + (i + 1) + ' 次）：' + (e && e.message ? e.message : e));
              await Bun.sleep(5000);
            }
          }
          return;
        }
      } catch {
        if (++errors > 30) return;
      }
    }
  })().finally(() => watching.delete(id));
}

// 补存与登记：上游成片缓存只留一天，任务列表最多返回 80 条，所以启动时和每 10 分钟扫一遍上游，成功但本地没有文件的补存，再给 output/ 里的成片登记指纹。
// 同一个任务连续失败 3 次就不再自动重试（多半是上游缓存已过期），在页面里手动点「保存到本机」仍可再试。
let syncing = false;
const syncFails = new Map<string, number>();
async function syncUpstream(): Promise<{ busy: boolean; listed: number; saved: number; registered: number; failed: string[] }> {
  const out = { busy: false, listed: 0, saved: 0, registered: 0, failed: [] as string[] };
  if (syncing) { out.busy = true; return out; }
  if (!loadKey()) return out;
  syncing = true;
  try {
    const res = await fetch(BASE + '/v1/videos?limit=100', { headers: authHeaders() });
    if (res.ok) {
      const r: any = await res.json().catch(() => ({}));
      const list: any[] = Array.isArray(r) ? r : (r.data || r.items || []);
      out.listed = list.length;
      for (const j of list) {
        // 上游列表里的失败任务也记进失败名单，补上这次改动之前、以及服务没盯到的失败。
        if (j && j.status === 'failed' && typeof j.id === 'string') markOutcome(j.id, true);
        if (!j || j.status !== 'succeeded' || typeof j.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(j.id)) continue;
        const had = existsSync(fileFor(j.id)) && statSync(fileFor(j.id)).size > 0;
        if (!had && (syncFails.get(j.id) || 0) >= 3) continue;
        try {
          await saveToDisk(j.id);
          if (!had) out.saved++;
          syncFails.delete(j.id);
        } catch (e: any) {
          syncFails.set(j.id, (syncFails.get(j.id) || 0) + 1);
          out.failed.push(j.id + '：' + String(e && e.message ? e.message : e));
          continue;
        }
        const created = Number(j.created_at);
        try { await registerVideo(ROOT, OUTPUT_DIR, j.id, { createdAt: created > 0 ? created * 1000 : undefined, status: 'succeeded', seconds: j.seconds != null ? String(j.seconds) : undefined, size: j.size != null ? String(j.size) : undefined }); } catch {}
      }
    } else {
      await res.body?.cancel();
    }
    out.registered = await registerAll(ROOT, OUTPUT_DIR);
  } catch (e: any) {
    console.log('同步上游任务失败：' + String(e && e.message ? e.message : e));
  } finally {
    syncing = false;
  }
  return out;
}
function logSync(r: { saved: number; registered: number; failed: string[] }) {
  if (r.saved || r.registered || r.failed.length) console.log('同步上游：补存 ' + r.saved + ' 个，登记指纹 ' + r.registered + ' 个，失败 ' + r.failed.length + ' 个');
}

function listSaved(): string[] {
  try {
    return readdirSync(OUTPUT_DIR).filter(f => f.endsWith('.mp4')).map(f => f.slice(0, -4));
  } catch {
    return [];
  }
}

// 在资源管理器里打开输出目录；带任务 id 且文件已存在时直接选中该文件。
// 带 dir（相对项目根、不许 ..）就打开那个目录；带 bgm 则只选中配乐库中的音频文件。
function openFolder(body: any): Response {
  const id = body && typeof body.id === 'string' ? body.id : '';
  let file = /^[A-Za-z0-9_-]+$/.test(id) ? fileFor(id) : '';
  let select = !!file && existsSync(file);
  let target = OUTPUT_DIR;
  const rel = body && typeof body.dir === 'string' ? body.dir.replace(/\\/g, '/').replace(/^\/+/, '') : '';
  if (body && Object.prototype.hasOwnProperty.call(body, 'bgm')) {
    if (typeof body.bgm !== 'string' || !bgmNameOk(body.bgm)) return fail(400, '先选择有效的配乐文件', 'bad_name');
    file = join(FX_BGM_DIR, body.bgm);
    try {
      if (!statSync(file).isFile()) return fail(404, '配乐文件不存在，请刷新配乐列表后重选', 'not_found');
    } catch {
      return fail(404, '配乐文件不存在，请刷新配乐列表后重选', 'not_found');
    }
    target = FX_BGM_DIR;
    select = true;
  } else if (rel && !rel.includes('..')) {
    const p = join(ROOT, rel);
    const norm = p.replace(/\\/g, '/');
    const rootNorm = ROOT.replace(/\\/g, '/');
    if ((norm === rootNorm || norm.startsWith(rootNorm + '/')) && existsSync(p)) target = p;
  }
  let cmd: string[];
  // Explorer 的 /select, 和文件路径必须是同一个参数，否则可能只打开目录、不选中文件。
  if (process.platform === 'win32') cmd = select ? ['explorer.exe', '/n,', '/select,' + file] : ['explorer.exe', '/n,', target];
  else if (process.platform === 'darwin') cmd = select ? ['open', '-R', file] : ['open', target];
  else cmd = ['xdg-open', target];
  try {
    // This user-requested Explorer window must be visible; only background media tools are hidden.
    Bun.spawn(cmd, { stdout: 'ignore', stderr: 'ignore', stdin: 'ignore', windowsHide: false });
  } catch (e: any) {
    return fail(500, '打开文件夹失败：' + String(e && e.message ? e.message : e), 'open_failed');
  }
  return json({ opened: select ? file : target, selected: select });
}

// 成片后期（scripts/post_fx.py）：页面「6. 成片文字钩子」里的两个按钮调这里，不用再去命令行敲。
// preview 只抽一帧带钩子文字的效果图，不改任何成片；apply 才真改，脚本自己会先把原片备份到 output_orig/。
// 只跑本机 python 子进程、只读写本机文件，不发往外部；python 不在 PATH 时用环境变量 PYTHON 指定绝对路径。
const FX_SCRIPT = join(ROOT, 'scripts', 'post_fx.py');
const FX_HOOKS = join(ROOT, 'scripts', 'fx', 'hooks.json');
const FX_PRESETS = join(ROOT, 'scripts', 'fx', 'presets.json');
const FX_PREVIEW_DIR = join(ROOT, 'output_orig', 'preview');
// 页面上传的配乐只放这里。hooks.json 里的 bgm 字段只存文件名，脚本按这个目录去找，
// 所以文件名里不能有斜杠，否则脚本会去别的目录找。
const FX_BGM_DIR = join(ROOT, 'scripts', 'fx', 'bgm');
// 配音（口播）文件：页面上用 ElevenLabs 合成的 mp3、你自己在官网生成后上传的口播，都放这里。
// hooks.json 的 voice 只存文件名，post_fx.py 用 --voice-dir 来这个目录找；文件名同样不许带路径。
const FX_VOICE_DIR = join(ROOT, 'scripts', 'fx', 'voice');
// 扩展名和 post_fx.py 的 AUDIO_EXT 一致。按扩展名认，不按浏览器给的 MIME：Windows 上 m4a、flac 常常给空类型。
const BGM_TYPES: Record<string, string> = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.flac': 'audio/flac' };
// 允许中文名（配乐常用中文命名），但不许斜杠、冒号、开头的点和 ..，名字就出不了这个目录。
const BGM_NAME_RE = /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,119}$/u;
const bgmExt = (n: string) => { const i = n.lastIndexOf('.'); return i > 0 ? n.slice(i).toLowerCase() : ''; };
const bgmNameOk = (n: string) => BGM_NAME_RE.test(n) && !n.includes('..') && !!BGM_TYPES[bgmExt(n)];

// 只认这次跑完之后新写出的预览图，避免把上一次留下的图当成这一次的结果。
function freshPreviews(since: number): string[] {
  if (!existsSync(FX_PREVIEW_DIR)) return [];
  return readdirSync(FX_PREVIEW_DIR)
    .filter(f => f.endsWith('.jpg'))
    .map(f => ({ f, at: statSync(join(FX_PREVIEW_DIR, f)).mtimeMs }))
    .filter(x => x.at >= since - 1000)
    .sort((a, b) => a.f.localeCompare(b.f))
    .map(x => x.f);
}

function fxPresetsList(): Response {
  if (!existsSync(FX_PRESETS)) return json({ file: 'scripts/fx/presets.json', presets: [] });
  try {
    const raw = JSON.parse(readFileSync(FX_PRESETS, 'utf8').replace(/^\uFEFF/, ''));
    const list = Array.isArray(raw && raw.presets) ? raw.presets : [];
    const presets = list
      .filter((p: any) => p && typeof p === 'object' && typeof p.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(p.id))
      .map((p: any) => {
        const bgm = typeof p.bgm === 'string' ? p.bgm.trim() : '';
        return {
          ...p,
          bgm,
          bgmExists: !!(bgm && bgmNameOk(bgm) && existsSync(join(FX_BGM_DIR, bgm))),
        };
      });
    return json({ file: 'scripts/fx/presets.json', presets });
  } catch {
    return fail(500, '后期预设配置 scripts/fx/presets.json 无法读取', 'bad_presets_file');
  }
}

async function fxRun(preview: boolean, vol: number, ids: string[] = [], force = false, preset = '', bgmDuck = false): Promise<Response> {
  if (!existsSync(FX_SCRIPT)) return fail(500, '找不到 scripts/post_fx.py', 'no_script');
  if (!existsSync(FX_HOOKS)) return fail(400, '还没有 scripts/fx/hooks.json，先在页面上生成并保存钩子', 'no_hooks');
  const py = process.env.PYTHON || 'python';
  // --only-assigned：只给 hooks.json 里写了 bgm 的成片加配乐，没写的不动音轨。
  // 预览图只看文字位置，配乐混不进图里，所以预览仍不带配乐，省掉每条都解码一遍音频。
  if (!preview) mkdirSync(FX_BGM_DIR, { recursive: true });
  const args = [py, '-B', FX_SCRIPT, 'run', '--hooks', FX_HOOKS, '--voice-dir', FX_VOICE_DIR,
    ...(ids.length ? ['--only', ids.join(',')] : []),
    ...(preset && /^[A-Za-z0-9_-]{1,64}$/.test(preset) ? ['--preset', preset] : []),
    // --force 只对真叠加有意义：output_orig/done.json 里记过的条目默认跳过，改了配音/配乐想重做要显式传。
    // 重做仍以 output_orig 里的备份原片为输入，不会叠两层。
    ...(preview ? ['--no-bgm', '--preview'] : ['--bgm', FX_BGM_DIR, '--only-assigned', '--bgm-volume', String(vol), ...(bgmDuck ? ['--bgm-duck'] : []), '--yes', ...(force ? ['--force'] : [])])];
  const since = Date.now();
  try {
    // Python 在 Windows 上默认按控制台代码页（这里是 GBK）写 stdout，中文到页面就成了乱码；强制它用 UTF-8。
    const env = { ...(process.env as Record<string, string>), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
    const proc = Bun.spawn(args, { cwd: ROOT, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    let text = (out + err).trim();
    // 退出码非 0 却一个字都没输出：python 根本没跑起来（进程创建被拒 / 解释器不在 PATH）。
    // 记录预演失败原因，方便调用方区分错误与空输出。
    if (code !== 0 && !text) {
      text = 'python 没能启动（' + py + '，退出码 ' + code + '）。'
        + (code === 5 ? '退出码 5 是 Windows 的“拒绝访问”：这个服务进程是上一轮由别的程序（含 AI 助手的命令行）拉起来的，会话结束就没权限再创建子进程了。' : '')
        + '关掉视频工作台的命令行窗口，自己双击 start.bat 重新启动，再刷新页面重试；'
        + '本机没装 python 的话，用环境变量 PYTHON 指向 python.exe 的绝对路径。';
    }
    return json({ ok: code === 0, code, log: text, previews: preview ? freshPreviews(since) : [] });
  } catch (e: any) {
    return fail(500, '跑不了 post_fx.py：' + String(e && e.message ? e.message : e) + '（本机要装 python，或用环境变量 PYTHON 指定路径）', 'fx_failed');
  }
}

// 钩子文件里每条成片的真实时长，以及已经存下来的钩子时长：页面画轨道条要按真实时长换算比例。
async function fxDurations(): Promise<Response> {
  let hooks: Record<string, any> = {};
  try { hooks = JSON.parse(readFileSync(FX_HOOKS, 'utf8')); } catch { hooks = {}; }
  const items: any[] = [];
  for (const id of Object.keys(hooks).filter(k => !k.startsWith('_'))) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
    const f = join(OUTPUT_DIR, id + '.mp4');
    if (!existsSync(f)) { items.push({ id, exists: false, dur: 0, hook: hooks[id] }); continue; }
    const dur = await audioSecs(f);
    items.push({ id, exists: true, dur, hook: hooks[id] });
  }
  return json({ items });
}

// 配乐库：页面上传的音频存进 scripts/fx/bgm/，列表给每条成片的配乐下拉用，单个文件给页面试听。
// 删除走 fxAudioDelete：有成片还在用它时必须带 force=1，页面会先确认。
// 文件名过 bgmNameOk，删不到目录外。
function fxBgmList(): Response {
  if (!existsSync(FX_BGM_DIR)) return json({ dir: 'scripts/fx/bgm', files: [] });
  const files = readdirSync(FX_BGM_DIR)
    .filter(bgmNameOk)
    .map(name => { const s = statSync(join(FX_BGM_DIR, name)); return { name, size: s.size, at: s.mtimeMs }; })
    .filter(x => x.size > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
  return json({ dir: 'scripts/fx/bgm', files });
}

async function fxBgmUpload(req: Request): Promise<Response> {
  const form = await req.formData().catch(() => null);
  const file = form && form.get('file');
  if (!(file instanceof File)) return fail(400, '缺少音频文件', 'invalid_bgm');
  const ext = bgmExt(file.name || '');
  if (!BGM_TYPES[ext]) return fail(400, '只收 ' + Object.keys(BGM_TYPES).join('、') + ' 格式的音频：' + String(file.name || '').slice(0, 60), 'invalid_bgm');
  if (!file.size) return fail(400, '文件是空的', 'invalid_bgm');
  if (file.size > 30 * 1024 * 1024) return fail(400, '单个配乐不能超过 30MB', 'invalid_bgm');
  // 文件名里的空格和符号换成下划线；同名不覆盖，后面加 _2、_3，已经分配给成片的那一首不会被悄悄换掉。
  const stem = (file.name.slice(0, file.name.length - ext.length) || 'bgm').replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^[_-]+/, '').slice(0, 80) || 'bgm';
  mkdirSync(FX_BGM_DIR, { recursive: true });
  let name = stem + ext;
  for (let n = 2; existsSync(join(FX_BGM_DIR, name)); n++) name = stem + '_' + n + ext;
  if (!bgmNameOk(name)) return fail(400, '文件名处理后还是不能用：' + name.slice(0, 60), 'invalid_bgm');
  const tmp = join(FX_BGM_DIR, '.' + name + '.part');
  writeFileSync(tmp, new Uint8Array(await file.arrayBuffer()));
  renameSync(tmp, join(FX_BGM_DIR, name));
  return json({ ok: true, name, size: file.size, renamed: name !== file.name });
}

function fxBgmFile(name: string): Response {
  if (!bgmNameOk(name)) return fail(400, '配乐文件名不对', 'bad_name');
  const f = join(FX_BGM_DIR, name);
  if (!existsSync(f)) return fail(404, '配乐不存在', 'not_found');
  return new Response(Bun.file(f), { headers: { 'Content-Type': BGM_TYPES[bgmExt(name)] } });
}

// 配音库：和配乐同一套做法 —— 页面上传的手传口播存 scripts/fx/voice/，列表给每条的
// 「配音文件」下拉用，单个文件给试听，DELETE 删文件（有引用要带 force=1，见 fxAudioDelete）。
// 时长在这里一起读出来，页面选上就能把 voiceSecs 填对，不用手量。
// Audio/video duration probes share results and concurrent reads; edited files invalidate the cache.
const MEDIA_DUR_CACHE = new Map<string, { signature: string; dur: number }>();
const MEDIA_DUR_PENDING = new Map<string, Promise<number>>();
async function audioSecs(f: string): Promise<number> {
  let signature: string;
  const fp = process.env.FFPROBE || 'ffprobe';
  try { const st = statSync(f); signature = fp + '|' + st.size + '|' + st.mtimeMs; } catch { return 0; }
  const cached = MEDIA_DUR_CACHE.get(f);
  if (cached?.signature === signature) return cached.dur;
  const key = f + '|' + signature;
  const pending = MEDIA_DUR_PENDING.get(key);
  if (pending) return pending;
  const read = (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const proc = Bun.spawn([fp, '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', f], { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore', windowsHide: true });
      timer = setTimeout(() => { try { proc.kill(); } catch {} }, 15000);
      const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      const dur = Number(text.trim());
      if (code !== 0 || !Number.isFinite(dur) || dur <= 0) return 0;
      MEDIA_DUR_CACHE.set(f, { signature, dur });
      if (MEDIA_DUR_CACHE.size > 2000) MEDIA_DUR_CACHE.delete(MEDIA_DUR_CACHE.keys().next().value!);
      return dur;
    } catch { return 0; }
    finally { if (timer) clearTimeout(timer); }
  })();
  MEDIA_DUR_PENDING.set(key, read);
  try { return await read; } finally { if (MEDIA_DUR_PENDING.get(key) === read) MEDIA_DUR_PENDING.delete(key); }
}
async function voiceSecsOf(name: string, _at: number): Promise<number> {
  return audioSecs(join(FX_VOICE_DIR, name));
}
// 名录按修改时间倒序，最多列 200 个：配音目录用久了会堆几十个，全量 ffprobe 太慢。
async function fxVoiceList(): Promise<Response> {
  if (!existsSync(FX_VOICE_DIR)) return json({ dir: 'scripts/fx/voice', files: [] });
  const rows = readdirSync(FX_VOICE_DIR)
    .filter(bgmNameOk)
    .map(name => { const s = statSync(join(FX_VOICE_DIR, name)); return { name, size: s.size, at: s.mtimeMs }; })
    .filter(x => x.size > 0)
    .sort((a, b) => b.at - a.at)
    .slice(0, 200);
  const files = [];
  for (const r of rows) files.push({ ...r, dur: await voiceSecsOf(r.name, r.at) });
  return json({ dir: 'scripts/fx/voice', files });
}
async function fxVoiceUpload(req: Request): Promise<Response> {
  const form = await req.formData().catch(() => null);
  const file = form && form.get('file');
  if (!(file instanceof File)) return fail(400, '缺少音频文件', 'invalid_voice');
  const ext = bgmExt(file.name || '');
  if (!BGM_TYPES[ext]) return fail(400, '只收 ' + Object.keys(BGM_TYPES).join('、') + ' 格式的音频：' + String(file.name || '').slice(0, 60), 'invalid_voice');
  if (!file.size) return fail(400, '文件是空的', 'invalid_voice');
  if (file.size > 30 * 1024 * 1024) return fail(400, '单个配音不能超过 30MB', 'invalid_voice');
  // 和配乐一样：空格和符号换下划线，同名不覆盖，后面加 _2、_3，已经分配给成片的那个文件不会被悄悄换掉。
  const stem = (file.name.slice(0, file.name.length - ext.length) || 'voice').replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^[_-]+/, '').slice(0, 80) || 'voice';
  mkdirSync(FX_VOICE_DIR, { recursive: true });
  let name = stem + ext;
  for (let n = 2; existsSync(join(FX_VOICE_DIR, name)); n++) name = stem + '_' + n + ext;
  if (!bgmNameOk(name)) return fail(400, '文件名处理后还是不能用：' + name.slice(0, 60), 'invalid_voice');
  const tmp = join(FX_VOICE_DIR, '.' + name + '.part');
  writeFileSync(tmp, new Uint8Array(await file.arrayBuffer()));
  renameSync(tmp, join(FX_VOICE_DIR, name));
  const st = statSync(join(FX_VOICE_DIR, name));
  const dur = await voiceSecsOf(name, st.mtimeMs);
  return json({ ok: true, name, size: file.size, dur, renamed: name !== file.name });
}
function fxVoiceFile(name: string): Response {
  if (!bgmNameOk(name)) return fail(400, '配音文件名不对', 'bad_name');
  const f = join(FX_VOICE_DIR, name);
  if (!existsSync(f)) return fail(404, '配音不存在', 'not_found');
  return new Response(Bun.file(f), { headers: { 'Content-Type': BGM_TYPES[bgmExt(name)] } });
}
// 删音频：配乐和配音都能在页面上删。文件可能还被成片记着，所以先数 hooks.json
// 里的引用：有引用时不带 force=1 直接 409，页面拿这个数做二次确认（页面查询串里带 force）。
// 只删这个目录下的文件，名字过 bgmNameOk，出不了目录。
function fxAudioDelete(dir: string, name: string, kind: 'bgm' | 'voice', force: boolean): Response {
  if (!bgmNameOk(name)) return fail(400, '文件名不对', 'bad_name');
  const f = join(dir, name);
  if (!existsSync(f)) return fail(404, '文件已经不在了（可能刚被删过）', 'not_found');
  let used = 0;
  try {
    const d = JSON.parse(readFileSync(FX_HOOKS, 'utf8'));
    for (const k of Object.keys(d)) {
      if (k.startsWith('_')) continue;
      const h = d[k];
      if (h && typeof h === 'object' && h[kind] === name) used++;
    }
  } catch {}
  if (used > 0 && !force) {
    return json({ error: { message: (kind === 'bgm' ? '还有 ' + used + ' 条成片在用这首配乐' : '还有 ' + used + ' 条成片在用这条配音'), code: 'in_use' }, used, name }, 409);
  }
  try { unlinkSync(f); } catch (e: any) { return fail(500, '删不掉：' + String(e && e.message ? e.message : e), 'delete_failed'); }
  if (kind === 'voice') VOX_DUR_CACHE.delete(name);
  return json({ ok: true, name, used });
}

// ---- 音乐库：页面「配乐」区直接用关键词搜 TikTok 曲库，试听、入库到 scripts/fx/bgm/ ----
// TikTok 官方没有对外的音乐搜索接口，能搜的只有灵途转发的三处：
//   shop     /v1/creator/tiktokshop/searchMusic      某个 TikTok Shop 达人账号可用的音乐（必须给关键词）
//   fav      /v1/creator/tiktokshop/music/favorites  灵途自建的音乐收藏（标题模糊搜，可不填）
//   trending /v1/creator/tiktokBusiness/trendingMusic TikTok 商用音乐库热门榜（按国家和曲风，不用关键词）
// 搜索结果里的播放地址是 TikTok CDN 的临时快照（约 6 小时），下载要能连上 tiktokcdn：
// 先直连（开了 TUN/全局代理时直连就通），失败再探本机常见代理端口，或用环境变量 TIKTOK_PROXY 指定。
const LT_BASE = 'https://api.ailingtu.com';
// 试听缓存放在配乐目录下面，用点号开头，bgmNameOk 不会把它当配乐列出来。
const BGM_CACHE_DIR = join(FX_BGM_DIR, '.cache');
// 记「哪首 TikTok 音乐已经入过库」，重复点「入库」不会下第二份。
const BGM_INDEX = join(FX_BGM_DIR, '.imported.json');
const TT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
// 只从 TikTok 自家 CDN 取音频：页面传什么地址都出不了这个白名单。
const TT_HOST_OK = (h: string) => /(^|\.)tiktokcdn(-[a-z]+)?\.com$/i.test(h) || /(^|\.)tiktokv\.(us|com)$/i.test(h);
const TT_PROXY_PORTS = [10809, 7890, 7897, 1080, 7891, 2080, 7899, 8080];

function ltKey(): string {
  if (process.env.LINGTU_API_KEY) return process.env.LINGTU_API_KEY.trim();
  try { return String(JSON.parse(readFileSync(join(ROOT, 'lingtu.json'), 'utf8')).api_key || '').trim(); } catch { return ''; }
}

type LtOk = { ok: true; data: any };
type LtErr = { ok: false; res: Response };
// 只发 GET：搜索和榜单都不可能触发发布。
async function ltGetJson(path: string, query: Record<string, string | number | undefined> = {}): Promise<LtOk | LtErr> {
  const key = ltKey();
  if (!key) return { ok: false, res: fail(400, '还没有配置灵途 API Key，请先在「自动发布」页保存密钥', 'no_lingtu_key') };
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') qs.set(k, String(v));
  let r: Response;
  try {
    r = await fetch(LT_BASE + path + (qs.toString() ? '?' + qs.toString() : ''), { headers: { 'x-api-key': key, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  } catch (e: any) {
    return { ok: false, res: fail(502, '连接灵途失败：' + String(e && e.message ? e.message : e), 'lingtu_unreachable') };
  }
  const text = await r.text();
  let d: any = null;
  try { d = JSON.parse(text); } catch {}
  if (!r.ok) return { ok: false, res: fail(r.status, '灵途返回 HTTP ' + r.status + (d && d.message ? '：' + d.message : ''), 'lingtu_http_' + r.status) };
  if (!d || d.code !== 0) return { ok: false, res: fail(502, '灵途业务失败：code=' + (d ? d.code : '?') + ' ' + (d && d.message ? d.message : '响应不是合法 JSON'), 'lingtu_biz_error') };
  return { ok: true, data: d.data || {} };
}

// 搜音乐要一个达人账号 id：达人库用 TikTok Shop 账号，商用榜用 Business 账号。列表缓存 5 分钟省请求。
const ltAccCache = new Map<string, { at: number; accounts: any[] }>();
async function ltAccounts(channel: 'shop' | 'business'): Promise<any[] | Response> {
  const cached = ltAccCache.get(channel);
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.accounts;
  const accounts: any[] = [];
  const authSource = channel === 'shop' ? 'TIKTOK_SHOP_CREATOR' : 'TIKTOK_BUSINESS_ACCOUNT_API';
  for (let pageNumber = 1; pageNumber <= 1000; pageNumber++) {
    const r = await ltGetJson('/v1/creatorAccount/pageList', { pageSize: 200, pageNumber, valid: 'true', authSource });
    if (!r.ok) return r.res;
    const page = Array.isArray(r.data) ? r.data : r.data?.list || r.data?.records;
    if (!Array.isArray(page)) return fail(502, '读取音乐账号列表失败', 'bad_account_page');
    accounts.push(...page);
    const total = Number(r.data?.total);
    if (!page.length || (total > 0 ? accounts.length >= total : page.length < 200)) break;
  }
  ltAccCache.set(channel, { at: Date.now(), accounts });
  return accounts;
}

function readBgmIndex(): Record<string, string> {
  try { return JSON.parse(readFileSync(BGM_INDEX, 'utf8')) || {}; } catch { return {}; }
}
function writeBgmIndex(v: Record<string, string>) {
  try { mkdirSync(FX_BGM_DIR, { recursive: true }); writeFileSync(BGM_INDEX, JSON.stringify(v, null, 1)); } catch {}
}
// 已经入过库、且文件还在，才算「已在库」：文件被手动删掉后还能重新下一次。
const bgmInLib = (id: string) => {
  const idx = readBgmIndex();
  return !!(idx[id] && existsSync(join(FX_BGM_DIR, idx[id])));
};

// 代理选择：结果缓存起来，别每次下载都探一遍端口。
let ttRoute: string | undefined; // '' = 直连，其它 = 代理地址
async function pickTtProxy(): Promise<string> {
  if (ttRoute !== undefined) return ttRoute;
  const env = String(process.env.TIKTOK_PROXY || '').trim();
  if (env) { ttRoute = env; return ttRoute; }
  try {
    const r = await fetch('https://www.tiktok.com/favicon.ico', { signal: AbortSignal.timeout(6000) });
    if (r.status < 500) { ttRoute = ''; return ''; }
  } catch {}
  for (const p of TT_PROXY_PORTS) {
    const proxy = 'http://127.0.0.1:' + p;
    try {
      const r = await fetch('https://www.tiktok.com/favicon.ico', { proxy, signal: AbortSignal.timeout(4000) } as any);
      if (r.status < 500) { ttRoute = proxy; return proxy; }
    } catch {}
  }
  ttRoute = '';
  return '';
}

async function ttFetch(url: string, timeoutMs = 60000): Promise<Response> {
  const proxy = await pickTtProxy();
  const opt: any = { headers: { 'User-Agent': TT_UA, Referer: 'https://www.tiktok.com/', Accept: '*/*' }, signal: AbortSignal.timeout(timeoutMs) };
  if (proxy) opt.proxy = proxy;
  return fetch(url, opt);
}

// 按文件头认格式，不信 CDN 给的 content-type（同一首有时给 audio/mpeg，有时给 audio/mp4）。
function sniffAudioExt(b: Uint8Array): string {
  if (b.length > 12) {
    if ((b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) || (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0)) return '.mp3';
    if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return '.m4a';
  }
  return '.m4a';
}

async function ttAudio(u: string): Promise<{ buf: Uint8Array; ext: string }> {
  let host = '';
  try { host = new URL(u).hostname; } catch { throw new Error('播放地址不是合法 URL'); }
  if (!TT_HOST_OK(host)) throw new Error('只允许取 TikTok 自家 CDN 的音频（' + host + '）');
  const r = await ttFetch(u, 90000);
  if (!r.ok) throw new Error('TikTok CDN 返回 HTTP ' + r.status);
  const cap = 30 * 1024 * 1024;
  if (Number(r.headers.get('content-length') || 0) > cap) throw new Error('这首超过 30MB');
  const buf = new Uint8Array(await r.arrayBuffer());
  if (!buf.length) throw new Error('下载到 0 字节');
  if (buf.length > cap) throw new Error('这首超过 30MB');
  return { buf, ext: sniffAudioExt(buf) };
}

const ttHint = (e: any) => String(e && e.message ? e.message : e) + '。本机要能连上 TikTok 的 CDN（tiktokcdn）才行：把代理开起来再试，或手动下载后用「上传配乐」。';

function pruneBgmCache() {
  try {
    const files = readdirSync(BGM_CACHE_DIR).filter(n => !n.startsWith('.')).map(n => ({ n, at: statSync(join(BGM_CACHE_DIR, n)).mtimeMs })).sort((a, b) => b.at - a.at);
    for (const f of files.slice(40)) unlinkSync(join(BGM_CACHE_DIR, f.n));
  } catch {}
}

async function fxMusicSearch(url: URL): Promise<Response> {
  const source = (url.searchParams.get('source') || 'shop').toLowerCase();
  const kw = (url.searchParams.get('kw') || '').trim().slice(0, 80);
  const market = MarketCatalog.get(url.searchParams.get('market'));
  if (url.searchParams.has('market') && !market) return fail(400, '请先选择本批国家', 'bad_market');
  const region = market ? (market.key === 'uk' ? 'GB' : market.key.toUpperCase()) : (url.searchParams.get('region') || 'US').toUpperCase();
  if (!/^[A-Z]{2}$/.test(region)) return fail(400, '国家代码要是两位字母，如 US', 'bad_region');
  const page = Math.max(1, Math.min(50, Number(url.searchParams.get('page')) || 1));
  const idx = readBgmIndex();
  const imported = (id: string) => !!(idx[id] && existsSync(join(FX_BGM_DIR, idx[id])));

  if (source === 'fav') {
    const r = await ltGetJson('/v1/creator/tiktokshop/music/favorites', { pageNumber: page, pageSize: 30, title: kw || undefined });
    if (!r.ok) return r.res;
    const list = Array.isArray(r.data.list) ? r.data.list : [];
    const items = list.map((m: any) => {
      const id = String(m.id || '');
      return { id, title: String(m.title || ''), author: String(m.author || ''), duration: Number(m.duration) || 0, cover: String(m.coverUrl || ''), play: String(m.playUrl || ''), imported: imported(id) };
    }).filter((m: any) => m.id);
    return json({ source, items, hasMore: list.length >= 30, next: { page: page + 1 }, region });
  }

  const channel = source === 'trending' ? 'business' : 'shop';
  if (channel === 'shop' && !kw) return fail(400, 'TikTok Shop 音乐要填关键词才能搜，比如 phonk、summer、trap', 'no_keyword');
  const accounts = await ltAccounts(channel);
  if (accounts instanceof Response) return accounts;
  const want = url.searchParams.get('acc');
  const acc = accounts.find(a => {
    const info = AccountMarket.analyzeAcct(a, channel);
    return (!want || String(a.id) === want) && (!market || (info.country === market.name && info.channel === channel));
  });
  if (!acc) return fail(400, (market?.name || '当前条件下') + '没有可用的' + (channel === 'business' ? ' Business 账号' : '带货达人账号'), channel === 'business' ? 'no_business_account' : 'no_shop_account');
  if (source === 'trending') {
    const genre = String(url.searchParams.get('genre') || 'ALL').toUpperCase().replace(/[^A-Z_]/g, '') || 'ALL';
    const r = await ltGetJson('/v1/creator/tiktokBusiness/trendingMusic', { id: acc.id, genre, countryCode: region, dateRange: '7DAY' });
    if (!r.ok) return r.res;
    const list = Array.isArray(r.data.music) ? r.data.music : [];
    // 商用榜只给榜单，不翻页；musicSoundId 就是发布时要传的 song_clip_id。
    const items = list.map((m: any) => {
      const id = String(m.musicSoundId || '');
      return { id, title: String(m.name || ''), author: String(m.artist || ''), duration: Number(m.duration) || 0, cover: String(m.coverUrl || ''), play: String(m.previewUrl || ''), genres: Array.isArray(m.genres) ? m.genres : [], imported: imported(id) };
    }).filter((m: any) => m.id);
    return json({ source, items, hasMore: false, region, account: { id: acc.id, username: String(acc.username || '') } });
  }

  // 默认：TikTok Shop 达人音乐（必须有关键词）
  const lang = (market?.languageCode || MarketCatalog.get(region === 'GB' ? 'uk' : region.toLowerCase())?.languageCode || region.toLowerCase()) + '-' + region;
  // 翻页要带首次返回的 searchId + nextPageToken，两个都是原样带回来的。
  const token = String(url.searchParams.get('token') || '');
  const searchId = String(url.searchParams.get('searchId') || '');
  const r = await ltGetJson('/v1/creator/tiktokshop/searchMusic', {
    id: acc.id, keyword: kw, pageSize: 30, region, language: lang,
    pageToken: token || undefined, searchId: searchId || undefined,
  });
  if (!r.ok) return r.res;
  const list = Array.isArray(r.data.music) ? r.data.music : [];
  const cover = (m: any) => String((m && m.coverThumb && m.coverThumb.urlList && m.coverThumb.urlList[0]) || '');
  const play = (m: any) => String((m && m.playUrl && m.playUrl.urlList && m.playUrl.urlList[0]) || '');
  const items = list.map((m: any) => {
    const id = String(m.id || '');
    return { id, title: String(m.title || ''), author: String(m.author || ''), duration: Number(m.duration) || 0, cover: cover(m), play: play(m), imported: imported(id) };
  }).filter((m: any) => m.id);
  return json({
    source, items, region,
    hasMore: !!r.data.hasMore,
    next: { token: String(r.data.nextPageToken || ''), searchId: String(r.data.searchId || '') },
    account: { id: acc.id, username: String(acc.username || '') },
  });
}

// 试听：浏览器直接放 TikTok 的地址会被 CORS 和网络挡掉，所以由本机代下再放；
// 同一个 id 只下一次，缓存在 scripts/fx/bgm/.cache/（最多留 40 首）。
async function fxMusicPreview(url: URL): Promise<Response> {
  const id = (url.searchParams.get('id') || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  const u = url.searchParams.get('u') || '';
  if (!id) return fail(400, '缺少音乐 id', 'bad_id');
  let f = '';
  if (existsSync(BGM_CACHE_DIR)) {
    const hit = readdirSync(BGM_CACHE_DIR).find(n => n.startsWith(id + '.'));
    if (hit) f = join(BGM_CACHE_DIR, hit);
  }
  if (!f) {
    if (!u) return fail(400, '缺少播放地址', 'no_url');
    try {
      const { buf, ext } = await ttAudio(u);
      mkdirSync(BGM_CACHE_DIR, { recursive: true });
      const tmp = join(BGM_CACHE_DIR, '.' + id + ext + '.part');
      writeFileSync(tmp, buf);
      renameSync(tmp, join(BGM_CACHE_DIR, id + ext));
      f = join(BGM_CACHE_DIR, id + ext);
      pruneBgmCache();
    } catch (e: any) {
      ttRoute = undefined; // 这次可能只是代理没开，下次重新探一遍
      return fail(502, '试听没取到音频：' + ttHint(e), 'tt_download_failed');
    }
  }
  return new Response(Bun.file(f), { headers: { 'Content-Type': BGM_TYPES[bgmExt(f)] || 'audio/mp4', 'Cache-Control': 'no-store' } });
}

// 入库：下载到 scripts/fx/bgm/，之后和手传的配乐完全一样（下拉里选、叠加时混音）。
async function fxMusicImport(req: Request): Promise<Response> {
  let b: any = null;
  try { b = await req.json(); } catch {}
  if (!b || typeof b !== 'object') return fail(400, '请求体不是 JSON', 'bad_body');
  const id = String(b.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  if (!id) return fail(400, '缺少音乐 id', 'bad_id');
  const idx = readBgmIndex();
  if (idx[id] && existsSync(join(FX_BGM_DIR, idx[id]))) return json({ ok: true, name: idx[id], existed: true });
  const u = String(b.url || '');
  if (!u) return fail(400, '缺少播放地址', 'no_url');
  let got: { buf: Uint8Array; ext: string };
  try {
    got = await ttAudio(u);
  } catch (e: any) {
    ttRoute = undefined;
    return fail(502, '下载失败：' + ttHint(e), 'tt_download_failed');
  }
  // 文件名：歌名 + id 后 6 位，撞名加 _2；中文名保留，符号换成下划线。
  const title = String(b.title || '').trim() || 'tiktok';
  const stem = title.replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^[_-]+|_+$/g, '').replace(/_+/g, '_').slice(0, 60) || 'tiktok';
  const tail = String(id).slice(-6);
  mkdirSync(FX_BGM_DIR, { recursive: true });
  let name = stem + '-' + tail + got.ext;
  for (let n = 2; existsSync(join(FX_BGM_DIR, name)); n++) name = stem + '-' + tail + '_' + n + got.ext;
  if (!bgmNameOk(name)) return fail(400, '文件名处理后还是不能用：' + name.slice(0, 60), 'invalid_bgm');
  const tmp = join(FX_BGM_DIR, '.' + name + '.part');
  writeFileSync(tmp, got.buf);
  renameSync(tmp, join(FX_BGM_DIR, name));
  idx[id] = name;
  writeBgmIndex(idx);
  return json({ ok: true, name, size: got.buf.length, existed: false, title, author: String(b.author || '') });
}

// 提示词库与参考素材：读本机 Seedance25_*.md 和按产品预置的素材，不发往外部；只有 POST /api/assets/save（提示词制作页导出时存素材组）、POST /api/assets/code（给素材组补提示词编号，只改 pub/asset_sets.json）和 POST /api/prompts/save（存提示词到提示词库并绑定素材组，写 PROMPT_DIR 下的 md、outputs 和 pub/prompt_assets.json）会写盘，写进 PROMPT_DIR/outputs 和 pub/asset_sets.json。
// Keep the production library override; default to this project's library.
const PROMPT_DIR = process.env.PROMPT_DIR || join(ROOT, 'library');
// 按产品分组：键是提示词文件名里的产品名（Seedance25_<产品>_*.md）。顺序就是 @Image 1–8 的上传顺序，第 7、8 张可选。
const ASSET_SETS: Record<string, { dir: string; files: string[] }> = {};

// 导出时将用户素材组登记到 pub/asset_sets.json，同名更新保留旧文件。
const ASSET_ROOT = join(PROMPT_DIR, 'outputs');
const ASSET_REG = join(ROOT, 'pub', 'asset_sets.json');
function assetSets(): Record<string, { dir: string; files: string[] }> {
  const out: Record<string, { dir: string; files: string[] }> = { ...ASSET_SETS };
  try {
    const sets = JSON.parse(readFileSync(ASSET_REG, 'utf8')).sets || {};
    for (const [prod, v] of Object.entries<any>(sets)) {
      if (!v || !/^[A-Za-z0-9_-]+$/.test(String(v.dir)) || !Array.isArray(v.files)) continue;
      out[prod] = { dir: join(ASSET_ROOT, String(v.dir)), files: v.files.map(String) };
    }
  } catch {}
  return out;
}

// 导出的产品图存成素材组：新建带时间的目录（旧目录不删），登记到 pub/asset_sets.json，同名产品从此指向新版本。
async function saveAssets(req: Request): Promise<Response> {
  const form = await req.formData();
  const product = String(form.get('product') || '').trim();
  if (!product) return fail(400, '素材组产品名是空的：请填提示词文件名里的产品名，比如 示例抱枕', 'invalid_product');
  if (product.length > 40) return fail(400, '素材组产品名太长（' + product.length + ' 字，最多 40 字）：请填提示词文件名里的产品名，不是商品标题', 'invalid_product');
  if (product.startsWith('__') || /[\x00-\x1f\\/:*?\x22<>|]/.test(product)) return fail(400, '素材组产品名含不能用的符号（斜杠、冒号、星号、问号、引号、尖括号、竖线、控制字符）或以 __ 开头：' + product.slice(0, 40), 'invalid_product');
  const desc = String(form.get('desc') || '').replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_-]+/gu, '').slice(0, 20);
  const files = form.getAll('file').filter((f): f is File => f instanceof File);
  const labels = form.getAll('label').map(String);
  if (!files.length) return fail(400, '没有图片', 'invalid_assets');
  const exts: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };
  let total = 0;
  for (const f of files) {
    if (!exts[f.type]) return fail(400, '只收 png、jpg、webp 图片', 'invalid_assets');
    if (f.size > 10 * 1024 * 1024) return fail(400, '单张不能超过 10MB', 'invalid_assets');
    total += f.size;
  }
  if (total > 120 * 1024 * 1024) return fail(400, '总大小不能超过 120MB', 'invalid_assets');
  const names = files.map((f, i) => String(i + 1).padStart(2, '0') + '_' + ((labels[i] || '').replace(/\s+/g, '_').replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 60) || 'image') + exts[f.type]);
  const dirName = 'seedance25_assets_' + new Date().toISOString().replace(/\D/g, '').slice(0, 17);
  const dir = join(ASSET_ROOT, dirName);
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < files.length; i++) writeFileSync(join(dir, names[i]), new Uint8Array(await files[i].arrayBuffer()));
  writeFileSync(join(dir, '@Image对应.txt'), names.map((n, i) => '@Image ' + (i + 1) + ' = ' + n).join('\n') + '\n');
  let sets: Record<string, any> = {};
  try { sets = JSON.parse(readFileSync(ASSET_REG, 'utf8')).sets || {}; } catch {}
  sets[product] = { dir: dirName, files: names, desc, code: '', saved_at: Date.now() };
  mkdirSync(join(ROOT, 'pub'), { recursive: true });
  const tmp = ASSET_REG + '.tmp';
  writeFileSync(tmp, JSON.stringify({ sets }, null, 2));
  renameSync(tmp, ASSET_REG);
  return json({ ok: true, product, desc, dir, count: names.length, files: names });
}

// 登记里每个素材组除了 dir、files，还有 desc（AI 起的描述，只做显示，不参与和提示词的对应）和 code（提示词编号，保存时留空，之后补）。
function assetMeta(): Record<string, { desc: string; code: string; saved_at: number; count: number }> {
  const out: Record<string, { desc: string; code: string; saved_at: number; count: number }> = {};
  try {
    const sets = JSON.parse(readFileSync(ASSET_REG, 'utf8')).sets || {};
    for (const [prod, v] of Object.entries<any>(sets)) out[prod] = { desc: String(v && v.desc || ''), code: String(v && v.code || ''), saved_at: Number(v && v.saved_at) || 0, count: Array.isArray(v && v.files) ? v.files.length : 0 };
  } catch {}
  return out;
}

// 给素材组补提示词编号：保存素材组时提示词多半还没有编号，出了编号后由视频页的按钮补进来。只改 pub/asset_sets.json 里已登记的素材组（写死的两组不在登记里，不能补）；一个素材组只记一个编号，再补会覆盖。
async function setAssetCode(req: Request): Promise<Response> {
  const b: any = await req.json().catch(() => ({}));
  const product = String(b.product || '').trim();
  const code = String(b.code || '').trim();
  if (!/^\d{6}$/.test(code)) return fail(400, '提示词编号应是 6 位数字：' + code.slice(0, 20), 'invalid_code');
  let sets: Record<string, any> = {};
  try { sets = JSON.parse(readFileSync(ASSET_REG, 'utf8')).sets || {}; } catch {}
  if (!Object.hasOwn(sets, product)) return fail(404, '这个产品没有存过的素材组，没法补编号：' + product.slice(0, 40), 'asset_set_missing');
  sets[product].code = code;
  const tmp = ASSET_REG + '.tmp';
  writeFileSync(tmp, JSON.stringify({ sets }, null, 2));
  renameSync(tmp, ASSET_REG);
  return json({ ok: true, product, code });
}

// 提示词制作页「存到提示词库」：一条提示词存成提示词库目录里的 Seedance25_<产品>_…md（视频页的提示词下拉框读它），模型选的图同时存成素材组，并绑定到这个 md 文件（登记在 pub/prompt_assets.json）。绑定按 md 文件名而不是产品名：同一产品的几条提示词选的图不一样，按产品绑会互相覆盖。
const PROMPT_ASSET_REG = join(ROOT, 'pub', 'prompt_assets.json');
function readBound(): Record<string, any> {
  try {
    const f = JSON.parse(readFileSync(PROMPT_ASSET_REG, 'utf8')).files;
    return f && typeof f === 'object' && !Array.isArray(f) ? f : {};
  } catch {
    return {};
  }
}
function boundAssetSet(file: string): { dir: string; files: string[] } | undefined {
  if (!/^Seedance25_[^\\/]+\.md$/.test(file)) return undefined;
  const all = readBound();
  const v = Object.hasOwn(all, file) ? all[file] : null;
  if (!v || !/^[A-Za-z0-9_-]+$/.test(String(v.dir)) || !Array.isArray(v.files)) return undefined;
  return { dir: join(ASSET_ROOT, String(v.dir)), files: v.files.map(String) };
}
function boundSummary(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of Object.keys(readBound())) {
    const s = boundAssetSet(f);
    if (s) out[f] = s.files.length;
  }
  return out;
}

async function savePromptWithAssets(req: Request): Promise<Response> {
  const form = await req.formData();
  const market = String(form.get('market') || '');
  if (market && !MarketCatalog.get(market)) return fail(400, '不支持这个国家', 'bad_market');
  const product = String(form.get('product') || '').trim();
  if (!product) return fail(400, '产品名是空的：请填提示词文件名里的产品名，比如 示例抱枕', 'invalid_product');
  if (product.length > 40) return fail(400, '产品名太长（' + product.length + ' 字，最多 40 字）：请填提示词文件名里的产品名，不是商品标题', 'invalid_product');
  if (product.includes('_')) return fail(400, '产品名不能含下划线：提示词库按文件名 Seedance25_<产品>_ 的第一段分产品，名字里有下划线就分不对', 'invalid_product');
  if (product.startsWith('__') || /[\x00-\x1f\\/:*?\x22<>|]/.test(product)) return fail(400, '产品名含不能用的符号（斜杠、冒号、星号、问号、引号、尖括号、竖线、控制字符）或以 __ 开头：' + product.slice(0, 40), 'invalid_product');
  const prompt = String(form.get('prompt') || '').replace(/\r\n/g, '\n').trim();
  if (!prompt) return fail(400, '提示词是空的', 'invalid_prompt');
  if (prompt.length > 30000) return fail(400, '提示词太长（' + prompt.length + ' 字，最多 30000 字）', 'invalid_prompt'); // 和提示词制作页字符上限选项的最大值一致
  if (/^```/m.test(prompt)) return fail(400, '提示词里有以 ``` 开头的行，会把 md 的代码块提前结束，请先改掉', 'invalid_prompt');
  const clean = (v: any, n: number) => String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, n);
  const desc = String(form.get('desc') || '').replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_-]+/gu, '').slice(0, 20);
  const title = clean(form.get('title'), 120) || '提示词制作页生成';
  let contextInput: unknown = null;
  try { contextInput = JSON.parse(String(form.get('product_context') || 'null')); }
  catch { return fail(400, '脚本产品信息格式不正确', 'invalid_product_context'); }
  const productContext = cleanProductContext(contextInput, product);
  const notes = form.getAll('note').map(x => clean(x, 300)).filter(Boolean).slice(0, 10);
  const files = form.getAll('file').filter((f): f is File => f instanceof File);
  const labels = form.getAll('label').map(String);
  const exts: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };
  let total = 0;
  for (const f of files) {
    if (!exts[f.type]) return fail(400, '只收 png、jpg、webp 图片', 'invalid_assets');
    if (f.size > 10 * 1024 * 1024) return fail(400, '单张不能超过 10MB', 'invalid_assets');
    total += f.size;
  }
  if (total > 120 * 1024 * 1024) return fail(400, '总大小不能超过 120MB', 'invalid_assets');
  if (!existsSync(PROMPT_DIR)) return fail(500, '提示词库目录不存在：' + PROMPT_DIR, 'prompt_dir_missing');
  const now = new Date();
  const p2 = (n: number) => String(n).padStart(2, '0');
  const day = '' + now.getFullYear() + p2(now.getMonth() + 1) + p2(now.getDate());
  const clock = p2(now.getMonth() + 1) + '/' + p2(now.getDate()) + ' ' + p2(now.getHours()) + ':' + p2(now.getMinutes());
  const seg = desc || '提示词制作页';
  // 文件名要在整个库里唯一（id 和素材绑定都只认文件名），所以查重要把根目录和各国家子目录一起查。
  const mdTaken = (n: string) => existsSync(join(PROMPT_DIR, n)) || MarketCatalog.list.some(m => existsSync(join(PROMPT_DIR, m.key, n)));
  let mdName = 'Seedance25_' + product + '_' + seg + '_' + day + '.md';
  for (let k = 2; mdTaken(mdName); k++) {
    if (k > 99) return fail(409, '同名提示词文件太多了，请换一个描述', 'md_exists');
    mdName = 'Seedance25_' + product + '_' + seg + '-' + k + '_' + day + '.md';
  }
  let dirName = '';
  let names: string[] = [];
  if (files.length) {
    names = files.map((f, i) => String(i + 1).padStart(2, '0') + '_' + ((labels[i] || '').replace(/\s+/g, '_').replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 60) || 'image') + exts[f.type]);
    dirName = 'seedance25_assets_' + now.toISOString().replace(/\D/g, '').slice(0, 17);
    const dir = join(ASSET_ROOT, dirName);
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < files.length; i++) writeFileSync(join(dir, names[i]), new Uint8Array(await files[i].arrayBuffer()));
    writeFileSync(join(dir, '@Image对应.txt'), names.map((n, i) => '@Image ' + (i + 1) + ' = ' + n).join('\n') + '\n');
    const bound = readBound();
    bound[mdName] = { dir: dirName, files: names, product, saved_at: Date.now() };
    mkdirSync(join(ROOT, 'pub'), { recursive: true });
    const tmpReg = PROMPT_ASSET_REG + '.tmp';
    writeFileSync(tmpReg, JSON.stringify({ files: bound }, null, 2));
    renameSync(tmpReg, PROMPT_ASSET_REG);
  }
  const md = [
    '# Seedance 2.5｜' + product + '｜' + seg + '（' + clock + '，提示词制作页生成）',
    '<!-- video-product-context: ' + Buffer.from(JSON.stringify(productContext), 'utf8').toString('base64') + ' -->',
    ...(market ? ['<!-- video-market: ' + market + ' -->'] : []),
    '',
    '## 这条怎么来的',
    '',
    '- 在「提示词制作」页生成，' + clock + ' 存进提示词库。只写了提示词，没有提交生成。',
    names.length ? '- 参考图 ' + names.length + ' 张，已按 @Image 顺序存成素材组并绑定到这个文件，视频页选这条后点「载入参考图」即可。' : '- 没有参考图，不会引用 @Image。',
    '',
    '## ' + title,
    '',
    '```text',
    prompt,
    '```',
    '',
  ];
  if (names.length) md.push('## 参考图（@Image 顺序）', '', ...names.map((n, i) => '- @Image ' + (i + 1) + ' = ' + n), '');
  if (notes.length) md.push('## 待确认', '', ...notes.map(n => '- ' + n), '');
  const mdDir = market ? join(PROMPT_DIR, market) : PROMPT_DIR; // 带国家的存进 PROMPT_DIR/<国家代码>/；没带国家的（旧客户端）仍放根目录
  mkdirSync(mdDir, { recursive: true });
  const tmpMd = join(mdDir, mdName + '.tmp');
  writeFileSync(tmpMd, md.join('\n'), 'utf8');
  renameSync(tmpMd, join(mdDir, mdName));
  return json({ ok: true, product, market, file: mdName, assets: names.length ? { dir: dirName, count: names.length } : null });
}

type PromptItem = { id: string; doc: string; product: string; product_context: ProductContext | null; market: string; title: string; kind: 'full' | 'opening'; refs: boolean; text: string; key: string };

// 每个 ```text 代码块算一条，标题取它前面最近的「## 」；以 0-N seconds 开头的是只替换开头的片段。
function listPrompts(): PromptItem[] {
  const out: PromptItem[] = [];
  const dirOf: Record<string, string> = {}; // 文件名 -> 所在的国家子目录；根目录下的旧文件没有
  const day = (f: string) => (f.match(/(\d{8})(?=\.md$)/) || ['', ''])[1];
  let files: string[] = [];
  try {
    files = readdirSync(PROMPT_DIR).filter(f => /^Seedance25_.*\.md$/.test(f));
    // 新提示词按国家存进 PROMPT_DIR/<国家代码>/；文件名全库唯一，所以 id（文件名#序号）里不用带目录。
    for (const d of readdirSync(PROMPT_DIR, { withFileTypes: true })) {
      if (!d.isDirectory() || !MarketCatalog.get(d.name)) continue;
      let names: string[] = [];
      try { names = readdirSync(join(PROMPT_DIR, d.name)); } catch { continue; }
      for (const f of names) {
        if (/^Seedance25_.*\.md$/.test(f) && !files.includes(f)) { files.push(f); dirOf[f] = d.name; }
      }
    }
    files.sort((a, b) => day(b).localeCompare(day(a)) || a.localeCompare(b));
  } catch {
    return out;
  }
  for (const f of files) {
    let lines: string[] = [];
    try {
      lines = readFileSync(join(PROMPT_DIR, dirOf[f] || '', f), 'utf8').split(/\r?\n/);
    } catch {
      continue;
    }
    let doc = f;
    // Only read the file header. A comment inside the prompt is part of the script.
    const headerEnd = lines.findIndex(line => line.startsWith('## ') || line.startsWith('```'));
    const marketLine = lines.slice(0, headerEnd < 0 ? lines.length : headerEnd).find(line => /^<!-- video-market: [a-z]{2,3} -->$/.test(line));
    const market = dirOf[f] || (marketLine ? MarketCatalog.get(marketLine.split(' ')[2])?.key || '' : '');
    // 产品名取自文件名 Seedance25_<产品>_...，页面按它筛选。
    const product = (f.match(/^Seedance25_([^_]+)_/) || ['', ''])[1] || '未分类';
    let productContext = cleanProductContext(null, product === '未分类' ? '' : product);
    const contextLine = lines.find(line => /^<!-- video-product-context: [A-Za-z0-9+/=]+ -->$/.test(line));
    if (contextLine) {
      try { productContext = cleanProductContext(JSON.parse(Buffer.from(contextLine.split(' ')[2], 'base64').toString('utf8')), product === '未分类' ? '' : product); } catch {}
    }
    let head = '';
    let inBlock = false;
    let buf: string[] = [];
    let n = 0;
    for (const line of lines) {
      if (!inBlock) {
        if (line.startsWith('# ')) doc = line.slice(2).replace(/^Seedance\s*2\.5｜/, '').trim();
        else if (line.startsWith('## ')) head = line.slice(3).trim();
        else if (line.startsWith('```text')) { inBlock = true; buf = []; }
      } else if (line.startsWith('```')) {
        inBlock = false;
        const text = buf.join('\n').trim();
        if (!text) continue;
        n++;
        out.push({ id: f + '#' + n, doc, product, product_context: productContext, market, title: head, kind: /^0-\d+ seconds/.test(text) ? 'opening' : 'full', refs: /@Image 8/.test(text), text, key: promptKey(text) });
      } else {
        buf.push(line);
      }
    }
  }
  return out;
}

// 只记页面发给接口的请求体（模型、提示词、时长、尺寸、素材地址），不含密钥。
// keepLabel 是失败任务重提时带来的原任务 id：新任务沿用它的编号，原任务不再占这个号。沿用不了（原任务没登记、新任务已有号、或原任务已经存成成片）就按普通方式新分配。
// 产品快照随脚本提交，只留在本机；重试优先沿用原任务，产品筛选不能改归属。
function checkGenerationMarket(req: Request): Response | null {
  const key = req.headers.get('x-market');
  if (!key) return null; // Older integrations may submit without a country.
  if (!MarketCatalog.get(key)) return fail(400, '请先选择有效的本批国家', 'bad_market');
  const retry = req.headers.get('x-retry-of');
  if (retry) {
    if (!/^[A-Za-z0-9_-]+$/.test(retry)) return fail(400, '原任务编号无效', 'bad_retry_id');
    try {
      const original = JSON.parse(readFileSync(join(META_DIR, retry + '.json'), 'utf8'));
      if (original.market !== key) return fail(409, '原任务所属国家与本批不同或尚未确认', 'market_mismatch');
    } catch { return fail(409, '未找到可核对国家的原任务', 'unknown_retry_market'); }
  }
  return null;
}
function saveMeta(id: string, rawBody: string, libKey = '', market = '', keepLabel = '', product = '', productContext: unknown = null) {
  try {
    const request = JSON.parse(rawBody);
    let pk = '';
    let label = '';
    try {
      const kept = keepLabel && !existsSync(join(OUTPUT_DIR, keepLabel + '.mp4')) ? reuseLabel(ROOT, keepLabel, id) : null;
      const a = kept || assignLabel(ROOT, id, libKey, String(request && request.prompt != null ? request.prompt : ''));
      pk = a.key; label = a.label;
    } catch (e: any) { console.log('分配编号失败：' + (e && e.message ? e.message : e)); }
    // market 是「视频生成」页顶部的本批目标市场（us / it / de …），只认两三个字母的 key，别的一律当没填。
    let mk = /^[a-z]{2,3}$/.test(market) ? market : '';
    // 产品名只作筛选用，去掉首尾空白，压到 60 字以内；没带就是空字符串。
    // 页面用 encodeURIComponent 传（请求头放不下中文），这里解回来；解不开就当原文用，所以没编码的旧值也不受影响。
    let raw = String(product || '');
    try { raw = decodeURIComponent(raw); } catch {}
    let context = cleanProductContext(productContext, raw);
    let prod = raw.trim().slice(0, 60) || context?.title.slice(0, 60) || '';
    if (/^[A-Za-z0-9_-]+$/.test(keepLabel)) {
      try {
        const original = JSON.parse(readFileSync(join(META_DIR, keepLabel + '.json'), 'utf8'));
        mk = typeof original.market === 'string' ? original.market : '';
        context = cleanProductContext(original.product_context, original.product);
        prod = String(original.product || context?.title || '').trim().slice(0, 60);
      } catch { context = null; prod = ''; }
    }
    writeFileSync(join(META_DIR, id + '.json'), JSON.stringify({ id, submitted_at: Date.now(), prompt_key: pk, label, market: mk, product: prod, product_context: context, request }, null, 2));
  } catch (e: any) {
    console.log('保存任务记录失败：' + (e && e.message ? e.message : e));
  }
}

function jobMeta(id: string): Response {
  const file = join(META_DIR, id + '.json');
  if (!existsSync(file)) return fail(404, '没有这条任务的本地记录', 'no_meta');
  try {
    return json(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return fail(500, '任务记录读取失败', 'meta_unreadable');
  }
}

// ---------------------------------------------------------------------------
// 看海（yioapp.top）。文档没写创建/查询的返回字段、状态取值、/models 和 /account 的返回结构，
// 下面全部按宽松解析：取得到就用，取不到就留空，不因为某个字段对不上而整单失败。
// 真实返回拿到后要回来对照 docs/看海API.md 补字段。
// ---------------------------------------------------------------------------

// 编号、归档、发布都只认 ^[A-Za-z0-9_-]+$。看海的任务号长什么样文档没写，不合规的转成本地号，
// 上游原号记在 meta 的 kh_id 里，查询和下载时再换回去。
const KH_ID_RE = /^[A-Za-z0-9_-]+$/;
const KH_MAP = join(ROOT, 'pub', 'kanhai_ids.json');

function khMap(): Record<string, string> {
  try {
    const d = JSON.parse(readFileSync(KH_MAP, 'utf8'));
    return d && typeof d === 'object' ? d : {};
  } catch { return {}; }
}
function khMapSave(m: Record<string, string>) {
  mkdirSync(join(ROOT, 'pub'), { recursive: true });
  const tmp = KH_MAP + '.tmp';
  writeFileSync(tmp, JSON.stringify(m, null, 2));
  renameSync(tmp, KH_MAP);
}

function khHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: 'Bearer ' + loadKanhaiKey(), 'User-Agent': UA, Accept: 'application/json', ...extra };
}

async function khFetch(path: string, init: { method?: string; body?: string; timeoutMs?: number; idempotencyKey?: string } = {}): Promise<Response> {
  if (!loadKanhaiKey()) return noKanhaiKey();
  const headers = khHeaders(init.body !== undefined ? { 'Content-Type': 'application/json' } : {});
  // 同一单重试带同一个 Idempotency-Key，文档写明这样不会重复建任务、重复扣费。
  if (init.idempotencyKey) headers['Idempotency-Key'] = init.idempotencyKey;
  const opt: any = { method: init.method || 'GET', headers, body: init.body };
  if (init.timeoutMs) opt.signal = AbortSignal.timeout(init.timeoutMs);
  try {
    return await fetch(KH_BASE + path, opt);
  } catch (e: any) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      return fail(504, '看海接口 ' + Math.round((init.timeoutMs || 0) / 1000) + ' 秒没响应，稍后重试', 'upstream_timeout');
    }
    throw e;
  }
}

// 看海的任务状态文档没列。常见写法都收进来，对不上的原样透传，页面会显示原文而不是空白。
function khStatus(raw: unknown): string {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (['succeeded', 'success', 'completed', 'complete', 'done', 'finished'].includes(s)) return 'succeeded';
  if (['failed', 'failure', 'error', 'cancelled', 'canceled', 'rejected'].includes(s)) return 'failed';
  if (['processing', 'running', 'in_progress', 'generating', 'pending_processing'].includes(s)) return 'processing';
  if (['queued', 'pending', 'submitted', 'created', 'waiting'].includes(s)) return 'queued';
  return s || 'processing';
}

// 查询返回归一成页面已经认识的形状：id、status、progress、seconds、size、created_at、error、video_url。
// 字段名是猜的，多写几个候选；猜错了页面上这一项为空，不会让整条任务读不出来。
function khJob(raw: any, localId: string): any {
  const r = raw && typeof raw === 'object' ? (raw.data && typeof raw.data === 'object' ? raw.data : raw) : {};
  const st = khStatus(r.status || r.state || r.task_status);
  const progress = Number(r.progress != null ? r.progress : r.percent);
  const seconds = r.duration != null ? r.duration : (r.seconds != null ? r.seconds : '');
  const size = r.size || (r.ratio && r.resolution ? r.resolution + ' · ' + r.ratio : (r.resolution || r.ratio || ''));
  const created = Number(r.created_at || r.createdAt || r.create_time || 0);
  const errRaw = r.error || r.fail_reason || r.message;
  const error = st === 'failed' && errRaw ? { message: typeof errRaw === 'string' ? errRaw : (errRaw.message || JSON.stringify(errRaw)) } : undefined;
  const videoUrl = String(r.video_url || r.videoUrl || r.url || r.download_url || '').trim();
  return {
    id: localId,
    status: st,
    progress: Number.isFinite(progress) ? progress : (st === 'succeeded' ? 100 : 0),
    seconds: seconds,
    size: size,
    created_at: created > 1e12 ? Math.round(created / 1000) : created,
    model: r.model || '',
    error: error,
    video_url: videoUrl,
  };
}

function khUpstreamId(localId: string): string {
  return khMap()[localId] || localId;
}

// 创建成功后定一个本地任务号。上游号本身合规就直接用；不合规（带空格、中文、点号）就生成 kh_ 开头的本地号。
function khLocalId(upstreamId: string): string {
  if (KH_ID_RE.test(upstreamId)) return upstreamId;
  const map = khMap();
  for (const [local, up] of Object.entries(map)) if (up === upstreamId) return local;
  const local = 'kh_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  map[local] = upstreamId;
  khMapSave(map);
  return local;
}

async function khModelsRoute(): Promise<Response> {
  return modelCatalogRoute(KH_MODELS_CACHE, () => khFetch('/models', { timeoutMs: 12000 }));
}

function khCatalog(parsed: any) {
  const rows = Array.isArray(parsed) ? parsed : parsed?.models || parsed?.data || parsed?.items;
  if (!Array.isArray(rows)) throw new Error('看海模型目录格式异常');
  const unique = new Map<string, any>();
  for (const row of rows) {
    const model = khModel(row);
    if (model.id && !unique.has(model.id)) unique.set(model.id, model);
  }
  // 能用的排前面，再维护中，最后已关闭；同组保持上游原顺序。
  const rank = (x: any): number => x.available ? 0 : (x.status === '维护中' ? 1 : 2);
  return { data: [...unique.values()].sort((a, b) => rank(a) - rank(b)) };
}

// /models 返回 { models: [...] }。每项带 enabled / maintenance / statusLabel，
// 关闭和维护中的渠道照样列出来，只是提交会被上游拒。之前只认 status 字段，上游根本没这个字段，
// 结果 100 个渠道全显示成能用，下拉里八成是死的。现在状态写进名字，排序时能用的排前面。
function khModel(raw: any): any {
  const r = raw && typeof raw === 'object' ? raw : {};
  const id = String(r.id || r.model || r.model_id || '').trim();
  const base = String(r.displayName || r.name || r.title || id).trim();
  const enabled = r.enabled !== false && r.enabled !== 0;
  const maintenance = r.maintenance === true || r.maintenance === 1;
  const label = String(r.statusLabel || r.status || r.state || '').trim();
  const status = !enabled ? (label || '已关闭') : (maintenance ? (label && label !== '上线' ? label : '维护中') : (label === '上线' ? '' : label));
  const durations = r.durations || r.duration_options || r.duration || '';
  const seconds = Array.isArray(durations) ? durations[0] : (typeof durations === 'number' ? durations : '');
  return {
    id,
    name: status ? base + '（' + status + '）' : base,
    duration_options: durations,
    seconds,
    status,
    available: enabled && !maintenance,
    resolution: r.resolutions || r.resolution || '',
    defaultResolution: r.defaultResolution,
    defaultDuration: r.defaultDuration,
    billing: r.billing,
    billingMode: r.billingMode,
    pricingType: r.pricingType,
    points: r.points,
    normalPoints: r.normalPoints,
    memberPoints: r.memberPoints,
    pointsPerSecond: r.pointsPerSecond,
    normalPointsPerSecond: r.normalPointsPerSecond,
    memberPointsPerSecond: r.memberPointsPerSecond,
    resolutionPoints: r.resolutionPoints,
    priceOverrides: r.priceOverrides,
    rates: r.rates,
  };
}

// 页面提交的是 autonimbus 的形状（seconds、size、image、audio）。看海要 duration、ratio、resolution、image_urls、audio_urls。
// size 形如 720x1280，这里拆成比例和分辨率；拆不出来就按原样当 resolution，ratio 留空让看海自己定。
function khTranslate(body: any): { payload: any; idempotencyKey: string } {
  const size = String(body.size || '');
  const m = size.match(/^(\d+)x(\d+)$/);
  let ratio = '';
  let resolution = '';
  if (m) {
    const w = Number(m[1]);
    const h = Number(m[2]);
    const g = (a: number, b: number): number => b ? g(b, a % b) : a;
    const d = g(w, h);
    ratio = (w / d) + ':' + (h / d);
    const short = Math.min(w, h);
    resolution = short >= 1080 ? '1080p' : short >= 720 ? '720p' : '480p';
  } else if (size) {
    resolution = size;
  }
  // 只收 http(s) 直链和 data URL。任务记录里被换成占位文字的素材（见 khCreate），重新生成时带过来也不能发给看海。
  const usable = (u: any) => typeof u === 'string' && /^(https?:\/\/|data:)/.test(u);
  const images = (Array.isArray(body.image) ? body.image : (body.image ? [body.image] : [])).filter(usable);
  const audios = (Array.isArray(body.audio) ? body.audio : (body.audio ? [body.audio] : [])).filter(usable);
  const payload: any = {
    model: body.model,
    prompt: body.prompt,
    duration: Number(body.seconds) || undefined,
  };
  if (ratio) payload.ratio = ratio;
  if (resolution) payload.resolution = resolution;
  if (images.length) payload.image_urls = images;
  if (audios.length) payload.audio_urls = audios;
  // 页面重试时带 X-Retry-Of（原任务号）。同一单重试沿用同一个键，避免重复建任务、重复扣费。
  const idempotencyKey = 'kh-' + String(body.model || '') + '-' + Date.now().toString(36);
  return { payload, idempotencyKey };
}

async function khCreate(req: Request): Promise<Response> {
  const mismatch = checkGenerationMarket(req);
  if (mismatch) return mismatch;
  if (!loadKanhaiKey()) return noKanhaiKey();
  const text = await req.text();
  let body: any = {};
  try { body = JSON.parse(text); } catch { return fail(400, '请求体不是 JSON', 'invalid_body'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, '请求体格式不正确', 'invalid_body');
  const productContext = body.product_context;
  delete body.product_context;
  const { payload } = khTranslate(body);
  // 重试带原任务号时，用它当幂等键：同一条失败任务反复点「重新生成」不会重复扣费。
  const retryOf = req.headers.get('x-retry-of') || '';
  const idempotencyKey = retryOf && KH_ID_RE.test(retryOf) ? 'retry-' + retryOf : 'kh-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const res = await khFetch('/videos', { method: 'POST', body: JSON.stringify(payload), idempotencyKey });
  const raw = await res.text();
  if (!res.ok) return new Response(raw, { status: res.status, headers: { 'Content-Type': 'application/json' } });
  let parsed: any = {};
  try { parsed = JSON.parse(raw); } catch { return fail(502, '看海返回的不是 JSON', 'bad_upstream'); }
  const upstreamId = String((parsed.data && (parsed.data.id || parsed.data.task_id)) || parsed.id || parsed.task_id || '').trim();
  if (!upstreamId) return fail(502, '看海创建成功但没返回任务号，原文：' + raw.slice(0, 300), 'no_task_id');
  const localId = khLocalId(upstreamId);
  khMetaCache = null; // 新建的任务要立刻出现在「最近任务」里，下一次列表别用旧索引
  if (localId !== upstreamId) {
    const map = khMap();
    map[localId] = upstreamId;
    khMapSave(map);
  }
  // 看海的参考素材是 data URL，一张图能到十几 MB。原样写进 meta，/api/videos/meta 一次批量读几百条就会卡死。
  // 记录里只留占位说明，真正发出去的图在上面的创建请求里；代价：这条任务重新生成时要重新选参考图。
  const stripData = (v: any) => (Array.isArray(v) ? v : v ? [v] : []).map((u: any) => (typeof u === 'string' && u.startsWith('data:') ? 'data-url:' + Math.round(u.length * 0.75 / 1024) + 'KB（未存档）' : u));
  const metaBody: any = { ...body };
  if (body.image) metaBody.image = stripData(body.image);
  if (body.audio) metaBody.audio = stripData(body.audio);
  saveMeta(localId, JSON.stringify(metaBody), req.headers.get('x-prompt-key') || '', req.headers.get('x-market') || '', retryOf, req.headers.get('x-product') || '', productContext);
  // 上游原号和幂等键记进任务记录，查询、下载和重试都靠它。saveMeta 写的是页面发来的请求体，这里补两个字段。
  try {
    const file = join(META_DIR, localId + '.json');
    const rec = JSON.parse(readFileSync(file, 'utf8'));
    rec.provider = 'kanhai';
    rec.kh_id = upstreamId;
    rec.idempotency_key = idempotencyKey;
    writeFileSync(file, JSON.stringify(rec, null, 2));
  } catch {}
  khWatch(localId);
  return json(khJob(parsed, localId));
}

async function khGet(localId: string): Promise<Response> {
  const res = await khFetch('/videos/' + encodeURIComponent(khUpstreamId(localId)), { timeoutMs: 20000 });
  const raw = await res.text();
  if (!res.ok) return new Response(raw, { status: res.status, headers: { 'Content-Type': 'application/json' } });
  let parsed: any = {};
  try { parsed = JSON.parse(raw); } catch { return fail(502, '看海返回的不是 JSON', 'bad_upstream'); }
  const job = khJob(parsed, localId);
  if (job.status === 'queued' || job.status === 'processing') khWatch(localId);
  else if (job.status === 'failed' || job.status === 'succeeded') markOutcome(localId, job.status === 'failed');
  return json(job);
}

// 成片下载：先看查询结果里有没有 video_url（文档说完成后会给），有就直接下；没有再走 /content。
// 密钥只带给 yioapp.top，跳到对象存储时不带。
async function khOpen(localId: string, range: string | null): Promise<Response> {
  const up = khUpstreamId(localId);
  let direct = '';
  try {
    const r = await khFetch('/videos/' + encodeURIComponent(up), { timeoutMs: 20000 });
    if (r.ok) {
      const j: any = JSON.parse(await r.text());
      direct = khJob(j, localId).video_url;
    } else {
      await r.body?.cancel();
    }
  } catch {}
  const start = direct ? new URL(direct) : new URL(KH_BASE + '/videos/' + encodeURIComponent(up) + '/content');
  return followContent(start, loadKanhaiKey(),
    u => u.protocol === 'https:' && (u.hostname === 'yioapp.top' || u.hostname.endsWith('.yioapp.top')), range);
}

const khWatching = new Set<string>();
function khWatch(localId: string) {
  if (khWatching.has(localId)) return;
  khWatching.add(localId);
  (async () => {
    const deadline = Date.now() + 3 * 60 * 60 * 1000;
    let errors = 0;
    while (Date.now() < deadline) {
      await Bun.sleep(8000);
      try {
        const r = await khFetch('/videos/' + encodeURIComponent(khUpstreamId(localId)), { timeoutMs: 20000 });
        if (r.status === 401 || r.status === 404) return;
        const job = khJob(JSON.parse(await r.text().catch(() => '{}')), localId);
        if (job.status === 'failed') { markOutcome(localId, true); return; }
        if (job.status === 'succeeded') {
          markOutcome(localId, false);
          for (let i = 0; i < 3; i++) {
            try {
              const s = await khSaveToDisk(localId);
              console.log('看海成片已自动保存：' + s.path);
              return;
            } catch (e: any) {
              console.log('看海自动保存失败（第 ' + (i + 1) + ' 次）：' + (e && e.message ? e.message : e));
              await Bun.sleep(8000);
            }
          }
          return;
        }
      } catch {
        if (++errors > 30) return;
      }
    }
  })().finally(() => khWatching.delete(localId));
}

function khSaveToDisk(localId: string): Promise<Saved> {
  const running = saving.get(localId);
  if (running) return running;
  const task = (async (): Promise<Saved> => {
    const file = fileFor(localId);
    if (existsSync(file) && statSync(file).size > 0) return { path: file, bytes: statSync(file).size, existed: true };
    const res = await khOpen(localId, null);
    if (!res.ok) throw new Error('下载看海成片失败：HTTP ' + res.status);
    const tmp = file + '.part';
    const bytes = await Bun.write(tmp, res);
    if (bytes <= 0) throw new Error('下载到的文件是空的');
    renameSync(tmp, file);
    try { await registerVideo(ROOT, OUTPUT_DIR, localId); } catch (e: any) { console.log('登记成片指纹失败：' + (e && e.message ? e.message : e)); }
    return { path: file, bytes, existed: false };
  })().finally(() => saving.delete(localId));
  saving.set(localId, task);
  return task;
}

// 看海没有「列表」接口：openapi.json 里只有 /models、/account、POST /videos、GET /videos/{id}、GET /videos/{id}/content。
// 官网后台那张「生成记录」走的是网页登录态（cookie）的 /api/generations，服务端拿着 API 密钥调不了（401）。
// 所以「最近任务」里的看海条目从本机任务记录出发：meta 里 provider=kanhai 的任务号，逐个查一次状态。
// 查到的结果在内存里留 8 秒；成功/失败这种终态写进 pub/kanhai_state.json，重启后不再重复问上游。
const KH_STATE = join(ROOT, 'pub', 'kanhai_state.json');
const khJobCache = new Map<string, { job: any; at: number }>();

function khStateRead(): Record<string, any> {
  try {
    const d = JSON.parse(readFileSync(KH_STATE, 'utf8'));
    return d && typeof d === 'object' ? d : {};
  } catch { return {}; }
}

function khStateWrite(id: string, job: any): void {
  try {
    const all = khStateRead();
    all[id] = { status: job.status, at: Date.now() };
    const tmp = KH_STATE + '.tmp';
    writeFileSync(tmp, JSON.stringify(all, null, 2));
    renameSync(tmp, KH_STATE);
  } catch {}
}

// meta 里 provider=kanhai 的记录：任务号、提交时间、时长、尺寸。30 秒扫一遍，免得每次刷新都读几百个文件。
let khMetaCache: { at: number; rows: any[] } | null = null;
function khMetaRows(): any[] {
  if (khMetaCache && Date.now() - khMetaCache.at < 30000) return khMetaCache.rows;
  const rows: any[] = [];
  let names: string[] = [];
  try { names = readdirSync(META_DIR); } catch { names = []; }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const d = JSON.parse(readFileSync(join(META_DIR, n), 'utf8'));
      if (!d || d.provider !== 'kanhai' || typeof d.id !== 'string' || !d.id) continue;
      const req = d.request && typeof d.request === 'object' ? d.request : {};
      rows.push({
        id: d.id,
        created_at: Math.round(Number(d.submitted_at || 0) / 1000),
        seconds: req.seconds != null ? req.seconds : '',
        size: req.size || '',
      });
    } catch {}
  }
  rows.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
  khMetaCache = { at: Date.now(), rows };
  return rows;
}

// 返回页面的形状和 autonimbus 的列表一样，多一个 channel: 'kanhai' 让页面知道该走哪条路径。
// 一次最多现查 12 条（并发 6），其余的先标 unknown 交给后台 khWatch，下次刷新从缓存里出。
async function khListRoute(url: URL): Promise<Response> {
  if (!loadKanhaiKey()) return json([]);
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 100));
  const rows = khMetaRows().slice(0, limit);
  const saved = khStateRead();
  const out: any[] = new Array(rows.length);
  const pending: number[] = [];
  const done = (i: number, job: any) => {
    const r = rows[i];
    out[i] = {
      ...job,
      id: r.id,
      channel: 'kanhai',
      created_at: job.created_at || r.created_at,
      seconds: job.seconds || r.seconds,
      size: job.size || r.size,
    };
  };
  rows.forEach((r, i) => {
    const c = khJobCache.get(r.id);
    const final = c && (c.job.status === 'succeeded' || c.job.status === 'failed') ? c.job.status : (saved[r.id] && saved[r.id].status);
    if (c && (Date.now() - c.at < 8000 || final === 'succeeded' || final === 'failed')) done(i, c.job);
    else if (final === 'succeeded' || final === 'failed') {
      done(i, { id: r.id, status: final, progress: final === 'succeeded' ? 100 : 0 });
      if (final === 'succeeded' && !existsSync(fileFor(r.id))) khSaveToDisk(r.id).catch(() => {});
    }
    else if (pending.length < 12) pending.push(i);
    else { khWatch(r.id); done(i, { id: r.id, status: 'unknown', progress: 0 }); }
  });
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(6, pending.length) }, async () => {
    while (next < pending.length) {
      const i = pending[next++];
      const r = rows[i];
      let job: any = null;
      try {
        const res = await khFetch('/videos/' + encodeURIComponent(khUpstreamId(r.id)), { timeoutMs: 12000 });
        if (res.status === 401 || res.status === 404) {
          job = { id: r.id, status: 'unknown', progress: 0 };
        } else {
          job = khJob(JSON.parse(await res.text()), r.id);
          khJobCache.set(r.id, { job, at: Date.now() });
          if (job.status === 'succeeded' || job.status === 'failed') {
            khStateWrite(r.id, job);
            markOutcome(r.id, job.status === 'failed');
            // 成功但本机没有文件就补存一次：服务重启过、或者出片那一刻没人盯着的时候，
            // 不然这里只会留一个「已完成」，片子永远不下回来。
            if (job.status === 'succeeded' && !existsSync(fileFor(r.id))) khSaveToDisk(r.id).catch(() => {});
          } else khWatch(r.id);
        }
      } catch {
        const c = khJobCache.get(r.id);
        job = (c && c.job) || { id: r.id, status: 'unknown', progress: 0 };
      }
      done(i, job);
    }
  }));
  return json(out.filter(Boolean));
}

// ---------- ElevenLabs 口播配音 ----------
// 只做「文案 → 语音」和音色/额度查询；密钥只留在本机，页面碰不到（页面只调这里）。
// 生成的文件落在 scripts/fx/voice/，hooks.json 里按条记 { voice, voiceText, voiceStart, voiceSecs }，
// 后期脚本 post_fx.py 把它按全音量混进去（配乐那条仍按自己的音量走）。
const EL_BASE = (process.env.ELEVENLABS_BASE || 'https://api.elevenlabs.io/v1').replace(/\/+$/, '');
// 合成结果和手传的配音放同一个目录，页面上的下拉才只需要一个名单。
const EL_VOICE_DIR = FX_VOICE_DIR;
const EL_VOICES_CACHE = join(ROOT, 'pub', 'el_voices_cache.json');
const noElKey = () => fail(400, '还没有配置 ElevenLabs 密钥，请先在页面顶部保存', 'no_key');

async function elFetch(path: string, init: { method?: string; body?: string; timeoutMs?: number } = {}): Promise<Response> {
  if (!loadElKey()) return noElKey();
  const headers: Record<string, string> = { 'xi-api-key': loadElKey(), Accept: 'application/json' };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    return await fetch(EL_BASE + path, { method: init.method || 'GET', headers, body: init.body, signal: init.timeoutMs ? AbortSignal.timeout(init.timeoutMs) : undefined });
  } catch (e: any) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return fail(504, 'ElevenLabs ' + Math.round((init.timeoutMs || 0) / 1000) + ' 秒没响应', 'upstream_timeout');
    throw e;
  }
}

// ElevenLabs 的报错是 {detail:{status,message}}，缺权限时也是 401，光看状态码分不清是「钥匙不对」还是「权限不够」。
// 这里统一翻成人话：缺哪个权限、去哪儿改。
async function elFail(res: Response): Promise<Response> {
  let msg = 'ElevenLabs 返回 ' + res.status;
  let code = 'upstream_error';
  try {
    const j = JSON.parse(await res.text());
    const d = j && j.detail ? j.detail : j;
    if (d && d.message) msg = String(d.message);
    if (d && d.status) code = String(d.status);
  } catch {}
  if (code === 'missing_permissions' || /missing the permission/i.test(msg)) {
    const perm = (msg.match(/permission ([a-z_]+)/i) || [])[1] || '';
    return fail(401, (perm ? '这把密钥缺少「' + perm + '」权限。' : '这把密钥权限不够。') + msg
      + '　去 ElevenLabs → 开发者 → API 密钥 → 编辑这把钥匙，把 voices_read、user_read、text_to_speech 都勾上（或直接选「全部」），保存后回这里重新点一次。', 'missing_permission');
  }
  if (res.status === 401) return fail(401, '密钥无效或已被停用：' + msg + '　换一把密钥再试。', 'invalid_key');
  return fail(502, msg, code);
}

// 音色库（公共音色）筛选：对应页面上那排「语言 / 类别 / 质量 / 性别 / 年龄 / 通知期 / 费率 / 审核」。
// 走 GET /v1/shared-voices，参数原样透传（白名单），返回归一成 { id, ownerId, name, ... }。
// 注意 shared-voices 的类别叫 category（professional/famous/high_quality），「对话式/旁白/…」是 use_cases，别搞混。
async function elLibraryRoute(url: URL): Promise<Response> {
  const allow = ['language', 'gender', 'age', 'category', 'search', 'sort', 'page', 'min_notice_period_days', 'include_custom_rates', 'include_live_moderated', 'featured', 'use_cases'];
  const q = new URLSearchParams();
  for (const k of allow) {
    const v = url.searchParams.get(k);
    if (v !== null && v !== '') q.set(k, v);
  }
  q.set('page_size', String(Math.min(50, Math.max(1, Number(url.searchParams.get('page_size')) || 20))));
  if (!q.get('sort')) q.set('sort', 'trending');
  const res = await elFetch('/shared-voices?' + q.toString(), { timeoutMs: 20000 });
  if (!res.ok) return elFail(res);
  let parsed: any = {};
  try { parsed = JSON.parse(await res.text()); } catch { return fail(502, 'ElevenLabs 返回的不是 JSON', 'bad_upstream'); }
  const voices = (Array.isArray(parsed.voices) ? parsed.voices : []).map((v: any) => ({
    id: String(v.voice_id || ''),
    ownerId: String(v.public_owner_id || ''),
    name: String(v.name || ''),
    gender: String(v.gender || ''),
    age: String(v.age || ''),
    accent: String(v.accent || ''),
    language: String(v.language || ''),
    useCase: String(v.use_case || ''),
    category: String(v.category || ''),
    desc: String(v.description || v.descriptive || ''),
    preview: String(v.preview_url || ''),
    noticeDays: Number(v.notice_period || 0) || 0,
    added: !!v.is_added_by_user,
  })).filter((v: any) => v.id && v.ownerId);
  return json({ voices, hasMore: !!parsed.has_more, total: Number(parsed.total_count || 0) || voices.length });
}

// 把音色库里的音色加进账号：POST /v1/voices/add/{public_owner_id}/{voice_id}，之后 /voices 就能列到。
async function elVoiceAddRoute(req: Request): Promise<Response> {
  const b: any = await req.json().catch(() => ({}));
  const owner = String(b && b.publicOwnerId != null ? b.publicOwnerId : '').trim();
  const vid = String(b && b.voiceId != null ? b.voiceId : '').trim();
  const name = String(b && b.name != null ? b.name : '').trim().slice(0, 60);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(owner) || !/^[A-Za-z0-9_-]{1,80}$/.test(vid)) return fail(400, '音色参数不对', 'bad_voice');
  const res = await elFetch('/voices/add/' + encodeURIComponent(owner) + '/' + encodeURIComponent(vid), {
    method: 'POST', body: JSON.stringify({ new_name: name || 'voice' }), timeoutMs: 30000,
  });
  if (!res.ok) return elFail(res);
  const j: any = await res.json().catch(() => ({}));
  return json({ ok: true, voiceId: String(j.voice_id || vid) });
}

// 音色列表带缓存：进页面就要用它填下拉，上游偶尔会 401/超时，缓存住上次的还能选。
async function elVoicesRoute(): Promise<Response> {
  const res = await elFetch('/voices', { timeoutMs: 15000 });
  const raw = await res.text();
  if (!res.ok) {
    try {
      const d = JSON.parse(readFileSync(EL_VOICES_CACHE, 'utf8'));
      if (d && Array.isArray(d.voices) && d.voices.length) return json({ voices: d.voices, stale: true, reason: 'ElevenLabs 这次返回 ' + res.status });
    } catch {}
    const r2 = new Response(raw, { status: res.status, headers: { 'Content-Type': 'application/json' } });
    return elFail(r2);
  }
  let parsed: any = {};
  try { parsed = JSON.parse(raw); } catch { return fail(502, 'ElevenLabs 返回的不是 JSON', 'bad_upstream'); }
  const voices = (Array.isArray(parsed.voices) ? parsed.voices : []).map((v: any) => {
    const lb = v && v.labels && typeof v.labels === 'object' ? v.labels : {};
    return { id: String(v.voice_id || ''), name: String(v.name || v.voice_id || ''), lang: String(lb.language || ''), gender: String(lb.gender || ''), accent: String(lb.accent || ''), desc: String(lb.description || v.description || ''), preview: String(v.preview_url || '') };
  }).filter((v: any) => v.id);
  if (voices.length) {
    try {
      const tmp = EL_VOICES_CACHE + '.tmp';
      mkdirSync(join(ROOT, 'pub'), { recursive: true });
      writeFileSync(tmp, JSON.stringify({ saved_at: Date.now(), voices }, null, 1));
      renameSync(tmp, EL_VOICES_CACHE);
    } catch {}
  }
  return json({ voices });
}

function elFileName(raw: string): string {
  const base = String(raw || '').trim().replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60);
  return (base || 'voice') + '-' + Date.now().toString(36) + '.mp3';
}

// 文案 → mp3。返回文件名、字节数和这次消耗的字符数（ElevenLabs 在 x-character-count 头里给）。
async function elTtsRoute(req: Request): Promise<Response> {
  if (!loadElKey()) return noElKey();
  const b: any = await req.json().catch(() => ({}));
  const text = String(b && b.text != null ? b.text : '').replace(/\r\n?/g, '\n').trim();
  const voiceId = String(b && b.voiceId != null ? b.voiceId : '').trim();
  const modelId = String(b && b.modelId != null ? b.modelId : '').trim() || 'eleven_multilingual_v2';
  if (!text) return fail(400, '文案是空的', 'empty_text');
  if (text.length > 5000) return fail(400, '文案超过 5000 字，分两段生成再拼', 'text_too_long');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(voiceId)) return fail(400, '音色 id 不对', 'bad_voice');
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(modelId)) return fail(400, '模型 id 不对', 'bad_model');
  const scopeError = checkVideoMarket(ROOT, b.market, [b.videoId]);
  if (scopeError) return scopeError;
  const languageCode = MarketCatalog.get(b.market)?.languageCode;
  const language = languageCode && ['eleven_flash_v2_5', 'eleven_turbo_v2_5'].includes(modelId) ? { language_code: languageCode } : {};
  const body = JSON.stringify({ text, model_id: modelId, ...language, voice_settings: { stability: 0.5, similarity_boost: 0.75, style: 0, use_speaker_boost: true } });
  // output_format 走查询参数，放进 body 会被忽略（文档和第三方接入笔记都这么写）。
  const res = await elFetch('/text-to-speech/' + encodeURIComponent(voiceId) + '?output_format=mp3_44100_128', { method: 'POST', body, timeoutMs: 120000 });
  if (!res.ok) return elFail(res);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (!buf.length) return fail(502, 'ElevenLabs 返回了空音频', 'empty_audio');
  mkdirSync(EL_VOICE_DIR, { recursive: true });
  const name = elFileName(b && b.name ? String(b.name) : text.slice(0, 12));
  writeFileSync(join(EL_VOICE_DIR, name), buf);
  const chars = Number(res.headers.get('x-character-count') || 0) || text.length;
  // 顺手量一下时长，页面拿它当时间轴上的默认长度；ffprobe 不在 PATH 就返回 0，页面按字数估。
  let dur = 0;
  try {
    dur = await audioSecs(join(EL_VOICE_DIR, name));
  } catch {}
  return json({ ok: true, file: name, bytes: buf.length, chars, dur: Math.round(dur * 10) / 10, model: modelId, voice: voiceId });
}

// 看海任务的本地记录里带 provider: 'kanhai'。播放、保存、查询都按它分流，autonimbus 的路径一字不动。
function isKanhai(id: string): boolean {
  if (!KH_ID_RE.test(id)) return false;
  if (id.startsWith('kh_')) return true;
  const file = join(META_DIR, id + '.json');
  if (!existsSync(file)) return false;
  try { return JSON.parse(readFileSync(file, 'utf8')).provider === 'kanhai'; } catch { return false; }
}

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname;
  const m = req.method;
  if (m === 'POST') {
    let cb: any = {};
    try { cb = JSON.parse(readFileSync(join(ROOT,'..','本机设置.json'),'utf8').replace(/^\uFEFF/,'')); } catch {}
    if (['/api/videos','/api/kanhai/videos','/api/image/generate'].includes(p) && cb['允许付费出片'] !== true)
      return fail(403, '商业版设置尚未开启付费出片', 'cb_generation_off');
    if (['/api/pub/publish-one','/api/pub/image-post','/api/pub/published/cancel'].includes(p) && cb['允许平台发布'] !== true)
      return fail(403, '商业版设置尚未开启平台发布', 'cb_publish_off');
  }
  if (m === 'POST' && p === '/api/pub/videos/import') return importExternalVideo(req, { root: ROOT, outputDir: OUTPUT_DIR });
  if (m === 'GET' && p === '/api/workspace/health') {
    return json({ app: 'video-workbench', mode: 'live', sandbox: false, root: ROOT, storageDir: ROOT, promptDir: PROMPT_DIR, outputDir: OUTPUT_DIR, port: PORT, pid: process.pid, autoSync: AUTO_SYNC });
  }
  if (m === 'GET' && (p === '/ux.js' || p === '/ux.css' || p === '/model-pricing.js' || p === '/account-market.js' || p === '/workbench-markets.js' || p === '/account-schedule.js' || p === '/fx-batch-voice.js' || p === '/imagetext.js' || p === '/image-post-form.js' || p === '/image-publish.js')) {
    return new Response(Bun.file(join(ROOT, p.slice(1))), { headers: { 'Content-Type': p.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  const imageRes = await handleImage(req, url, { root: ROOT });
  if (imageRes) return imageRes;
  const pubRes = await handlePublisher(req, url, { root: ROOT, outputDir: OUTPUT_DIR });
  if (pubRes) return pubRes;

  if (m === 'GET' && (p === '/' || p === '/index.html')) {
    return new Response(Bun.file(join(ROOT, 'index.html')), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  }

  if (m === 'GET' && p === '/api/speech/status') return json(await speechStatus(readConfig()));
  if (m === 'POST' && p.startsWith('/api/speech/')) {
    if (!/^application\/json\b/i.test(req.headers.get('content-type') || '')) return fail(415, '请使用 JSON 请求');
    const body: any = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') return fail(400, '请求格式有误');
    if (p === '/api/speech/login') return json(await speechLogin(body.code == null ? undefined : String(body.code).trim()));
    if (p === '/api/speech/settings') {
      let patch;
      try { patch = speechPatch(body); }
      catch (error: any) { return fail(400, error.message, 'bad_speech_settings'); }
      // 严格读取，配置损坏时不要用空对象覆盖其他服务的密钥。
      const cfg = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) : {};
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return fail(409, '本地配置格式异常，请检查 config.json');
      Object.assign(cfg, patch);
      if (patch.volcengine_speech_key === null) delete cfg.volcengine_speech_key;
      const tmp = CONFIG_PATH + '.speech.tmp';
      writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
      renameSync(tmp, CONFIG_PATH);
      return json(speechSettings(cfg));
    }
    if (p === '/api/speech/tts') {
      const problem = checkVideoMarket(ROOT, body.market, [body.videoId]);
      if (problem) return problem;
      return json(await synthesizeSpeech(readConfig(), body, FX_VOICE_DIR, audioSecs));
    }
  }

  if (p === '/api/config') {
    if (m === 'POST') {
      const body: any = await req.json().catch(() => ({}));
      // 两家密钥分字段存。只改请求里带的那一家，另一家原样保留，避免保存看海的密钥时把 autonimbus 的清掉。
      const cfg = readConfig();
      if (body.api_key != null) {
        const key = String(body.api_key || '').trim();
        if (key.length < 8 || key.includes(' ')) return fail(400, '密钥格式不对', 'invalid_key');
        cfg.api_key = key;
      }
      if (body.kanhai_key != null) {
        const key = String(body.kanhai_key || '').trim();
        if (key.length < 8 || key.includes(' ')) return fail(400, '看海密钥格式不对', 'invalid_key');
        cfg.kanhai_key = key;
      }
      if (body.elevenlabs_key != null) {
        const key = String(body.elevenlabs_key || '').trim();
        if (key.length < 8 || key.includes(' ')) return fail(400, 'ElevenLabs 密钥格式不对', 'invalid_key');
        cfg.elevenlabs_key = key;
      }
      writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
    }
    const key = loadKey();
    const kh = loadKanhaiKey();
    const el = loadElKey();
    return json({
      sandbox: false, workspace_mode: 'live', workspace_root: ROOT, port: PORT, auto_sync: AUTO_SYNC,
      has_key: !!key,
      key_hint: key ? maskKey(key) : '',
      source: process.env.AUTONIMBUS_API_KEY ? 'env' : 'config.json',
      kanhai_has_key: !!kh,
      kanhai_key_hint: kh ? maskKey(kh) : '',
      kanhai_source: process.env.KANHAI_API_KEY ? 'env' : 'config.json',
      el_has_key: !!el,
      el_key_hint: el ? maskKey(el) : '',
      el_source: process.env.ELEVENLABS_API_KEY ? 'env' : 'config.json',
      speech: speechSettings(readConfig()),
      output_dir: OUTPUT_DIR,
      // 页面用它判断服务是不是新版：旧版 /api/fx/preview 和 /api/fx/apply 不认 ids，会把全部成片都处理一遍。
      fx_only: true,
      // 原片变速：旧版 /api/pub/hooks 不认 speed，会把勾好的倍数悄悄丢掉。页面看到没有这一项就不让叠加。
      fx_speed: true,
      // 重做已处理过的：旧版 /api/fx/apply 不认 force，会静默跳过 output_orig/done.json 里的条目。
      fx_force: true,
      // 后期共享预设 + 动态压低 + 常驻钩子。
      fx_presets: true,
    });
  }

  if (m === 'GET' && p === '/api/prompts') {
    // 「已使用」= 至少有一次出过片或还在排队/生成中，或被手动标记为已使用。
    // 有明确失败且没有非失败任务的提示词标记为「生成失败」；编号照旧返回，再提交会沿用。
    // 提交当场被上游拒掉的根本没登记过，仍在「未使用」；手动标记和删除的显示优先级由界面处理。
    // 看海这边改动之前就失败的任务只记在 kanhai_state.json 里，一并算进失败名单。
    const bad = failedIds();
    for (const [id, st] of Object.entries(khStateRead())) if (st && st.status === 'failed') bad.add(id);
    const use = usageByKey(ROOT, bad);
    try {
      return json({ dir: PROMPT_DIR, ...managedPromptLists(ROOT, listPrompts(), use) });
    } catch (error: any) {
      if (error instanceof PromptManagementError) return fail(error.status, error.message, error.code);
      throw error;
    }
  }
  if (m === 'POST' && p === '/api/prompts/manage') {
    const body = await req.json().catch(() => null);
    try {
      return json(managePrompt(ROOT, listPrompts(), body));
    } catch (error: any) {
      if (error instanceof PromptManagementError) return fail(error.status, error.message, error.code);
      throw error;
    }
  }
  if (m === 'GET' && p === '/api/labels') return json({ labels: allLabels(ROOT) });
  // 按指定产品或已绑定的提示词查找素材，缺失时提示手动上传。
  if (m === 'POST' && p === '/api/assets/save') return saveAssets(req);
  if (m === 'POST' && p === '/api/prompts/save') return savePromptWithAssets(req);
  if (m === 'POST' && p === '/api/assets/code') return setAssetCode(req);
  if (m === 'GET' && p === '/api/asset-products') return json({ products: Object.keys(assetSets()), meta: assetMeta(), bound: boundSummary() });
  const assetProduct = url.searchParams.get('product') || '';
  const allSets = assetSets();
  const assetFile = url.searchParams.get('file') || '';
  const assetSet = assetFile ? boundAssetSet(assetFile) : (Object.hasOwn(allSets, assetProduct) ? allSets[assetProduct] : undefined);
  if (m === 'GET' && p === '/api/assets') {
    if (!assetSet) return fail(404, (assetFile ? '这条提示词没有绑定的素材组：' + assetFile.slice(0, 80) : '该产品暂无预置素材，请手动上传：' + assetProduct), 'asset_set_missing');
    return json({ product: assetProduct, dir: assetSet.dir, files: assetSet.files.map((name, i) => ({ index: i + 1, name, exists: existsSync(join(assetSet.dir, name)) })) });
  }
  const asset = p.match(/^\/api\/assets\/(\d+)$/);
  if (m === 'GET' && asset) {
    if (!assetSet) return fail(404, (assetFile ? '这条提示词没有绑定的素材组：' + assetFile.slice(0, 80) : '该产品暂无预置素材，请手动上传：' + assetProduct), 'asset_set_missing');
    const n = Number(asset[1]);
    if (n < 1 || n > assetSet.files.length) return fail(404, '素材编号超出范围', 'asset_missing');
    const file = join(assetSet.dir, assetSet.files[n - 1]);
    if (!existsSync(file)) return fail(404, '素材不存在', 'asset_missing');
    return new Response(Bun.file(file));
  }
  // 模型列表：上游经常十几秒不回。到点就断，有上次缓存就拿缓存顶上（带 stale 标记），
  // 没有缓存才把失败原样返回。成功时把结果存一份，供下次兜底。
  if (m === 'GET' && p === '/api/models') return modelsRoute();
  if (m === 'GET' && p === '/api/credits') return upstream('/v1/credits', { timeoutMs: 12000 });
  if (m === 'POST' && p === '/api/upload') return upload(req);

  // 看海渠道。页面切到看海时走这里；autonimbus 的 /api/videos 等路由不动。
  if (m === 'GET' && p === '/api/kanhai/models') return khModelsRoute();
  if (m === 'GET' && p === '/api/kanhai/account') {
    const res = await khFetch('/account', { timeoutMs: 12000 });
    return new Response(await res.text(), { status: res.status, headers: { 'Content-Type': res.headers.get('content-type') || 'application/json' } });
  }
  if (p === '/api/kanhai/videos' && m === 'POST') return khCreate(req);
  // 看海没有上游列表接口，这条是按本机任务记录逐个查状态汇总的，见 khListRoute 上面的注释。
  if (p === '/api/kanhai/videos' && m === 'GET') return khListRoute(url);
  const khOne = p.match(new RegExp('^/api/kanhai/videos/([A-Za-z0-9_-]+)(/file|/save)?$'));
  if (khOne) {
    const id = khOne[1];
    const sub = khOne[2];
    if (!sub && m === 'GET') return khGet(id);
    if (sub === '/file' && m === 'GET') {
      if (!loadKanhaiKey()) return noKanhaiKey();
      const res = await khOpen(id, req.headers.get('range'));
      if (!res.ok && res.status !== 206) return fail(res.status, '下载看海成片失败：HTTP ' + res.status, 'download_failed');
      const headers = new Headers({ 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' });
      for (const name of ['content-length', 'content-range']) {
        const v = res.headers.get(name);
        if (v) headers.set(name, v);
      }
      return new Response(res.body, { status: res.status, headers });
    }
    if (sub === '/save' && m === 'POST') {
      if (!loadKanhaiKey()) return noKanhaiKey();
      try { return json(await khSaveToDisk(id)); } catch (e: any) { return fail(502, String(e && e.message ? e.message : e), 'download_failed'); }
    }
  }
  const localPlayback = p.match(/^\/api\/local\/video\/([a-zA-Z0-9_-]+)$/);
  if (m === 'GET' && localPlayback) {
    const file = Bun.file(fileFor(localPlayback[1]));
    return await file.exists() ? new Response(file, { headers: { 'Content-Type': 'video/mp4' } }) : fail(404, '本地成片未找到', 'video_missing');
  }
  if (m === 'GET' && p === '/api/local') return json({ dir: OUTPUT_DIR, files: listSaved() });
  if (m === 'POST' && p === '/api/sync') return json(await syncUpstream());
  if (m === 'POST' && p === '/api/open-folder') return openFolder(await req.json().catch(() => ({})));

  // 成片后期：先 preview 出图给人看，确认后才 apply。两处都只跑本机脚本，不碰发布。
  // ids 是页面上勾选的那几条；不给就按默认设置处理 hooks.json 里的全部。
  const fxIds = (b: any) => (Array.isArray(b && b.ids) ? b.ids : []).filter((x: any) => typeof x === 'string' && /^[A-Za-z0-9_-]+$/.test(x));
  if (m === 'GET' && p === '/api/fx/presets') return fxPresetsList();
  if (m === 'POST' && p === '/api/fx/preview') {
    const b: any = await req.json().catch(() => ({}));
    const ids = fxIds(b);
    const preset = typeof b?.preset === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(b.preset) ? b.preset : '';
    return checkVideoMarket(ROOT, b.market, ids) || fxRun(true, 0, ids, false, preset, false);
  }
  if (m === 'POST' && p === '/api/fx/apply') {
    // 配乐音量 0.05 到 0.6，默认 0.2（和 post_fx.py 的 --bgm-volume 默认值一致）。原片有人声时 0.15-0.25 比较稳。
    const b: any = await req.json().catch(() => ({}));
    const v = Number(b && b.volume);
    const ids = fxIds(b);
    const preset = typeof b?.preset === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(b.preset) ? b.preset : '';
    return checkVideoMarket(ROOT, b.market, ids) || fxRun(false, Number.isFinite(v) && v > 0 ? Math.round(Math.min(0.6, Math.max(0.05, v)) * 100) / 100 : 0.2, ids, !!(b && b.force), preset, !!(b && b.bgmDuck));
  }
  if (m === 'GET' && p === '/api/fx/durations') return fxDurations();
  // 剪映交付包：剪映 11 的草稿已加密，程序写不进去（capcut-mate 那类明文方案在 11.x 上不被识别）。
  // 所以改成导出剪映能直接吃的东西：成片（硬链接，不占空间）+ 钩子字幕 .srt + 一份说明和 timeline.json。
  if (m === 'POST' && p === '/api/fx/pack') {
    const b: any = await req.json().catch(() => ({}));
    const ids = fxIds(b);
    if (!ids.length) return fail(400, '先勾选要导出的成片', 'no_ids');
    const scopeError = checkVideoMarket(ROOT, b.market, ids);
    if (scopeError) return scopeError;
    let hooks: any = {};
    try { hooks = JSON.parse(readFileSync(FX_HOOKS, 'utf8')); } catch { hooks = {}; }
    const labels = allLabels(ROOT);
    const d = new Date();
    const p2 = (n: number) => String(n).padStart(2, '0');
    const stamp = d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes());
    const dir = join(OUTPUT_DIR, '剪映包-' + stamp);
    mkdirSync(dir, { recursive: true });
    const srtTime = (t: number) => {
      const ms = Math.max(0, Math.round(t * 1000));
      return p2(Math.floor(ms / 3600000)) + ':' + p2(Math.floor(ms / 60000) % 60) + ':' + p2(Math.floor(ms / 1000) % 60) + ',' + String(ms % 1000).padStart(3, '0');
    };
    const rows: any[] = [];
    let srtCount = 0;
    for (const id of ids) {
      const mp4 = fileFor(id);
      if (!existsSync(mp4)) continue;
      const h = hooks[id];
      const hook = String(typeof h === 'string' ? h : (h && h.hook) || '').trim();
      const label = labels[id] || id;
      const st = h && Number(h.start) > 0 ? Number(h.start) : 0;
      const secs = h && Number(h.secs) > 0 ? Number(h.secs) : 3;
      // 原片变速：包里的 mp4 是原速硬链接，不在这里重编码；字幕/配乐/配音的秒数都是
      // 变速后的成品时间轴，说明里写清楚「先在剪映里把这段变速 N×」，时间就对得上。
      const sp = h && Number(h.speed) > 0 ? Math.min(3, Math.max(0.5, Number(h.speed))) : 1;
      if (hook) {
        // SRT 用 CRLF：剪映在 Windows 上对只有 LF 的字幕偶尔会认成一行。
        writeFileSync(join(dir, label + '.srt'), '\uFEFF' + '1\r\n' + srtTime(st) + ' --> ' + srtTime(st + secs) + '\r\n' + hook + '\r\n', 'utf8');
        srtCount++;
      }
      // 硬链接：同一个盘上不占额外空间，剪映从包里拖进去也不用再翻 output/
      try { linkSync(mp4, join(dir, label + '.mp4')); } catch { /* 跨盘或已存在就算了，说明里也写了原路径 */ }
      // 配音也带进包：剪映里当独立音轨拖，位置按说明里的秒数对。
      const vFile = h && typeof h === 'object' && typeof h.voice === 'string' ? h.voice : '';
      let vOut = '';
      if (vFile) {
        const src2 = join(EL_VOICE_DIR, vFile);
        if (existsSync(src2)) {
          // 手传的配音可能是 m4a/wav，扩展名跟原文件走，不然剪映按 mp3 解会报错。
          vOut = '配音-' + label + bgmExt(vFile);
          try { linkSync(src2, join(dir, vOut)); } catch { vOut = ''; }
        }
      }
      rows.push({
        id,
        label,
        mp4: join(dir, label + '.mp4'),
        hook: hook || '',
        hookStart: st,
        hookSecs: secs,
        bgm: h && h.bgm ? String(h.bgm) : '',
        bgmStart: h && Number(h.bgmStart) > 0 ? Number(h.bgmStart) : 0,
        bgmSecs: h && Number(h.bgmSecs) > 0 ? Number(h.bgmSecs) : 0,
        voice: vOut,
        voiceStart: h && Number(h.voiceStart) > 0 ? Number(h.voiceStart) : 0,
        voiceSecs: h && Number(h.voiceSecs) > 0 ? Number(h.voiceSecs) : 0,
        speed: sp,
      });
    }
    if (!rows.length) return fail(404, '勾选的成片在 output 里找不到', 'no_files');
    writeFileSync(join(dir, 'timeline.json'), JSON.stringify({ exported_at: Date.now(), items: rows }, null, 2), 'utf8');
    const tips = [
      '剪映交付包 · ' + d.toLocaleString(),
      '',
      '用法（每条约 1 分钟）：',
      '1. 打开剪映 → 新建草稿（竖屏选 1080×1920、30fps，横屏按素材改）',
      '2. 把下面的 .mp4 拖进主轨',
      '3. 菜单「文本 → 导入字幕」选同名 .srt，字幕会按钩子时间段自动落在轨道上',
      '4. 配乐拖到音频轨，按下面写的秒数拖动/裁切，音量 20% 左右（页面上的音量滑块就是这个值）',
      '5. 字幕样式在右侧「文本 → 样式」改：建议字号 54、白色、黑色描边 3；想要花字直接换「花字」样式',
      '',
      '为什么是这种包：剪映 11 的草稿文件是加密的（Timelines/<uuid>/draft_content.json），',
      '程序写不进去；成片 + srt + 配乐是剪映在任何版本都能读的格式。',
      '',
      '—— 每条明细 ——',
    ].join('\n');
    const detail = rows.map((r, i) => {
      const lines = [(i + 1) + ') ' + r.label + '（' + r.id + '）'];
      lines.push('   成片：' + r.label + '.mp4　（原文件 ' + fileFor(r.id) + '）' + (r.speed !== 1 ? '　【设了 ' + r.speed + '× 变速：包内是原速片，先在剪映里把这段变速 ' + r.speed + '×，下面的秒数都按变速后写，就对得上】' : ''));
      if (r.hook) lines.push('   字幕：' + r.label + '.srt　钩子 ' + r.hookStart.toFixed(1) + '–' + (r.hookStart + r.hookSecs).toFixed(1) + ' 秒');
      else lines.push('   字幕：这条还没写钩子，只有成片');
      if (r.bgm) lines.push('   配乐：' + r.bgm + '　' + r.bgmStart.toFixed(1) + '–' + (r.bgmStart + (r.bgmSecs || 0)).toFixed(1) + ' 秒　（文件在 scripts/fx/bgm/）');
      if (r.voice) lines.push('   配音：' + r.voice + '　' + r.voiceStart.toFixed(1) + '–' + (r.voiceStart + (r.voiceSecs || 0)).toFixed(1) + ' 秒　（拖到音频轨，全音量）');
      return lines.join('\n');
    }).join('\n\n');
    writeFileSync(join(dir, '说明.txt'), '\uFEFF' + tips + '\n' + detail + '\n', 'utf8');
    return json({ ok: true, dir: 'output/' + '剪映包-' + stamp, files: rows.length, srt: srtCount });
  }
  // ElevenLabs：音色、额度、合成、试听文件。密钥只在服务端用，页面拿不到。
  if (m === 'GET' && p === '/api/el/voices') return elVoicesRoute();
  if (m === 'GET' && p === '/api/el/library') return elLibraryRoute(url);
  if (m === 'POST' && p === '/api/el/voice-add') return elVoiceAddRoute(req);
  if (m === 'GET' && p === '/api/el/account') {
    const res = await elFetch('/user/subscription', { timeoutMs: 12000 });
    if (!res.ok) return elFail(res);
    const raw = await res.text();
    let d: any = {};
    try { d = JSON.parse(raw); } catch { return fail(502, 'ElevenLabs 返回的不是 JSON', 'bad_upstream'); }
    return json({ used: Number(d.character_count || 0), limit: Number(d.character_limit || 0), tier: String(d.tier || '') });
  }
  if (m === 'POST' && p === '/api/el/tts') return elTtsRoute(req);
  if (m === 'GET' && p.startsWith('/api/el/file/')) {
    let name = '';
    try { name = decodeURIComponent(p.slice('/api/el/file/'.length)); } catch { return fail(400, '文件名不对', 'bad_name'); }
    if (!/^[A-Za-z0-9_.\-\u4e00-\u9fa5]+\.mp3$/.test(name)) return fail(400, '文件名不对', 'bad_name');
    const f = join(EL_VOICE_DIR, name);
    if (!existsSync(f)) return fail(404, '这个配音文件不在了', 'not_found');
    return new Response(Bun.file(f), { headers: { 'Content-Type': 'audio/mpeg' } });
  }
  // 配音库：列表（带时长）、上传手传口播、试听文件。放在 /api/fx/voice/ 通配之前。
  if (m === 'GET' && p === '/api/fx/voice') return fxVoiceList();
  if (m === 'POST' && p === '/api/fx/voice') return fxVoiceUpload(req);
  if ((m === 'GET' || m === 'DELETE') && p.startsWith('/api/fx/voice/')) {
    let name = '';
    try { name = decodeURIComponent(p.slice('/api/fx/voice/'.length)); } catch { return fail(400, '配音文件名不对', 'bad_name'); }
    if (m === 'DELETE') return fxAudioDelete(FX_VOICE_DIR, name, 'voice', url.searchParams.get('force') === '1');
    return fxVoiceFile(name);
  }
  if (m === 'GET' && p === '/api/fx/bgm') return fxBgmList();
  if (m === 'POST' && p === '/api/fx/bgm') return fxBgmUpload(req);
  // 音乐库：搜灵途的 TikTok 曲库、代下试听、入库。用 /api/fx/music 前缀，避开上面的 /api/fx/bgm/<名字> 通配。
  if (m === 'GET' && p === '/api/fx/music/search') return fxMusicSearch(url);
  if (m === 'GET' && p === '/api/fx/music/preview') return fxMusicPreview(url);
  if (m === 'POST' && p === '/api/fx/music/import') return fxMusicImport(req);
  if ((m === 'GET' || m === 'DELETE') && p.startsWith('/api/fx/bgm/')) {
    let name = '';
    try { name = decodeURIComponent(p.slice('/api/fx/bgm/'.length)); } catch { return fail(400, '配乐文件名不对', 'bad_name'); }
    if (m === 'DELETE') return fxAudioDelete(FX_BGM_DIR, name, 'bgm', url.searchParams.get('force') === '1');
    return fxBgmFile(name);
  }
  if (m === 'GET' && p.startsWith('/api/fx/preview/')) {
    const name = decodeURIComponent(p.slice('/api/fx/preview/'.length));
    if (!/^[A-Za-z0-9_.-]+\.jpg$/.test(name)) return fail(400, '预览图文件名不对', 'bad_name');
    const f = join(FX_PREVIEW_DIR, name);
    if (!existsSync(f)) return fail(404, '预览图不存在', 'not_found');
    return new Response(Bun.file(f), { headers: { 'Content-Type': 'image/jpeg' } });
  }

  if (p === '/api/videos') {
    if (m === 'GET') {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
      return upstream('/v1/videos?limit=' + limit, { timeoutMs: 70000 });
    }
    if (m === 'POST') {
      const mismatch = checkGenerationMarket(req);
      if (mismatch) return mismatch;
      const body: any = await req.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, '请求体格式不正确', 'invalid_body');
      const productContext = body.product_context;
      delete body.product_context;
      const text = JSON.stringify(body);
      const res = await upstream('/v1/videos', { method: 'POST', body: text });
      if (res.ok) {
        try {
          const job: any = JSON.parse(await res.clone().text());
          if (job && typeof job.id === 'string' && /^[A-Za-z0-9_-]+$/.test(job.id)) {
            // 产品名可能带中文，浏览器放不进请求头，页面按百分号编码传，saveMeta 里解。
            saveMeta(job.id, text, req.headers.get('x-prompt-key') || '', req.headers.get('x-market') || '', req.headers.get('x-retry-of') || '', req.headers.get('x-product') || '', productContext);
            watchJob(job.id);
          }
        } catch {}
      }
      return res;
    }
  }

  // 批量取任务记录。最近任务列表动辄两三百条，逐条 GET /meta 会让页面同时发几百个请求、像卡死一样。
  // 必须放在下面 /api/videos/(:id) 的正则之前，否则会被当成 id 叫 meta 的任务。
  if (p === '/api/videos/meta' && m === 'POST') {
    const body: any = await req.json().catch(() => ({}));
    const ids: string[] = Array.isArray(body && body.ids) ? body.ids.slice(0, 2000) : [];
    const map: Record<string, any> = {};
    for (const raw of ids) {
      const id = String(raw);
      if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
      const file = join(META_DIR, id + '.json');
      if (!existsSync(file)) continue;
      try {
        const rec = JSON.parse(readFileSync(file, 'utf8'));
        const productContext = cleanProductContext(rec.product_context, rec.product);
        map[id] = { product: rec.product || productContext?.title || '', product_context: productContext, prompt_key: rec.prompt_key || '', label: rec.label || '', market: rec.market || '', submitted_at: rec.submitted_at || 0,
          ...(rec.source === 'external_upload' ? { source: rec.source, original_name: rec.original_name, imported_at: rec.imported_at } : {}) };
      } catch {}
    }
    return json({ map });
  }

  const one = p.match(new RegExp('^/api/videos/([A-Za-z0-9_-]+)(/file|/save|/meta)?$'));
  if (one) {
    const id = one[1];
    const sub = one[2];
    if (EXTERNAL_ID.test(id)) {
      if (sub === '/meta' && m === 'GET') return jobMeta(id);
      const file = Bun.file(fileFor(id));
      if (!await file.exists()) return fail(404, '本地导入的成片不存在', 'video_missing');
      if (sub === '/file' && m === 'GET') return new Response(file, { headers: { 'Content-Type': 'video/mp4' } });
      if (sub === '/save' && m === 'POST') return json({ path: fileFor(id), bytes: file.size, existed: true });
      if (!sub && m === 'GET') return json({ id, status: 'succeeded', provider: 'external_upload' });
      return fail(405, '外部导入的成片没有上游生成任务', 'local_video');
    }
    if (!sub && m === 'GET') {
      if (isKanhai(id)) return khGet(id);
      const res = await upstream('/v1/videos/' + id);
      if (res.ok) {
        try {
          const job: any = JSON.parse(await res.clone().text());
          if (job.status === 'queued' || job.status === 'processing') watchJob(id);
          else if (job.status === 'failed' || job.status === 'succeeded') markOutcome(id, job.status === 'failed');
        } catch {}
      }
      return res;
    }
    if (!sub && m === 'DELETE') {
      if (isKanhai(id)) return fail(400, '看海没有取消任务的接口，提交后只能等它自己结束', 'cancel_unsupported');
      return upstream('/v1/videos/' + id, { method: 'DELETE' });
    }
    if (sub === '/file' && m === 'GET') {
      if (isKanhai(id)) {
        if (!loadKanhaiKey()) return noKanhaiKey();
        const res = await khOpen(id, req.headers.get('range'));
        if (!res.ok && res.status !== 206) return fail(res.status, '下载看海成片失败：HTTP ' + res.status, 'download_failed');
        const headers = new Headers({ 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' });
        for (const name of ['content-length', 'content-range']) { const v = res.headers.get(name); if (v) headers.set(name, v); }
        return new Response(res.body, { status: res.status, headers });
      }
      return streamVideo(req, id);
    }
    if (sub === '/save' && m === 'POST') {
      if (isKanhai(id)) {
        if (!loadKanhaiKey()) return noKanhaiKey();
        try { return json(await khSaveToDisk(id)); } catch (e: any) { return fail(502, String(e && e.message ? e.message : e), 'download_failed'); }
      }
      return saveVideo(id);
    }
    if (sub === '/meta' && m === 'GET') return jobMeta(id);
  }

  return fail(404, 'not found', 'not_found');
}

Bun.serve({
  hostname: '127.0.0.1',
  port: PORT,
  idleTimeout: 240,
  async fetch(req, server) {
    if (!sameOrigin(req)) return fail(403, '只接受本机页面的请求', 'forbidden');
    if (req.method === 'POST' && ['/api/pub/videos/import', '/api/pub/video-prompts', '/api/pub/script-directions'].includes(new URL(req.url).pathname)) server.timeout(req, 0);
    try {
      return await route(req);
    } catch (e: any) {
      return fail(502, String(e && e.message ? e.message : e));
    }
  },
});

console.log('视频生成页面已启动：http://127.0.0.1:' + PORT);
if (AUTO_SYNC) {
  setTimeout(() => { syncUpstream().then(logSync).catch(() => {}); }, 3000);
  setInterval(() => { syncUpstream().then(logSync).catch(() => {}); }, 10 * 60 * 1000);
}
