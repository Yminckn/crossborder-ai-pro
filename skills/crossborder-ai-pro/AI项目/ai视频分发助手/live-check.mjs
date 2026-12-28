import { fileURLToPath as localPath } from 'node:url';
import path from 'node:path';
import { realpath } from 'node:fs/promises';

const project = localPath(new URL('../ai视频分工助手', import.meta.url));
const authSources = { shop: 'TIKTOK_SHOP_CREATOR', business: 'TIKTOK_BUSINESS_ACCOUNT_API' };

export async function openApi({ baseUrl = ('http://127.0.0.1:' + Number(process.env.CB_VIDEO_PORT || 8787)), workbenchRoot = project }) {
  const origin = new URL(baseUrl);
  if (origin.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) ||
    origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('选择核验需要分工助手本机地址');
  const get = async (route, query) => {
    const url = new URL(route, origin);
    if (query) url.search = new URLSearchParams(query).toString();
    const res = await fetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(90000) });
    const value = await res.json().catch(() => null);
    if (!res.ok || !value || (value.code !== undefined && value.code !== 0)) {
      throw new Error('灵途只读核验失败 ' + (value?.error?.message || value?.message || 'HTTP ' + res.status));
    }
    return value;
  };
  const health = await get('/api/workspace/health');
  if (health.app !== 'video-workbench' || health.sandbox !== false || health.mode !== 'live' || !health.root ||
    path.relative(await realpath(workbenchRoot), await realpath(health.root)) !== '') throw new Error('当前端口未连接指定的正式分工助手');
  return get;
}

function rows(data) {
  if (Array.isArray(data)) return data;
  for (const k of ['list', 'records', 'items', 'rows', 'products', 'data']) if (Array.isArray(data?.[k])) return data[k];
  throw new Error('灵途返回的列表格式无法识别');
}

// The workbench parses the provider's JSON before returning it. Large numeric IDs can
// already be rounded here; only the provider's original string can establish identity.
function idString(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

const handle = v => typeof v === 'string' ? v.trim().replace(/^@/, '').toLowerCase() : '';

const regionNames = new Map();
for (const locale of ['zh-CN', 'en']) {
  const names = new Intl.DisplayNames(locale, { type: 'region', fallback: 'none' });
  for (let i = 65; i <= 90; i++) for (let j = 65; j <= 90; j++) {
    const iso = String.fromCharCode(i, j), name = names.of(iso);
    if (name) { regionNames.set(name.toLowerCase(), iso); regionNames.set(iso.toLowerCase(), iso); }
  }
}
for (const [name, code] of [['usa', 'US'], ['u.s.', 'US'], ['u.s.a.', 'US'], ['美区', 'US'], ['美国区', 'US'], ['美国账号', 'US'],
  ['united states of america', 'US'], ['us_cross', 'US'], ['us_local', 'US'], ['uk', 'GB'], ['英国', 'GB'], ['欧盟', 'EU']]) regionNames.set(name, code);

export function classifyCountry(raw) {
  const countries = new Set();
  let unknownField = false;
  for (const k of ['selectionRegion', 'registerRegion', 'oauthRegion', 'country', 'countryCode', 'region', 'regionCode', 'market']) {
    const value = raw[k];
    if (value == null || value === '') continue;
    const code = regionNames.get(String(value).trim().toLowerCase());
    if (code) countries.add(code); else unknownField = true;
  }
  for (const tags of [raw.tagNames, raw.tags, raw.labels, raw.accountTags, raw.tagName]) {
    for (const item of Array.isArray(tags) ? tags : [tags]) {
      const value = typeof item === 'string' ? item : item?.name;
      for (const tag of String(value || '').split(/[,，;；、|/]/)) {
        const code = regionNames.get(tag.trim().toLowerCase());
        if (code) countries.add(code);
      }
    }
  }
  return unknownField || countries.size !== 1 ? (countries.size ? 'conflict' : 'unknown') : [...countries][0];
}

function accountView(raw, channel) {
  if (raw?.valid === false || raw?.valid === 'false' || raw?.valid === 0 || raw?.valid === '0' ||
    (raw?.authSource != null && raw.authSource !== authSources[channel])) return null;
  const username = raw.username || raw.creatorUsername || raw.nickname || '';
  return { id: idString(raw.id), creatorId: idString(raw.creatorId), username: String(username), country: classifyCountry(raw) };
}

async function* accountPages(get, channel) {
  const seen = new Set();
  let received = 0;
  for (let pageNumber = 1; pageNumber <= 1000; pageNumber++) {
    const r = await get('/api/pub/accounts', { channel, pageSize: '200', pageNumber: String(pageNumber) });
    const list = rows(r.data);
    const signature = JSON.stringify(list.map(x => [x.id, x.creatorId]));
    if (list.length && seen.has(signature)) throw new Error('账号列表重复返回上一页，无法核验全部授权账号');
    seen.add(signature);
    yield list;
    received += list.length;
    const total = Number(r.data?.total ?? r.data?.totalCount);
    if (Number.isFinite(total) && received >= total) return;
    const more = r.data?.hasMore ?? r.data?.hasNext;
    if (more === false || more === 0) return;
    if (list.length === 0 || (list.length < 200 && !more && !(total > received))) return;
  }
  throw new Error('授权账号超出助手的可查询页数');
}

async function findAccount(get, profile) {
  const { channel, account } = profile;
  if (!Object.hasOwn(authSources, channel)) throw new Error('请选择 shop 或 business 渠道');
  if (![account?.id, account?.creatorId, account?.username].every(v => typeof v === 'string' && v.trim())) throw new Error('账号 ID、creatorId、账号名均需以字符串配置');
  let unsafeId = false;
  for await (const page of accountPages(get, channel)) {
    for (const raw of page) {
      const row = accountView(raw, channel);
      if (!row) continue;
      if (!row.id || !row.creatorId) { unsafeId = true; continue; }
      if (row.id === account.id && row.creatorId === account.creatorId && handle(row.username) === handle(account.username)) return row;
    }
  }
  throw new Error('选定渠道没有与账号 ID、creatorId、账号名同时匹配的有效授权' + (unsafeId ? '；部分账号 ID 缺失或以可能丢失精度的数字返回' : ''));
}

function nextToken(r) {
  for (const obj of [r.data, r]) {
    for (const k of ['nextPageToken', 'next_page_token', 'nextToken', 'next_token', 'pageToken', 'page_token', 'nextCursor', 'cursor']) {
      const value = obj?.[k];
      if (value != null && value !== '') {
        const token = idString(value);
        if (!token || token.length > 500) throw new Error('商品翻页标记精度或长度超出助手可用范围');
        return token;
      }
    }
  }
  return null;
}

async function findProduct(get, account, product) {
  if (typeof product?.productId !== 'string' || !product.productId.trim() || !['SHOP', 'SHOWCASE'].includes(product.source)) throw new Error('挂车需要字符串商品 ID 和来源 SHOP/SHOWCASE');
  const source = product.source.toLowerCase();
  const query = { id: account.id, source, pageSize: '50' };
  const seenTokens = new Set();
  let unsafeId = false;
  let received = 0;
  while (true) {
    const r = await get('/api/pub/products', query);
    const list = rows(r.data);
    for (const row of list) {
      const id = idString(row.productId ?? row.product_id ?? row.id);
      if (!id) { unsafeId = true; continue; }
      if (id !== product.productId || (['SHOP', 'SHOWCASE'].includes(row.source) && row.source !== product.source)) continue;
      return { productId: id, source: product.source, title: String(row.title ?? row.name ?? row.productName ?? row.product_name ?? '') };
    }
    received += list.length;
    const more = r.data?.hasMore ?? r.data?.has_more ?? r.data?.hasNext;
    if (more === false || more === 0) break;
    const token = nextToken(r);
    if (!token) {
      if (more || Number(r.data?.total) > received) throw new Error('商品清单尚未读完，但灵途没有返回可用的下一页标记');
      if (list.length >= 50 && !(Number(r.data?.total) <= received)) throw new Error('当前页未找到所选商品；该页已满，灵途没有返回下一页标记');
      break;
    }
    if (seenTokens.has(token)) throw new Error('商品翻页标记重复，无法核实所选商品');
    seenTokens.add(token);
    query.pageToken = token;
  }
  throw new Error('选定账号的 ' + product.source + ' 清单中找不到该商品 ID' + (unsafeId ? '；部分商品 ID 缺失或以可能丢失精度的数字返回' : ''));
}

export async function verifyAccountProduct(options) {
  const { profile } = options;
  const get = await openApi(options);
  const account = await findAccount(get, profile);
  if (!account.country || account.country !== String(profile.market||'us').toUpperCase()) throw new Error('账号地区与目标站点不符');
  const product = profile.channel === 'shop' ? await findProduct(get, account, profile.product) : null;
  return { channel: profile.channel, account, product };
}

export async function survey(options = {}) {
  const get = await openApi(options);
  const result = {};
  const channels = options.channel ? [options.channel] : Object.keys(authSources);
  for (const channel of channels) {
    if (!Object.hasOwn(authSources, channel)) throw new Error('请选择 shop 或 business 渠道');
    const accounts = [];
    let incomplete = 0;
    for await (const page of accountPages(get, channel)) {
      for (const raw of page) {
        const a = accountView(raw, channel);
        if (!a) continue;
        if (!a.id || !a.creatorId || !handle(a.username)) { incomplete++; continue; }
        accounts.push(a);
      }
    }
    result[channel] = { accounts, total: accounts.length, incomplete };
  }
  return result;
}
