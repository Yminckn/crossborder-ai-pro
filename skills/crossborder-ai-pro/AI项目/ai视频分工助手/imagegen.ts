// 生图（用户配置的 GPT 第三方接口，OpenAI 兼容）：地址、密钥、型号存 image.json（在 .gitignore 里），也可用环境变量 IMAGE_API_KEY / IMAGE_API_BASE / IMAGE_MODEL。
// 密钥只在本机后端用，不返回给页面、不写日志；生成的图存 pub/imagetext/（在 .gitignore 里）。接口路径 /v1/images/generations 是按 OpenAI 兼容写的，还没用真实密钥验证。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadProduct, ProductError, referenceImage } from './miaoshou_image.ts';
import { createDraft, DraftError, imageFilePattern, listDrafts, updateDraft } from './image-drafts.ts';
import { downloadGeneratedImage } from './image-download.ts';
import { listInspirations, inspirationCover, InspirationError } from './lingtu-inspirations.ts';
import { createCarouselPlan, CarouselPlanError } from './carousel-plan.ts';
import { getCasePages, saveCasePages, readCasePage } from './lingtu-case-pages.ts';
import { caseKeyStatus, saveCaseKey } from './lingtu-case-config.ts';

type Ctx = { root: string };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const fail = (status: number, message: string, code = 'image_error') => json({ error: { message, type: 'image_error', code } }, status);
const maskKey = (k: string) => (k.length > 12 ? k.slice(0, 4) + '...' + k.slice(-4) : '****');
const trimSlash = (u: string) => { while (u.endsWith('/')) u = u.slice(0, -1); return u; };
const cfgFile = (ctx: Ctx) => join(ctx.root, 'image.json');
const outDir = (ctx: Ctx) => join(ctx.root, 'pub', 'imagetext');
const IMAGE_LIKE = /image|dall|flux|draw|midjourney/i;
const SIZES = ['1024x1024', '1024x1536', '1536x1024', 'auto'];

function validBase(u: string): boolean {
  try { const x = new URL(u); return x.protocol === 'https:' || (x.protocol === 'http:' && (x.hostname === '127.0.0.1' || x.hostname === 'localhost')); } catch { return false; }
}
function readCfgFile(ctx: Ctx): any { try { return JSON.parse(readFileSync(cfgFile(ctx), 'utf8')); } catch { return {}; } }
function loadCfg(ctx: Ctx) {
  const f = readCfgFile(ctx);
  return {
    base_url: trimSlash(String(process.env.IMAGE_API_BASE || f.base_url || '').trim()),
    api_key: String(process.env.IMAGE_API_KEY || f.api_key || '').trim(),
    model: String(process.env.IMAGE_MODEL || f.model || '').trim(),
  };
}
const upstreamErr = (e: any) => fail(502, '连接生图服务失败：' + String(e && e.message ? e.message : e).slice(0, 150), 'image_unreachable');
const httpErr = (status: number, data: any) => fail(status, '生图服务返回 HTTP ' + status + (data && data.error && data.error.message ? '：' + String(data.error.message).slice(0, 120) : ''), 'image_http_' + status);
const productFailure = (e: unknown) => e instanceof ProductError
  ? fail(e.status, e.message, e.code)
  : fail(502, '妙手商品资料获取失败，请重新获取商品后再试。', 'miaoshou_error');
const inspirationFailure = (e: unknown) => e instanceof InspirationError
  ? fail(e.status, e.message, e.code)
  : fail(502, '灵途案例暂时无法读取，请重新打开案例列表。', 'inspiration_unavailable');

export async function handleImage(req: Request, url: URL, ctx: Ctx): Promise<Response | null> {
  const p = url.pathname;
  const m = req.method;
  if (!p.startsWith('/api/image/')) return null;

  if (p === '/api/image/carousel-plan') {
    if (m !== 'POST') return fail(405, '图文策划请使用 POST。', 'method_not_allowed');
    try { return json(await createCarouselPlan(ctx, await req.json().catch(() => null))); }
    catch (e) {
      if (e instanceof CarouselPlanError || e instanceof InspirationError || e instanceof ProductError) return fail(e.status, e.message, e.code);
      return fail(502, '图文策划失败，请稍后重试。', 'carousel_plan_error');
    }
  }

  if (p === '/api/image/inspirations/config') {
    if (m === 'GET') return json(caseKeyStatus(ctx.root));
    if (m !== 'POST') return fail(405, '只支持读取和保存', 'bad_method');
    if (!req.headers.get('Content-Type')?.includes('application/json') ||
        (req.headers.get('Origin') && req.headers.get('Origin') !== url.origin))
      return fail(403, '请从本机工作台设置中保存。', 'bad_origin');
    const body = await req.json().catch(() => null);
    const key = typeof body?.api_key === 'string' ? body.api_key.trim() : '';
    if (!/^[\x21-\x7e]{8,2048}$/.test(key)) return fail(400, '请输入完整的灵途创作 API Key。', 'bad_creation_key');
    try { return json(saveCaseKey(ctx.root, key)); }
    catch { return fail(500, '灵途创作 Key 未能保存，请检查当前系统用户的凭据存储。', 'creation_key_storage'); }
  }
  if (p === '/api/image/inspirations/pages' || p === '/api/image/inspirations/page') {
    const id = url.searchParams.get('id') || '';
    try {
      if (p.endsWith('/pages')) {
        if (m === 'GET') return json(await getCasePages(ctx.root, id));
        if (m === 'POST') return json(await saveCasePages(ctx.root, id, await req.json().catch(() => null)));
      } else if (m === 'GET') {
        const photo = await readCasePage(ctx.root, id, Number(url.searchParams.get('page')), url.searchParams.get('revision') || '');
        return new Response(photo, { headers: { 'Content-Type': photo.type, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' } });
      }
      return fail(405, '不支持该请求方式。', 'bad_method');
    } catch (e) { return inspirationFailure(e); }
  }
  if (m === 'GET' && p === '/api/image/inspirations') {
    try { return json(await listInspirations(url.searchParams.get('q') || '', Number(url.searchParams.get('page') ?? 1))); }
    catch (e) { return inspirationFailure(e); }
  }
  if (m === 'GET' && p === '/api/image/inspirations/cover') {
    try {
      const cover = await inspirationCover(url.searchParams.get('id') || '');
      return new Response(cover, { headers: { 'Content-Type': cover.type, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' } });
    } catch (e) { return inspirationFailure(e); }
  }

  if (p === '/api/image/drafts' || p.startsWith('/api/image/drafts/')) {
    try {
      if (p === '/api/image/drafts' && m === 'GET') return json({ drafts: listDrafts(ctx.root, url.searchParams.get('market')) });
      if (m !== 'POST') return fail(405, '此草稿操作不支持该请求方式。', 'method_not_allowed');
      const body = await req.json().catch(() => null);
      const draft = p === '/api/image/drafts' ? createDraft(ctx.root, body) : updateDraft(ctx.root, p.slice('/api/image/drafts/'.length), body);
      return json({ draft });
    } catch (e) {
      if (e instanceof DraftError) return fail(e.status, e.message, 'image_draft_error');
      return fail(500, '本地图文草稿读写失败，请重试。', 'image_draft_storage');
    }
  }

  if (m === 'GET' && p === '/api/image/miaoshou') {
    try { return json(await loadProduct(url.searchParams.get('detailId') || '')); }
    catch (e) { return productFailure(e); }
  }
  if (m === 'GET' && p === '/api/image/miaoshou/reference') {
    const index = url.searchParams.get('index') || '';
    try {
      const image = await referenceImage({ detailId: url.searchParams.get('detailId'),
        index: /^\d+$/.test(index) ? Number(index) : -1, key: url.searchParams.get('key') });
      return new Response(image, { headers: { 'Content-Type': image.type, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' } });
    } catch (e) { return productFailure(e); }
  }

  if (p === '/api/image/config') {
    if (m === 'POST') {
      const b: any = await req.json().catch(() => ({}));
      const f = readCfgFile(ctx);
      const base = trimSlash(String(b.base_url || f.base_url || '').trim());
      if (!validBase(base)) return fail(400, '生图地址必须以 https:// 开头（本机 127.0.0.1 / localhost 除外）', 'bad_image_base');
      const newKey = String(b.api_key || '').trim();
      if (newKey && (newKey.length < 8 || newKey.includes(' '))) return fail(400, '生图密钥格式不对', 'invalid_key');
      if (!newKey && f.api_key && base !== trimSlash(String(f.base_url || ''))) return fail(400, '地址和已保存的不一样，已存的密钥不会发给新地址，请把这个地址对应的密钥填上', 'key_base_mismatch');
      const out = { base_url: base, api_key: newKey || String(f.api_key || ''), model: String(b.model != null ? b.model : (f.model || '')).trim().slice(0, 100) };
      const tmp = cfgFile(ctx) + '.tmp';
      writeFileSync(tmp, JSON.stringify(out, null, 2));
      renameSync(tmp, cfgFile(ctx));
    }
    const c = loadCfg(ctx);
    return json({ has_key: !!c.api_key, key_hint: c.api_key ? maskKey(c.api_key) : '', base_url: c.base_url, model: c.model, from_env: !!(process.env.IMAGE_API_KEY || process.env.IMAGE_API_BASE || process.env.IMAGE_MODEL) });
  }

  if (p === '/api/image/models') {
    const c = loadCfg(ctx);
    if (!c.api_key) return fail(400, '还没有配置生图密钥', 'no_image_key');
    let res: Response;
    try { res = await fetch(c.base_url + '/v1/models', { headers: { Authorization: 'Bearer ' + c.api_key, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(30000) }); } catch (e: any) { return upstreamErr(e); }
    const text = await res.text();
    let data: any = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) return httpErr(res.status, data);
    const arr: any[] = data && Array.isArray(data.data) ? data.data : Array.isArray(data) ? data : [];
    const all = Array.from(new Set<string>(arr.map((x: any) => (typeof x === 'string' ? x : x && x.id != null ? String(x.id) : '')).filter(Boolean))).sort().slice(0, 500);
    return json({ models: all, image_like: all.filter(id => IMAGE_LIKE.test(id)) });
  }

  if (m === 'POST' && p === '/api/image/generate') {
    const c = loadCfg(ctx);
    const b: any = await req.json().catch(() => ({}));
    const model = String(b.model || c.model || '').trim();
    const prompt = String(b.prompt || '').trim().slice(0, 4000);
    if (!c.api_key) return fail(400, '还没有配置生图密钥', 'no_image_key');
    if (!model) return fail(400, '还没有选择生图模型', 'no_image_model');
    if (!prompt) return fail(400, '提示词不能为空', 'no_prompt');
    const n = Math.max(1, Math.min(4, Math.floor(Number(b.n) || 1)));
    const size = SIZES.includes(String(b.size)) ? String(b.size) : '1024x1536';
    const headers: Record<string, string> = { Authorization: 'Bearer ' + c.api_key, Accept: 'application/json' };
    let endpoint = '/v1/images/generations';
    let body: string | FormData;
    if ('reference' in b || 'inspirationId' in b) {
      const inputs: { photo: Blob; role: string }[] = [];
      if ('reference' in b) {
        try { inputs.push({ photo: await referenceImage(b.reference), role: 'product' }); }
        catch (e) { return productFailure(e); }
      }
      if ('inspirationId' in b) {
        try { inputs.push({ photo: await inspirationCover(b.inspirationId), role: 'inspiration' }); }
        catch (e) { return inspirationFailure(e); }
      }
      endpoint = '/v1/images/edits';
      body = new FormData();
      const field = inputs.length === 1 ? 'image' : 'image[]';
      for (const { photo, role } of inputs) {
        body.append(field, photo, role + '.' + photo.type.slice('image/'.length));
      }
      for (const [field, value] of Object.entries({ model, prompt, n, size })) body.append(field, String(value));
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({ model, prompt, n, size });
    }
    let res: Response;
    try { res = await fetch(c.base_url + endpoint, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(300000) }); } catch (e: any) { return upstreamErr(e); }
    const text = await res.text();
    let data: any = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) return httpErr(res.status, data);
    const items: any[] = data && Array.isArray(data.data) ? data.data : [];
    mkdirSync(outDir(ctx), { recursive: true });
    const stamp = randomUUID();
    const images: any[] = [];
    for (const [i, it] of items.entries()) {
      if (it && typeof it.b64_json === 'string' && it.b64_json.length > 100) {
        const name = stamp + '-' + (i + 1) + '.png';
        writeFileSync(join(outDir(ctx), name), Buffer.from(it.b64_json, 'base64'));
        images.push({ file: name, url: '/api/image/file/' + name });
      } else if (it && typeof it.url === 'string' && it.url.startsWith('https://')) {
        let cached;
        try { cached = await downloadGeneratedImage(it.url); } catch {}
        if (cached) {
          const name = stamp + '-' + (i + 1) + '.' + cached.extension;
          writeFileSync(join(outDir(ctx), name), cached.bytes);
          images.push({ file: name, url: '/api/image/file/' + name, remote: it.url });
        } else {
          images.push({ remote: it.url });
        }
      }
    }
    if (!images.length) return fail(502, '生图服务没有返回图片，返回内容开头：' + text.slice(0, 160), 'no_image_returned');
    return json({ images, model, size, n });
  }

  if (m === 'GET' && p.startsWith('/api/image/file/')) {
    const name = p.slice('/api/image/file/'.length);
    if (!imageFilePattern.test(name)) return fail(400, '文件名不合法', 'bad_name');
    const f = join(outDir(ctx), name);
    if (!existsSync(f)) return fail(404, '图片不存在', 'not_found');
    const type = name.endsWith('.jpg') ? 'image/jpeg' : name.endsWith('.webp') ? 'image/webp' : 'image/png';
    return new Response(readFileSync(f), { headers: { 'Content-Type': type, 'Cache-Control': 'no-store' } });
  }

  return fail(404, '没有这个接口', 'not_found');
}
