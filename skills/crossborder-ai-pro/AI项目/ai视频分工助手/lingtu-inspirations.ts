// Anonymous TikTok photo case cards from Lingtu's public browsing feed.
// The authenticated Agent search has a separate billing contract.
const origin = 'https://create.ailingtu.cn';
const caseId = /^[a-zA-Z0-9_-]{1,80}$/;
const MiB = 1024 * 1024;
type CaseContext = { title: string, highlights: string[], body: string, contentType: string, sourceUrl: string };
type Card = CaseContext & { id: string, coverUrl: string };
type Page = { cases: Card[], total: number, page: number, pages: number };
const pages = new Map<number, { expires: number, value: Page }>();
const sources = new Map<string, { url: string, context: CaseContext }>();
const covers = new Map<string, Blob>();
const downloads = new Map<string, Promise<Blob>>();
let coverBytes = 0;

export class InspirationError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message); this.status = status; this.code = code;
  }
}

export async function readLingtuResponse(response: Response, limit: number) {
  if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > limit) {
    await response.body?.cancel();
    throw new Error('unavailable');
  }
  const reader = response.body.getReader();
  const bytes: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > limit) { await reader.cancel(); throw new Error('too large'); }
      bytes.push(new Uint8Array(chunk.value));
    }
  } finally { reader.releaseLock(); }
  return new Blob(bytes);
}

async function readPublic(url: string, limit: number) {
  const response = await fetch(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15000) });
  return readLingtuResponse(response, limit);
}

function shortText(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function editorHighlights(value: unknown): string[] {
  // The public feed numbers its editorial observations (①②③), not the original slides.
  return shortText(value, 3200).split(/[①-⑳]|\r?\n/u)
    .map(part => part.trim().replace(/[；;]$/, '').slice(0, 400))
    .filter(Boolean).slice(0, 8);
}

function cardOf(item: any): Card | null {
  if (item?.mediaType !== 'image' || typeof item.id !== 'string' || !caseId.test(item.id)
      || typeof item.title !== 'string' || !item.title.trim()) return null;
  let image: URL;
  try { image = new URL(item.images?.[0]?.url); } catch { return null; }
  if (image.origin !== 'https://share.link2.cn' || image.username || image.password
      || !image.pathname.startsWith('/baokuan/')) return null;
  if (sources.get(item.id)?.url !== image.href) {
    const old = covers.get(item.id);
    if (old) { coverBytes -= old.size; covers.delete(item.id); }
  }
  const link = typeof item.originalUrl === 'string' && /^https:\/\/www\.tiktok\.com\/@[\w.-]+\/photo\/\d+\/?$/.test(item.originalUrl)
    ? item.originalUrl : origin + '/cases/' + item.id;
  const context = { title: shortText(item.title, 240), highlights: editorHighlights(item.highlights),
    body: shortText(item.body, 1800), contentType: shortText(item.contentType, 120), sourceUrl: link };
  sources.delete(item.id);
  sources.set(item.id, { url: image.href, context });
  while (sources.size > 8192) sources.delete(sources.keys().next().value!);
  return { ...context, id: item.id, coverUrl: '/api/image/inspirations/cover?id=' + item.id };
}

export async function listInspirations(q: string, page: number) {
  if (!Number.isSafeInteger(page) || page < 1 || typeof q !== 'string' || q.length > 500)
    throw new InspirationError(400, 'bad_inspiration_query', '请输入有效的页码和筛选词。');
  let result = pages.get(page);
  if (!result || result.expires <= Date.now()) {
    const url = new URL('/api/cases', origin);
    url.search = new URLSearchParams({ inspiration: 'tk-photo', hasCover: '1', sort: 'date-desc', page: String(page) }).toString();
    try {
      const raw = JSON.parse(await (await readPublic(url.href, 4 * MiB)).text());
      if (!Array.isArray(raw.items) || !Number.isSafeInteger(raw.pages) || !Number.isSafeInteger(raw.page)
          || !Number.isSafeInteger(raw.total)) throw new Error('invalid public list');
      const cases = raw.items.map(cardOf).filter((x: Card | null): x is Card => x !== null);
      result = { expires: Date.now() + 300_000, value: { cases, page: raw.page, pages: raw.pages, total: raw.total } };
      pages.delete(page); pages.set(page, result);
      while (pages.size > 64) pages.delete(pages.keys().next().value!);
    } catch {
      throw new InspirationError(502, 'inspiration_list_unavailable', '暂时读不到灵途公开案例列表，请稍后重试。');
    }
  }
  const value = result.value;
  const needle = q.trim().toLocaleLowerCase();
  return { ...value, cases: value.cases.filter(c => !needle || c.title.toLocaleLowerCase().includes(needle)),
    hasMore: value.page < value.pages, filterScope: 'page' };
}

export function caseImageMime(head: Buffer) {
  if (head.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (head[0] === 255 && head[1] === 216 && head[2] === 255) return 'image/jpeg';
  if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

async function fetchCover(id: string, url: string) {
  try {
    const blob = await readPublic(url, 12 * MiB);
    const mime = caseImageMime(Buffer.from(await blob.slice(0, 12).arrayBuffer()));
    if (!mime) throw new Error('unsupported image');
    const value = blob.slice(0, blob.size, mime);
    if (sources.get(id)?.url === url) {
      covers.set(id, value); coverBytes += value.size;
      while (coverBytes > 48 * MiB || covers.size > 160) {
        const key = covers.keys().next().value!;
        coverBytes -= covers.get(key)!.size; covers.delete(key);
      }
    }
    return value;
  } catch {
    throw new InspirationError(502, 'inspiration_cover_unavailable', '无法读取该案例的公开封面，请刷新案例列表重试。');
  }
}

function listedSource(id: string) {
  const source = typeof id === 'string' && caseId.test(id) ? sources.get(id) : undefined;
  if (!source) throw new InspirationError(404, 'inspiration_not_listed', '请先从灵途公开列表中选择案例。');
  return source;
}

export function inspirationContext(id: string): CaseContext {
  return listedSource(id).context;
}

export async function inspirationCover(id: string): Promise<Blob> {
  const { url } = listedSource(id);
  const cached = covers.get(id);
  if (cached) return cached;
  let pending = downloads.get(url);
  if (!pending) {
    pending = fetchCover(id, url).finally(() => downloads.delete(url));
    downloads.set(url, pending);
  }
  return pending;
}
