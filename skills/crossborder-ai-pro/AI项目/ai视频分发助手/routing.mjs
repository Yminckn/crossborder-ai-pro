import {marketCode,verifyZone,zones} from './regions.mjs';
import { fileURLToPath as localPath } from 'node:url';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openApi, survey } from './live-check.mjs';

const excluded = new Set(['FAILED', 'SUBMIT_FAILED', 'PRE_CHECK_REJECTED', 'CANCELLED']);
const completed = new Set(['COMPLETED', 'SUCCESS', 'PUBLISHED']);
const username = v => String(v || '').trim().replace(/^@/, '').toLowerCase();
const id = v => typeof v === 'string' ? v.trim() : Number.isSafeInteger(v) ? String(v) : '';
const error = (code, message) => Object.assign(new Error(message), { code });
// 灵途的 post/pageList 偶发单页 90s 不回，整批发布会被判成「历史未读完整」而中止。
// 单页失败重试，避免读历史这一步把已经生成好的成片卡住。
const retryRead = async (fn, times = 3) => {
  let last;
  for (let i = 0; i < times; i++) {
    try { return await fn(); } catch (e) { last = e; if (i < times - 1) await new Promise(r => setTimeout(r, 2000 * (i + 1))); }
  }
  throw last;
};
const zoneFormat = tz => new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute:'2-digit', hourCycle: 'h23', timeZone: tz,
});
function wall(ms, fmt) {
  const parts = Object.fromEntries(fmt.formatToParts(ms).map(p => [p.type, p.value]));
  return { day: parts.year + '-' + parts.month + '-' + parts.day, hour: Number(parts.hour), minute:Number(parts.minute) };
}
function millis(v) {
  if (v == null || v === '') return 0;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
  return typeof v === 'string' && /(?:Z|[+-]\d\d:?\d\d)$/i.test(v) ? Date.parse(v) || 0 : 0;
}

function candidates(all, allowlist, region) {
  const same = all.filter(a => a.country === region);
  if (allowlist === undefined) return same.sort((a, b) => username(a.username).localeCompare(username(b.username), 'en'));
  if (!Array.isArray(allowlist) || !allowlist.length) throw error('invalid_allowlist', '指定的账号名单为空');
  const out = [];
  for (const item of allowlist) {
    if (typeof item !== 'string' || !/^@?[a-zA-Z0-9._]{1,64}$/.test(item.trim())) throw error('invalid_allowlist', '账号名不完整，需确认截图中的完整用户名');
    const matches = all.filter(a => username(a.username) === username(item));
    if (matches.length !== 1 || matches[0].country !== region) throw error('invalid_allowlist', '名单账号没有唯一有效的 '+region+' 授权，账号 ' + item);
    if (!out.includes(matches[0])) out.push(matches[0]);
  }
  return out;
}

function mergeHistory(remote, local, reservations) {
  const out = [], postIds = new Set(), draftIds = new Set(), remoteKeys = new Map();
  function normalized(raw) {
    return { postId: id(raw.postId), draftId: id(raw.draftId), creatorId: id(raw.creatorId),
      username: username(raw.creatorUsername || raw.username), scheduledAt: millis(raw.scheduledAt || raw.scheduleTime),
      title: String(raw.title || ''), status: String(raw.remoteStatus || raw.status || '').toUpperCase(), publishedAt: millis(raw.publishedAt) };
  }
  const key = r => r.username && r.title && r.scheduledAt ? JSON.stringify([r.username, r.title, r.scheduledAt]) : '';
  for (const raw of remote) {
    if (raw.materialType && String(raw.materialType).toUpperCase() !== 'VIDEO') continue;
    const r = normalized(raw);
    if (!r.postId) r.postId = id(raw.id);
    if (r.postId) { if (postIds.has(r.postId)) continue; postIds.add(r.postId); }
    const k = key(r);
    if (k) remoteKeys.set(k, (remoteKeys.get(k) || 0) + 1);
    out.push(r);
  }
  for (const raw of [...local, ...reservations]) {
    const r = normalized(raw);
    if (r.draftId && draftIds.has(r.draftId)) continue;
    if (r.draftId) draftIds.add(r.draftId);
    if (r.postId && postIds.has(r.postId)) continue;
    if (!r.postId && remoteKeys.get(key(r)) === 1) { remoteKeys.delete(key(r)); continue; }
    if (r.postId) postIds.add(r.postId);
    out.push(r);
  }
  return out.filter(r => !excluded.has(r.status)).map(r => ({ ...r, capacityAt: (completed.has(r.status) && r.publishedAt) || r.scheduledAt }));
}

const clockCache = new Map();
function timestamps(date, fmt, hours, now, latestMinute = 1439) {
  const key = JSON.stringify([date,fmt.resolvedOptions().timeZone,hours,Math.ceil(now/60000),latestMinute]);
  if(clockCache.has(key)) return clockCache.get(key);
  const midnight = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) throw error('bad_date', '无效的排期日期');
  // Translate wall-clock hours by walking actual instants. This also covers both DST folds.
  const slots = [];
  for (let stamp = midnight - 15 * 3600000; stamp < midnight + 39 * 3600000; stamp += 60000) {
    if (stamp < now + 61 * 60000) continue;
    const w = wall(stamp, fmt);
    if (w.day === date && hours.includes(w.hour) && w.hour*60+w.minute<=latestMinute) slots.push({ stamp, hour: w.hour });
  }
  if(clockCache.size>=96)clockCache.delete(clockCache.keys().next().value);
  clockCache.set(key,slots);
  return slots;
}

export function selectRoute({ profile = {}, accounts, remote, local = [], reservations = [], date, allowlist, now = Date.now(), draft }) {
  const market=marketCode(profile.market||'us');
  if (!market) throw error('unsupported_market', '尚未支持该市场');
  verifyZone(market,profile.tz || zones[market]);
  const fmt = zoneFormat(profile.tz || zones[market]);
  const targetDay = date ?? profile.routeDate ?? wall(now, fmt).day;
  const today = wall(now, fmt).day;
  const dayOffset = (Date.parse(targetDay) - Date.parse(today)) / 86400000;
  if (!Number.isInteger(dayOffset) || dayOffset < 0 || dayOffset >= 14) throw error('bad_date', '排期日期超出原生排期的未来 14 天');
  const roster = candidates(accounts, allowlist, market.toUpperCase());
  if (!roster.length) throw error('no_market_accounts', '没有地区明确的对应站点有效账号');
  if (new Set(roster.map(a => username(a.username))).size !== roster.length || new Set(roster.map(a => a.creatorId)).size !== roster.length) throw error('ambiguous_accounts', '站点名单含重复账号身份，需核对授权');
  const records = mergeHistory(remote, local, reservations.filter(r => !draft || r.draftId !== draft.id));
  const hours = profile.hours ?? Array.from({ length: 24 }, (_, i) => i);
  const slots = timestamps(targetDay, fmt, hours, now, profile.latestMinute);
  // 上限默认 3 条，可由 dailyPerAccount 调到更高（如每号 4 条）。
  const max = profile.dailyPerAccount ?? 3;
  const related = new Map(roster.map(a => [a.creatorId, []]));
  let overall = 0;
  for (const r of records) {
    const byId = roster.find(a => a.creatorId === r.creatorId);
    const byName = roster.find(a => username(a.username) === r.username);
    const onDay = r.capacityAt && wall(r.capacityAt, fmt).day === targetDay;
    if (onDay || !r.capacityAt) overall++;
    if (!r.username && !r.creatorId && (!r.capacityAt || onDay)) throw error('unknown_owner', '有发布记录缺少账号身份，无法核实当日数量');
    for (const a of new Set([byId, byName])) if (a) related.get(a.creatorId).push(r);
  }
  const counts = Object.fromEntries(roster.map(a => [a.username, related.get(a.creatorId).filter(r => !r.capacityAt || wall(r.capacityAt, fmt).day === targetDay).length]));
  if (profile.accountPriority === 'least-used') {
    roster.sort((a, b) => counts[a.username] - counts[b.username]);
  }
  for (const account of roster) {
    if (draft && (draft.creatorId !== account.creatorId || username(draft.username) !== username(account.username))) continue;
    const used = counts[account.username];
    if (used >= max || (profile.globalDailyCap > 0 && overall >= profile.globalDailyCap)) continue;
    const booked = related.get(account.creatorId);
    if (booked.some(r => !r.capacityAt)) continue;
    const times = booked.flatMap(r => [r.capacityAt, r.scheduledAt]).filter(Boolean).map(at => ({ at, ...wall(at, fmt) }));
    const gap = (profile.minGapMin ?? 90) * 60000;
    const hourGap = Math.max(2, Math.ceil(((profile.minGapMin ?? 90) + 59) / 60));
    // publisher.ts planSlots excludes adjacent hours, expanding the interval for larger gaps.
    const available = slots.filter(s => (!draft || draft.scheduledAt === s.stamp) &&
      times.every(t => Math.abs(t.at - s.stamp) >= gap && (t.day !== targetDay || Math.abs(t.hour - s.hour) >= hourGap)));
    if (!available.length) continue;
    const first = available[0];
    const sameHour = available.filter(s => s.hour === first.hour);
    const minutes = new Intl.DateTimeFormat('en-US', { timeZone: profile.tz || zones[market], minute: 'numeric' });
    const preferredMinute = 30 + (Math.random() * 2 - 1) * (profile.jitterMin ?? 15);
    const slot = sameHour.reduce((a, b) => Math.abs(Number(minutes.format(b.stamp)) - preferredMinute) < Math.abs(Number(minutes.format(a.stamp)) - preferredMinute) ? b : a);
    const occupancy = records.filter(r => [r.scheduledAt, r.capacityAt].some(at => at && Math.abs(at - slot.stamp) < 2 * 86400000))
      .map(({ creatorId, scheduledAt, capacityAt }) => ({ creatorId, scheduledAt, capacityAt }));
    return { account, date: targetDay, scheduledAt: slot.stamp, used, remaining: max - used, counts, records: occupancy };
  }
  throw Object.assign(error('accounts_full', targetDay + ' 已没有满足账号日限额、提前量和间隔的时段'), { counts, date: targetDay });
}

export async function readRouting(options) {
  const channel = options.profile?.channel ?? 'business';
  const get = await openApi(options);
  const listing = await survey({ ...options, channel });
  const workbench = options.workbenchRoot ?? localPath(new URL('../ai视频分工助手', import.meta.url));
  await import(pathToFileURL(path.join(workbench, 'account-schedule.js')).href);
  const history = await globalThis.AccountSchedule.collectPages((pageNumber, pageSize) => retryRead(() => get('/api/pub/posts', { pageNumber, pageSize })));
  if (!history.complete) throw error('incomplete_history', '灵途发布历史未读完整：' + history.warning);
  const ledger = await get('/api/pub/published');
  if (!Array.isArray(ledger.items)) throw error('invalid_ledger', '分工助手本机发布台账格式异常');
  return { accounts: listing[channel].accounts, remote: history.items, local: ledger.items };
}

export function selectAvailableRoute(options) {
  if (!options.nextAvailable) return selectRoute(options);
  const fmt = zoneFormat(options.profile?.tz || zones[marketCode(options.profile?.market||'us')]);
  const today = wall(options.now ?? Date.now(), fmt).day;
  const begin = options.date ?? options.profile?.routeDate ?? today;
  let lastError;
  for (let offset = 0; offset < 14; offset++) {
    const noon = Date.parse(begin + 'T12:00:00Z') + offset * 86400000;
    if (!Number.isFinite(noon)) throw error('bad_date', '无效的排期日期');
    const date = new Date(noon).toISOString().slice(0, 10);
    if (lastError && Date.parse(date) - Date.parse(today) >= 14 * 86400000) break;
    try { return selectRoute({ ...options, date }); }
    catch (e) { if (e.code !== 'accounts_full') throw e; lastError = e; }
  }
  throw Object.assign(error('accounts_full', '原生排期范围内已没有符合要求的时段'), { counts: lastError?.counts });
}

export async function routePublication(options) {
  return selectAvailableRoute({ ...options, ...await readRouting(options) });
}

export async function assertRoutedDraft(options) {
  const { draft, profile } = options;
  if (draft.channel !== profile.channel || draft.scheduledTz !== profile.tz) throw error('draft_route', '草稿的渠道或时区与发布偏好不符');
  return selectRoute({ ...options, ...await readRouting(options), date: wall(draft.scheduledAt, zoneFormat(draft.scheduledTz)).day });
}
