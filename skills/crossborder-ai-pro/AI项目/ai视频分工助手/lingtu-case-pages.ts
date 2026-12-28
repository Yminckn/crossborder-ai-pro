import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { downloadGeneratedImage } from './image-download.ts';
import { loadCaseKey } from './lingtu-case-config.ts';
import { caseImageMime, inspirationContext, inspirationCover, InspirationError, readLingtuResponse } from './lingtu-inspirations.ts';

type Source = 'official' | 'manual' | 'preview';
type Album = { files: string[], revision: string, complete: boolean, source: Source, checked: number, originalCaption: string };
type ManualPage = { page?: number, media_type?: string, data?: string };
const maxImageBytes = 12 * 1024 * 1024;
const loads = new Map<string, Promise<ReturnType<typeof view>>>();

function folder(root: string, id: string) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) {
    throw new InspirationError(400, 'bad_inspiration', '灵途案例编号无效。');
  }
  return join(root, 'materials', 'lingtu-photo-cases', 'case-' + id);
}

function readAlbum(dir: string): Album | null {
  const index = join(dir, 'album.json');
  if (!existsSync(index)) return null;
  const album = JSON.parse(readFileSync(index, 'utf8'));
  if (!Array.isArray(album.files) || !album.files.length || !album.files.every((s: string) => /^[a-f0-9]{64}\.(?:png|jpeg|webp)$/.test(s))) {
    throw new InspirationError(500, 'case_storage_error', '本地案例图片清单无法读取。');
  }
  return album;
}

function storeImage(dir: string, bytes: Buffer, declaredMime?: string) {
  const mime = caseImageMime(bytes);
  if (!mime || (declaredMime && mime !== declaredMime) || bytes.length > maxImageBytes) {
    throw new InspirationError(400, 'invalid_case_image', '请选择 12 MB 以内的 PNG、JPEG 或 WebP 图片。');
  }
  const filename = createHash('sha256').update(bytes).digest('hex') + '.' + mime.slice(6);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, filename);
  if (!existsSync(path)) {
    const tmp = join(dir, randomUUID() + '.tmp');
    writeFileSync(tmp, bytes);
    renameSync(tmp, path);
  }
  return filename;
}

function commit(dir: string, files: string[], source: Source, complete: boolean, originalCaption = '') {
  const revision = createHash('sha256').update(JSON.stringify([files, source, complete, originalCaption])).digest('hex');
  const album: Album = { files, revision, complete, source, checked: Date.now(), originalCaption };
  const tmp = join(dir, randomUUID() + '.tmp');
  writeFileSync(tmp, JSON.stringify(album), 'utf8');
  renameSync(tmp, join(dir, 'album.json'));
  return album;
}

function view(id: string, album: Album, message = '') {
  const count = album.files.length;
  const info = album.complete ? '已载入灵途收录的全部 ' + count + ' 张图片。'
    : album.source === 'manual' ? '已恢复本机保存的 ' + count + ' 张参考图。'
    : '目前已取得 ' + count + ' 张参考图。';
  return { revision: album.revision, complete: album.complete, source: album.source, originalCaption: album.originalCaption,
    message: [info, message].filter(Boolean).join(' '),
    images: album.files.map((_, index) => ({ page: index + 1, url: '/api/image/inspirations/page?' +
      new URLSearchParams({id, page: String(index + 1), revision: album.revision}).toString() })) };
}

async function officialImage(url: string) {
  // Trusted first-party image store; keep credentials exclusively on the detail request.
  const u = new URL(url);
  if (u.origin === 'https://share.link2.cn' && !u.username && !u.password && u.pathname.startsWith('/baokuan/')) {
    const response = await fetch(u.href, {redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(18000)});
    return Buffer.from(await (await readLingtuResponse(response, maxImageBytes)).arrayBuffer());
  }
  // Lingtu's documented image URLs can also point at other public media origins.
  return (await downloadGeneratedImage(url)).bytes;
}

async function loadPages(root: string, id: string, dir: string) {
  let album = readAlbum(dir);
  if (!album) inspirationContext(id);
  // Reuse immutable bytes immediately and occasionally refresh the catalogue.
  if (album?.complete && Date.now() - album.checked < 24 * 3600000 && album.files.every(file => existsSync(join(dir, file)))) return view(id, album);
  const key = loadCaseKey(root);
  let message = '可配置灵途创作 API Key 自动读取详情中的全部图片，或在此补充内页。';
  if (key) {
    try {
      const response = await fetch('https://create.ailingtu.cn/api/agent/cases/' + id + '?format=json', {
        headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
        credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(18000)
      });
      message = '灵途详情暂时无法读取，请稍后重新载入。';
      if (response.status === 401 || response.status === 403) message = '灵途详情授权失败，请核对灵途创作 API Key。';
      const data = JSON.parse(await (await readLingtuResponse(response, 4 * 1024 * 1024)).text());
      if (data.id !== id || data.mediaType !== 'image' || !Array.isArray(data.images) || !data.images.length) throw new Error('invalid case response');
      const caption = typeof data.body === 'string' ? data.body.trim().slice(0, 2000) : '';
      const files: string[] = [];
      for (const image of data.images) {
        if (typeof image?.url !== 'string') throw new Error('invalid case media');
        files.push(storeImage(dir, await officialImage(image.url)));
      }
      if (data.coverOnly !== true) return view(id, commit(dir, files, 'official', true, caption));
      // The user may have saved additional slides while the official request was in flight.
      const current = readAlbum(dir);
      const preview = current && (current.source !== 'preview' || current.files.length > files.length)
        ? current : commit(dir, files, 'preview', false, caption);
      return view(id, preview, '灵途详情标为封面预览，可补充后续内页。');
    } catch {
      // A partial or failed refresh must preserve all pages the user already has.
      album = readAlbum(dir) ?? album;
    }
  }
  if (!album) {
    const cover = await inspirationCover(id);
    const filename = storeImage(dir, Buffer.from(await cover.arrayBuffer()));
    album = readAlbum(dir) ?? commit(dir, [filename], 'preview', false);
  }
  return view(id, album, message);
}

export async function getCasePages(root: string, id: string) {
  const dir = folder(root, id);
  let pending = loads.get(dir);
  if (!pending) {
    pending = loadPages(root, id, dir).finally(() => loads.delete(dir));
    loads.set(dir, pending);
  }
  return pending;
}

function selectedAlbum(dir: string, revision: string) {
  const album = readAlbum(dir);
  if (!album || !revision || album.revision !== revision) {
    throw new InspirationError(409, 'case_pages_changed', '案例图片已变更，请重新载入后再继续。');
  }
  return album;
}

export function saveCasePages(root: string, id: string, input: { revision: string, innerImages: ManualPage[] }) {
  const dir = folder(root, id);
  const album = selectedAlbum(dir, input?.revision);
  if (album.complete) throw new InspirationError(409, 'case_pages_official', '该案例已载入全部灵途原图。');
  if (!Array.isArray(input?.innerImages)) throw new InspirationError(400, 'invalid_case_images', '请选择要保存的连续内页。');
  const files = [album.files[0]];
  for (const item of input.innerImages) {
    if (Number.isInteger(item?.page) && item.page! >= 2 && item.page! <= album.files.length) {
      files.push(album.files[item.page! - 1]);
    } else {
      const data = item?.data;
      if (typeof data !== 'string' || !data.length || data.length > Math.ceil(maxImageBytes / 3) * 4 ||
          !/^[a-zA-Z0-9+/]+={0,2}$/.test(data) || !['image/png','image/jpeg','image/webp'].includes(String(item?.media_type))) {
        throw new InspirationError(400, 'invalid_case_image', '内页内容无效，请重新选择图片。');
      }
      files.push(storeImage(dir, Buffer.from(data, 'base64'), item.media_type));
    }
  }
  return view(id, commit(dir, files, files.length === 1 ? 'preview' : 'manual', false, album.originalCaption));
}

function asBlob(dir: string, name: string) {
  return new Blob([readFileSync(join(dir, name))], { type: 'image/' + name.split('.').at(-1) });
}

export function readCasePage(root: string, id: string, page: number, revision: string) {
  const dir = folder(root, id);
  const album = selectedAlbum(dir, revision);
  if (!Number.isSafeInteger(page) || page < 1 || page > album.files.length) throw new InspirationError(404, 'case_page_missing', '没有这一张案例图。');
  return asBlob(dir, album.files[page - 1]);
}

export function casePageBlobs(root: string, id: string, revision: string) {
  const dir = folder(root, id);
  return selectedAlbum(dir, revision).files.map(file => asBlob(dir, file));
}
