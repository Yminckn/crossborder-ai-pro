// 妙手店铺在售商品与采集箱资料走本机服务，签名 CDN 链接留在后端。
import { createHash } from 'node:crypto';

export class ProductError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const idPattern = /^(?:\d{1,12}|\d{19})$/;
const productImages = new Map<string, { urls: string[], expires: number }>();
const REF_LIMIT = 20 * 1024 * 1024;
const trustedDomains = ['ttcdn-us.com', 'tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokcdn-eu.com',
  'byteoversea.com', 'ibytedtos.com', 'byteimg.com', 'alicdn.com'];

function imageAddress(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' && !u.port && !u.username && !u.password &&
        trustedDomains.some(host => u.hostname === host || u.hostname.endsWith('.' + host))) return u.href;
  } catch {}
  return '';
}

const referenceKey = (address: string) => createHash('sha256').update(address).digest('hex').slice(0, 32);

export async function loadProduct(id: string) {
  if (!idPattern.test(id)) throw new ProductError(400, 'bad_id', '请输入 19 位 TikTok 商品 ID 或妙手采集箱 ID。');
  let response: Response, data: any;
  try {
    const port = Number(process.env.CB_ERP_PORT || 18791);
    const health = await fetch('http://127.0.0.1:' + port + '/api/health', {redirect:'error',signal:AbortSignal.timeout(2400)});
    const who:any = await health.json();
    if (!health.ok || !process.env.CB_ERP_DIR || who.service !== 'miaoshou-local' || who.workspace !== process.env.CB_ERP_DIR) throw new Error('工作区不匹配');
    response = await fetch('http://127.0.0.1:' + Number(process.env.CB_ERP_PORT || 18791) + '/api/product/detail?id=' + id,
      { redirect: 'error', signal: AbortSignal.timeout(60000) });
    data = await response.json();
  } catch {
    throw new ProductError(503, 'miaoshou_unavailable', '妙手本地服务未响应，请启动妙手自动化并检查登录状态。');
  }
  if (!response.ok || !data?.ok) {
    throw new ProductError(response.ok ? 502 : response.status, data?.code || 'miaoshou_error',
      String(data?.message || '妙手未返回商品详情。').slice(0, 400));
  }
  const { source, detailId } = data;
  const isShopMatch = source === 'shop' && id.length === 19 && detailId === id;
  const isCollectMatch = source === 'collect' && typeof detailId === 'string' &&
    /^\d{1,12}$/.test(detailId) && (id.length === 19 || detailId === id);
  if (!isShopMatch && !isCollectMatch)
    throw new ProductError(502, 'miaoshou_error', '妙手返回的商品来源或编号与查询不符。');
  const urls: string[] = [];
  const preview = (raw: unknown) => {
    const address = imageAddress(raw);
    if (!address) return '';
    let index = urls.indexOf(address);
    if (index === -1) { index = urls.length; urls.push(address); }
    return '/api/image/miaoshou/reference?detailId=' + detailId + '&index=' + index + '&key=' + referenceKey(address);
  };
  const images = Array.from(new Set<string>((Array.isArray(data.images) ? data.images : []).map(preview).filter(Boolean)));
  const skus = (Array.isArray(data.skus) ? data.skus : []).filter((sku: any) => typeof sku?.name === 'string').map((sku: any) => {
    const image = preview(sku.image);
    return image ? { name: sku.name, image } : { name: sku.name };
  });
  productImages.delete(detailId);
  productImages.set(detailId, { urls, expires: Date.now() + 60 * 60 * 1000 });
  if (productImages.size > 128) productImages.delete(productImages.keys().next().value!);
  return { ok: true, source, detailId, title: String(data.title || ''), description: String(data.description || ''),
    attrs: data.attrs && typeof data.attrs === 'object' ? data.attrs : {}, images, skus };
}

async function fetchPhoto(address: string): Promise<Blob> {
  const signal = AbortSignal.timeout(30000);
  let url = address;
  for (let redirects = 0; redirects <= 3; redirects++) {
    const r = await fetch(url, { redirect: 'manual', signal });
    if (r.status >= 300 && r.status < 400) {
      const location = r.headers.get('location');
      await r.body?.cancel();
      url = location ? imageAddress(new URL(location, url).href) : '';
      if (!url) break;
      continue;
    }
    if (!r.ok || !r.body || Number(r.headers.get('content-length')) > REF_LIMIT) {
      await r.body?.cancel();
      break;
    }
    const reader = r.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > REF_LIMIT) { await reader.cancel(); throw new Error('too large'); }
      chunks.push(new Uint8Array(value));
    }
    const raw = new Blob(chunks);
    const head = Buffer.from(await raw.slice(0, 12).arrayBuffer());
    let mime = '';
    if (head.length >= 12 && head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') mime = 'image/webp';
    else if (head.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) mime = 'image/png';
    else if (head[0] === 255 && head[1] === 216 && head[2] === 255) mime = 'image/jpeg';
    if (!mime) throw new ProductError(422, 'reference_unavailable', '该参考图格式无法识别，请选择 JPEG、PNG 或 WebP 商品图。');
    return raw.slice(0, raw.size, mime);
  }
  throw new Error('photo unavailable');
}

export async function referenceImage(ref: { detailId?: unknown, index?: unknown, key?: unknown } | null) {
  if (!ref || typeof ref.detailId !== 'string' || !idPattern.test(ref.detailId) ||
      typeof ref.index !== 'number' || !Number.isSafeInteger(ref.index) || ref.index < 0 ||
      typeof ref.key !== 'string' || !/^[0-9a-f]{32}$/.test(ref.key))
    throw new ProductError(400, 'bad_reference', '所选图片无效，请重新获取妙手商品并选择参考图。');
  const cached = productImages.get(ref.detailId);
  const address = cached?.urls[ref.index];
  if (!cached || cached.expires <= Date.now() || !address || referenceKey(address) !== ref.key)
    throw new ProductError(409, 'reference_expired', '商品图片已更新，请重新获取妙手商品并选择参考图。');
  try { return await fetchPhoto(address); }
  catch (e) {
    if (e instanceof ProductError) throw e;
    throw new ProductError(502, 'reference_unavailable', '无法下载该商品参考图，请重新获取商品刷新图片链接后再试。');
  }
}
