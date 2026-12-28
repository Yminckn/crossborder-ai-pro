import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const native = '/api/pub/';
const videoKey = /^[A-Za-z0-9_-]+$/;
const rejected = new Set(['CANCELLED', 'FAILED', 'SUBMIT_FAILED', 'PRE_CHECK_REJECTED']);
const occupied = r => ['created', 'creating', 'unknown'].includes(r.status) && !rejected.has(r.remoteStatus);
const exampleProfile = {
  channel: 'shop',
  account: { id: 'DEMO_ACCOUNT', creatorId: 'DEMO_CREATOR', username: 'DEMO_ONLY' },
  product: { productId: 'DEMO_PRODUCT', title: 'Clear full-cover umbrella', source: 'SHOP' },
  tz: 'America/New_York', hours: [12, 19], dailyPerAccount: 1, minGapMin: 90, jitterMin: 0,
};

function checkProfile(p) {
  if (!['shop', 'business'].includes(p?.channel)) throw new Error('请选择发布渠道 shop 或 business');
  if (p.visibleTraceCode !== undefined && typeof p.visibleTraceCode !== 'boolean') throw new Error('visibleTraceCode 需要布尔值');
  for (const key of ['id', 'creatorId', 'username']) {
    if (typeof p.account?.[key] !== 'string' || !p.account[key].trim()) throw new Error('需要发布账号的 ' + key + '（字符串）');
  }
  if (p.channel === 'shop' && (!p.product?.productId || typeof p.product.productId !== 'string'
    || !p.product.title?.trim() || !['SHOP', 'SHOWCASE'].includes(p.product.source))) throw new Error('需要真实商品 ID、购物车标题和商品来源 SHOP/SHOWCASE');
  if (p.channel === 'shop' && Array.from(p.product.title).length > 30) throw new Error('购物车标题最多 30 个字符');
  if (!p.tz) throw new Error('请选择排期时区');
  new Intl.DateTimeFormat('en', { timeZone: p.tz });
  if (!Array.isArray(p.hours) || !p.hours.length || p.hours.some(h => !Number.isInteger(h) || h < 0 || h > 23)) throw new Error('请选择 0–23 之间的发布整点');
  for (const [key, min, max] of [['dailyPerAccount', 1, 20], ['minGapMin', 1, 720], ['jitterMin', 0, 120], ['globalDailyCap', 0, 500]]) {
    if (p[key] !== undefined && (!Number.isInteger(p[key]) || p[key] < min || p[key] > max)) throw new Error('无效的排期设置 ' + key);
  }
}

async function responseData(response) {
  const data = await response?.json().catch(() => null);
  if (!response?.ok || !data) {
    const error = new Error(data?.error?.message || '分工助手返回异常，HTTP ' + (response?.status ?? '无响应'));
    error.code = data?.error?.code;
    throw error;
  }
  return data;
}

async function liveClient({ workbenchRoot, baseUrl = ('http://127.0.0.1:' + Number(process.env.CB_VIDEO_PORT || 8787)) }) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)
    || base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw new Error('需要分工助手本机服务地址');
  const call = async (route, body) => responseData(await fetch(new URL(route, base), {
    method: body === undefined ? 'GET' : 'POST', redirect: 'error',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(route === native + 'publish-one' ? 600000 : 90000),
  }));
  const health = await call('/api/workspace/health');
  if (health.app !== 'video-workbench' || health.mode !== 'live' || health.sandbox !== false ||
    !health.root || path.relative(await realpath(workbenchRoot), await realpath(health.root)) !== '') {
    throw new Error('分工助手实际运行目录或模式与配置不一致');
  }
  return call;
}

function localDate(epochMs, timeZone) {
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone }).format(epochMs);
}

function nextDate(ymd) {
  const d = new Date(ymd + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function schedulingConflict(draft, live, limits) {
  const day = localDate(draft.scheduledAt, draft.scheduledTz);
  const dated = live.filter(r => Number.isFinite(r.scheduledAt));
  const today = dated.filter(r => localDate(r.scheduledAt, draft.scheduledTz) === day);
  if (limits.globalDailyCap && today.length >= limits.globalDailyCap) return '该日全局发布数量已满';
  if (today.filter(r => String(r.creatorId) === draft.creatorId).length >= limits.dailyPerAccount) return '该账号当天发布数量已满';
  if (dated.some(r => String(r.creatorId) === draft.creatorId && Math.abs(r.scheduledAt - draft.scheduledAt) < limits.minGapMin * 60000)) return '该账号发布间隔不足';
  return '';
}

// 分工助手的 /api/pub/plan 用市场中文名（美国/英国…）核对账号国家，而路由层给的是 ISO 代码，需要对齐。
async function localizedAccount(profile, workbenchRoot) {
  const account = profile?.account;
  const country = String(account?.country || '');
  if (!workbenchRoot || !/^[A-Z]{2}$/.test(country)) return account;
  const { default: MarketCatalog } = await import(pathToFileURL(path.join(workbenchRoot, 'workbench-markets.js')).href);
  const market = MarketCatalog?.get?.(profile.market);
  if (!market) return account;
  const region = market.key === 'uk' ? 'GB' : String(market.key).toUpperCase();
  if (region !== country) return account;
  return { ...account, country: market.name };
}

async function planDraft(call, { videoId, traceCode, title, profile, workbenchRoot }, liveRecords, rehearsal) {
  if (!videoKey.test(videoId || '') || !/^[A-Za-z0-9_-]{1,32}$/.test(traceCode || '')) throw new Error('视频 ID 或截图编号不合法');
  if (!title?.trim()) throw new Error('请提供要发布的标题');
  const limits = { dailyPerAccount: profile.dailyPerAccount ?? 3, minGapMin: profile.minGapMin ?? 90, globalDailyCap: profile.globalDailyCap ?? 0 };
  const horizon = localDate(Date.now(), profile.tz);
  let startDate = profile.routeDate || horizon;
  if (profile.routeDate && (!Number.isInteger(profile.routeAt) || localDate(profile.routeAt, profile.tz) !== profile.routeDate ||
      profile.routeAt < Date.now() + 60 * 60000 || !Array.isArray(profile.occupancy))) throw new Error('账号排期已过期或缺少当日占用信息');
  let hours = profile.hours;
  let draft;
  for (let i = 0; i < 40; i++) {
    const result = await call(native + 'plan', {
      accounts: [await localizedAccount(profile, workbenchRoot)], channel: profile.channel, product: profile.product,
      videos: [videoId], tz: profile.tz, hours, startDate, jitterMin: profile.jitterMin ?? 15,
      ...limits, isAiGenerated: true,
    });
    if (result.drafts?.length !== 1) throw new Error('分工助手没有给该成片排出可用时间');
    const candidate = result.drafts[0];
    if (profile.routeDate) {
      candidate.scheduledAt = profile.routeAt;
      const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: profile.tz, hourCycle: 'h23', hour: '2-digit' }).format(candidate.scheduledAt));
      const occupied = profile.occupancy.map(r => ({ ...r, scheduledAt: r.capacityAt || r.scheduledAt }));
      if (!profile.hours.includes(hour) || schedulingConflict(candidate, occupied, limits)) throw new Error('账号选定时段的配额已用完或间隔冲突');
      draft = candidate;
      break;
    }
    const candidateDate = localDate(candidate.scheduledAt, profile.tz);
    if ((Date.parse(candidateDate) - Date.parse(horizon)) / 86400000 >= 14) break;
    const conflict = schedulingConflict(candidate, liveRecords, limits);
    if (conflict && conflict !== '该账号发布间隔不足') {
      startDate = nextDate(candidateDate);
      hours = profile.hours;
      continue;
    }
    if (conflict || candidate.scheduledAt < Date.now() + 61 * 60000) {
      const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: profile.tz, hourCycle: 'h23', hour: '2-digit' }).format(candidate.scheduledAt));
      hours = hours.filter(h => h > hour);
      startDate = candidateDate;
      if (!hours.length) { hours = profile.hours; startDate = nextDate(candidateDate); }
      continue;
    }
    draft = candidate;
    break;
  }
  if (!draft) throw new Error('未来 14 天的排期均已占用');
  const digest = createHash('sha256').update(JSON.stringify([traceCode, videoId, profile.account.creatorId])).digest('hex').slice(0, 24);
  draft.id = (rehearsal ? 'sim_' : 'p_') + digest;
  draft.title = (profile.visibleTraceCode ?? rehearsal) ? '[' + traceCode + '] ' + title.trim() : title.trim();
  // Native cleanDraft drops extra fields. Keep the limits on our checkpoint for a last-minute ledger check.
  draft.releaseLimits = limits;
  const validation = await call(native + 'dryrun', { drafts: [draft], limits });
  if (validation.okCount !== 1 || validation.total !== 1 || validation.batchErrors?.length) {
    throw new Error('分工助手草稿校验失败 ' + JSON.stringify([validation.batchErrors, validation.items?.[0]?.errors]));
  }
  return { draft, validation, submitted: false };
}

export async function rehearsePublisher({ workbenchRoot, runDir, videoId, videoPath, traceCode, title, profile = exampleProfile }) {
  checkProfile(profile);
  if (!videoKey.test(videoId || '')) throw new Error('视频 ID 不合法');
  await mkdir(runDir, { recursive: true });
  const root = await mkdtemp(path.join(runDir, 'publisher-'));
  const outputDir = path.join(root, 'output');
  await mkdir(outputDir);
  await copyFile(videoPath, path.join(outputDir, videoId + '.mp4'));
  // 工作台按成片 meta 的 market 核对国家；演练目录同样要有一份，否则 dryrun 会判「未标国家」。
  await mkdir(path.join(root, 'meta'), { recursive: true });
  await writeFile(path.join(root, 'meta', videoId + '.json'), JSON.stringify({
    id: videoId, market: profile.market || 'us', product: profile.product?.title || '', request: { prompt: 'rehearsal fixture' },
  }));
  const { handlePublisher } = await import(pathToFileURL(path.join(workbenchRoot, 'publisher.ts')).href);
  const allowed = new Set(['approved', 'plan', 'dryrun'].map(k => native + k));
  const call = async (route, body) => {
    if (!allowed.has(route)) throw new Error('不支持的演练路由');
    const url = new URL(route, 'http://rehearsal.invalid');
    const req = new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return responseData(await handlePublisher(req, url, { root, outputDir }));
  };
  await call(native + 'approved', { id: videoId, approved: true });
  return { ...await planDraft(call, { videoId, traceCode, title, profile, workbenchRoot }, [], true), simulatorRoot: root };
}

function checkCapacity(ledger) {
  if (!Array.isArray(ledger.items) || !Number.isInteger(ledger.realCap) || ledger.realCap < 0) throw new Error('无法读取灵途本机数量上限');
  const live = ledger.items.filter(occupied);
  if (ledger.realCap && live.length >= ledger.realCap) throw new Error('灵途累计占用 ' + live.length + ' 条，已达 real_cap ' + ledger.realCap);
  return live;
}

export async function preflightPublisher(options) {
  const { profile } = options;
  checkProfile(profile);
  if (Object.values(profile.account).some(v => /^DEMO_/i.test(v)) || /^DEMO_/i.test(profile.product?.productId || '')) throw new Error('请先绑定实际发布账号和商品');
  const call = await liveClient(options);
  const config = await call(native + 'config');
  if (!config.has_key) throw new Error('分工助手尚未配置灵途凭据');
  const ledger = await call(native + 'published');
  const records = checkCapacity(ledger);
  return { occupied: records.length, realCap: ledger.realCap };
}

export async function prepareLivePublication(options) {
  await preflightPublisher(options);
  const call = await liveClient(options);
  const live = checkCapacity(await call(native + 'published'));
  if (live.some(r => r.videoId === options.videoId && String(r.creatorId) === options.profile.account.creatorId)) throw new Error('此视频在目标账号已有记录，请先对账');
  return planDraft(call, options, live, false);
}

export async function submitLivePublication(options) {
  const { draft, confirm } = options;
  let dispatched = false;
  try {
    if (confirm !== true || !/^p_[0-9a-f]{24}$/.test(draft?.id || '')) throw new Error('真实提交需要发布指令和正式草稿');
    const call = await liveClient(options);
    const ledger = await call(native + 'published');
    const prior = ledger.items.filter(r => r.draftId === draft.id && r.videoId === draft.videoId);
    if (prior.length === 1) return { record: prior[0], submitted: false, recovered: true };
    if (prior.length > 1 || ledger.items.some(r => occupied(r) && r.videoId === draft.videoId && String(r.creatorId) === draft.creatorId)) {
      throw Object.assign(new Error('该账号已有此成片的发布记录，请先对账'), { safeToReplan: false });
    }
    const live = checkCapacity(ledger);
    const conflict = schedulingConflict(draft, live, draft.releaseLimits || { dailyPerAccount: 3, minGapMin: 90, globalDailyCap: 0 });
    if (conflict) throw new Error('排期已被占用，需重新排期：' + conflict);
    if (draft.scheduledAt < Date.now() + 60 * 60000) throw new Error('排期距离现在不足一小时，需重新排期');
    dispatched = true;
    const response = await call(native + 'publish-one', { draft, confirm: true });
    if (!response.ok || !response.record) throw new Error('灵途提交结果未确认，请对账');
    return { record: response.record, submitted: true, recovered: false };
  } catch (error) {
    const beforeCreate = ['not_confirmed', 'draft_invalid', 'not_approved', 'too_soon', 'cap_reached', 'empty_video',
      'presign_failed', 'presign_no_fileid', 'bad_upload_url', 'put_failed', 'confirm_failed'];
    error.safeToReplan ??= !dispatched || beforeCreate.includes(error.code);
    throw error;
  }
}

function remoteRows(data) {
  if (Array.isArray(data)) return data;
  for (const key of ['list', 'records', 'items', 'rows', 'data']) if (Array.isArray(data?.[key])) return data[key];
  throw new Error('灵途记录列表返回未知结构');
}

function exactId(value) {
  if (typeof value === 'string') return value.trim();
  return Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
}

async function findRemoteMatches(call, draft) {
  // Remote search accepts 100 UTF-16 units; page display uses 40. post/create keeps the full title.
  const prefix = /^\[[A-Za-z0-9_-]{1,32}\]/.exec(draft.title)?.[0];
  const title = prefix ?? draft.title.slice(0, 100).replace(/[\uD800-\uDBFF]$/, '');
  const query = new URLSearchParams({ title, creatorUsername: draft.username, pageSize: '200' });
  const matches = [];
  let received = 0;
  let previousSignature;
  for (let page = 1; page <= 1000; page++) {
    query.set('pageNumber', String(page));
    const { data } = await call(native + 'posts?' + query);
    const entries = remoteRows(data);
    received += entries.length;
    const signature = JSON.stringify(entries.map(r => r.postId ?? r.id));
    if (entries.length && signature === previousSignature) return { matches, complete: false };
    previousSignature = signature;
    matches.push(...entries.filter(r => r.title === draft.title &&
      Number(r.scheduledAt ?? r.scheduleTime) === draft.scheduledAt &&
      (r.creatorId != null ? exactId(r.creatorId) === draft.creatorId : (r.creatorUsername ?? r.username) === draft.username) &&
      (!r.platform || r.platform === (draft.channel === 'business' ? 'TIKTOK_BUSINESS' : 'TIKTOK_SHOP'))));
    if (matches.length > 1) break;
    const total = Number(data?.total ?? data?.totalCount);
    if (!entries.length) return { matches, complete: !(total > received || data?.hasMore === true) };
    if (Number.isFinite(total) ? received >= total : (!data?.hasMore && entries.length < 200)) break;
    if (page === 1000) return { matches, complete: false };
  }
  return { matches, complete: true };
}

export async function reconcilePublication(options) {
  const { draft } = options;
  const call = await liveClient(options);
  const ledger = await call(native + 'published');
  const records = ledger.items.filter(r => r.draftId === draft.id && r.videoId === draft.videoId);
  if (records.length > 1) return { record: null, state: 'unresolved', reason: 'ambiguous', candidateCount: records.length, published: false };
  const local = records[0];
  let postId = exactId(local?.postId);
  let candidate;
  if (local?.status === 'failed' && !local.postId) return { record: local, state: 'failed', reason: 'create_failed', published: false };
  if (!postId) {
    const { matches, complete } = await findRemoteMatches(call, draft);
    if (!complete || matches.length !== 1) return { record: local || null, state: 'unresolved',
      reason: matches.length > 1 ? 'ambiguous' : (complete ? 'not_found' : 'incomplete_search'), candidateCount: matches.length, published: false };
    candidate = matches[0];
    postId = exactId(candidate.postId ?? candidate.id);
  }
  if (!postId) return { record: local || null, state: 'unresolved', reason: 'missing_id', published: false };
  const detail = (await call(native + 'post?' + new URLSearchParams({ postId }))).data;
  const remoteStatus = String(detail?.status ?? '');
  if (!remoteStatus || (detail?.postId != null && exactId(detail.postId) !== postId)) throw new Error('灵途详情缺少状态或任务 ID 不一致');
  const published = ['COMPLETED', 'SUCCESS'].includes(remoteStatus);
  const state = published ? 'published' : rejected.has(remoteStatus) ? 'failed' : 'scheduled';
  let platformPostId = exactId(detail.platformPostId) || exactId(candidate?.platformPostId) || exactId(local?.platformPostId);
  let lookupError;
  if (published && !platformPostId && !candidate) {
    // Some post/detail versions omit platformPostId. Native statistics gets it from post/pageList.
    try {
      const { data } = await call(native + 'posts?' + new URLSearchParams({ postId, pageSize: '1', pageNumber: '1' }));
      const row = remoteRows(data).find(r => exactId(r.postId ?? r.id) === postId);
      platformPostId = exactId(row?.platformPostId);
    } catch (e) { lookupError = e.message; }
  }
  return { record: { ...local, draftId: draft.id, videoId: draft.videoId, username: draft.username, creatorId: draft.creatorId,
    title: draft.title, scheduledAt: draft.scheduledAt, postId, remoteStatus, ...(platformPostId && { platformPostId }) },
    state, published, ...(platformPostId && { platformPostId }), ...(lookupError && { lookupError }) };
}
