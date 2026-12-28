import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import MarketCatalog from './workbench-markets.js';

type Draft = {
  id: string; market: string; product: string; productId: string; images: string[];
  createdAt: string; title: string; caption: string;
};

export class DraftError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const directory = (root: string) => join(root, 'pub', 'imagetext', 'drafts');
export const imageFilePattern = /^[a-z0-9-]+\.(png|jpg|webp)$/;
const prefix = '/api/image/file/';
const idPattern = /^[a-f0-9]{32}$/;

function validMarket(market: unknown): string {
  if (typeof market !== 'string' || !MarketCatalog.get(market)) throw new DraftError(400, '请选择本批国家。');
  return market;
}

export function getImageDraft(root: string, id: string): Draft {
  const path = join(directory(root), id + '.json');
  if (!idPattern.test(id) || !existsSync(path)) throw new DraftError(404, '找不到这份图文发布草稿。');
  return JSON.parse(readFileSync(path, 'utf8'));
}

function save(root: string, draft: Draft): Draft {
  const dir = directory(root);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, randomUUID() + '.tmp');
  try {
    writeFileSync(tmp, JSON.stringify(draft), { flag: 'wx' });
    renameSync(tmp, join(dir, draft.id + '.json'));
  } finally { rmSync(tmp, { force: true }); }
  return draft;
}

export function listDrafts(root: string, queryMarket: string | null): Draft[] {
  const market = validMarket(queryMarket);
  const dir = directory(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(name => /^[a-f0-9]{32}\.json$/.test(name))
    .map(name => getImageDraft(root, name.slice(0, -5))).filter(draft => draft.market === market)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}

export function createDraft(root: string, body: any): Draft {
  const market = validMarket(body?.market);
  const product = typeof body.product === 'string' ? body.product.trim() : '';
  if (!product) throw new DraftError(400, '请填写图文使用的产品名称。');
  const productId = body.productId ?? '';
  if (typeof productId !== 'string' || (productId && !/^(?:\d{1,12}|\d{19})$/.test(productId)))
    throw new DraftError(400, '商品编号格式有误。');
  const images = body.images;
  if (!Array.isArray(images) || !images.length || images.length > 9)
    throw new DraftError(400, '请从本批已生成的图片中选择 1 至 9 张。');
  for (const src of images) {
    if (typeof src !== 'string' || !src.startsWith(prefix) || !imageFilePattern.test(src.slice(prefix.length)))
      throw new DraftError(400, '发布草稿需要工作台本地的图文图片。');
  }
  if (new Set(images).size !== images.length) throw new DraftError(400, '同一张图片不能重复加入这组图文。');
  const id = createHash('sha256').update(JSON.stringify([market, images])).digest('hex').slice(0, 32);
  if (existsSync(join(directory(root), id + '.json'))) return getImageDraft(root, id);
  for (const src of images) {
    const stat = lstatSync(join(root, 'pub', 'imagetext', src.slice(prefix.length)), { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) throw new DraftError(422, '这组图文有图片缺失，请检查本机生图文件。');
  }
  return save(root, { id, market, product, productId, images, createdAt: new Date().toISOString(), title: '', caption: '' });
}

export function updateDraft(root: string, id: string, body: any): Draft {
  const draft = getImageDraft(root, id);
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length)
    throw new DraftError(400, '请提供要保存的标题或正文。');
  for (const [field, value] of Object.entries(body)) {
    if ((field !== 'title' && field !== 'caption') || typeof value !== 'string')
      throw new DraftError(400, '仅可修改图文标题或正文。');
    draft[field] = value;
  }
  return save(root, draft);
}
