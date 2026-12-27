// Read-only aggregation of provider publishing records; no publishing or storage side effects.
(function (scope) {
  'use strict';
  const DONE = new Set(['COMPLETED', 'SUCCESS']);
  const PENDING = new Set(['WAITING_SUBMIT', 'PENDING', 'PROCESSING']);
  const EXCLUDED = new Set(['FAILED', 'SUBMIT_FAILED', 'PRE_CHECK_REJECTED', 'CANCELLED']);
  const dict = () => Object.create(null);
  const safeId = value => (typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : '');
  const username = value => String(value || '').trim().replace(/^@/, '').toLowerCase();
  const identity = row => safeId(row && row.postId) ? 'post:' + safeId(row.postId) : safeId(row && row.id) ? 'id:' + safeId(row.id) : 'row:' + JSON.stringify(row);
  const positiveInt = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
  const nonnegativeInt = value => value !== null && value !== undefined && value !== '' && Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : null;
  function pageData(response) {
    const data = response && response.data !== undefined ? response.data : response;
    if (Array.isArray(data)) return { list: data };
    if (!data || typeof data !== 'object') throw new Error('发布记录响应格式不正确');
    for (const key of ['list', 'records', 'items', 'rows']) if (Array.isArray(data[key])) return { ...data, list: data[key] };
    throw new Error('发布记录响应里没有列表');
  }
  async function collectPages(fetchPage, { onPage, maxPages = 1000 } = {}) {
    const limit = Math.min(1000, positiveInt(maxPages) || 1000);
    const items = [], seen = new Set();
    let pages = 0;
    const result = (complete, warning = '') => ({ items, complete, warning, pages });
    for (let pn = 1; pn <= limit; pn++) {
      let data;
      try { data = pageData(await fetchPage(pn, 200)); }
      catch (error) {
        if (pn === 1) throw error;
        return result(false, '第 ' + pn + ' 页读取失败，当前仅显示已读取的部分记录：' + String(error.message || error));
      }
      pages++;
      const total = nonnegativeInt(data.total), totalPages = nonnegativeInt(data.totalPages);
      const part = data.list;
      const hasMore = data.hasMore;
      if (!part.length && typeof hasMore !== 'boolean') {
        return (total !== null && items.length < total) || (totalPages !== null && pn < totalPages)
          ? result(false, '接口提前返回空页，当前仅显示部分记录。')
          : result(true);
      }
      let added = 0;
      for (const row of part) {
        const key = identity(row);
        if (seen.has(key)) continue;
        seen.add(key); items.push(row); added++;
      }
      if (onPage) await onPage({ pageNumber: pn, count: items.length, total, totalPages });
      if (hasMore === false) return result(true);
      if (part.length && !added) return result(false, '接口返回重复页，已停止读取；当前记录可能不完整。');
      // Market-scoped lists may have no matches on a provider page that still has a successor.
      if (hasMore === true) continue;
      if (total !== null && items.length >= total) return result(true);
      if (total === null && totalPages !== null && pn >= totalPages) return result(true);
      // A total count outranks totalPages: stale page counts or server-side pageSize clamps can disagree.
      // With no total/page count, continue to an empty page. Some providers silently clamp pageSize.
    }
    return result(false, '已读取 ' + limit + ' 页，达到本次读取上限；当前记录可能不完整。');
  }
  function timestamp(value) {
    if (value === null || value === undefined || value === '') return 0;
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) {
      const ms = numeric < 1e12 ? numeric * 1000 : numeric;
      return Number.isFinite(new Date(ms).getTime()) ? ms : 0;
    }
    // Require an explicit zone so parsing does not silently use the browser's local zone.
    if (typeof value === 'string' && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
      const ms = Date.parse(value); return Number.isFinite(ms) && ms > 0 ? ms : 0;
    }
    return 0;
  }
  function dayKey(ms, tz) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms));
    const values = Object.fromEntries(parts.filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
    return values.year + '-' + values.month + '-' + values.day;
  }
  function addDays(day, count) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isSafeInteger(count)) throw new Error('日期或天数无效');
    const base = new Date(day + 'T12:00:00Z');
    if (!Number.isFinite(base.getTime()) || base.toISOString().slice(0, 10) !== day) throw new Error('日期无效');
    base.setUTCDate(base.getUTCDate() + count);
    return base.toISOString().slice(0, 10);
  }
  function daysFrom(day, count) {
    if (!Number.isSafeInteger(count) || count < 0 || count > 36600) throw new Error('显示天数无效');
    return Array.from({ length: count }, (_, i) => addDays(day, i));
  }
  function build({ accounts = [], posts = [], channel = 'shop', tz = 'Asia/Shanghai', loadedAt = Date.now() } = {}) {
    const startDay = dayKey(loadedAt, tz);
    const output = { startDay, endDay: addDays(startDay, 6), byAccount: dict(), totals: dict(), unknown: 0, unmatched: 0, missingDate: 0, excluded: 0, ignored: 0, duplicates: 0, fallbackPublishedDate: 0, records: 0 };
    const ids = new Map(), names = new Map(), accountKeys = new Map();
    function index(map, key, account) {
      if (!key) return;
      if (!map.has(key)) map.set(key, account); else map.set(key, null);
    }
    for (const account of accounts) {
      const key = String(account.creatorId == null ? '' : account.creatorId);
      index(accountKeys, key, account);
      index(ids, safeId(account.creatorId), account);
      index(names, username(account.username || account.creatorUsername), account);
    }
    for (const [key, account] of accountKeys) if (account) output.byAccount[key] = dict();
    const platform = channel === 'business' ? 'TIKTOK_BUSINESS' : 'TIKTOK_SHOP';
    const seen = new Set();
    for (const row of posts) {
      if (!row || typeof row !== 'object') continue;
      const key = identity(row);
      if (seen.has(key)) { output.duplicates++; continue; }
      seen.add(key);
      if (String(row.platform || '').toUpperCase() !== platform || (row.materialType && String(row.materialType).toUpperCase() !== 'VIDEO')) { output.ignored++; continue; }
      const status = String(row.status || '').toUpperCase();
      if (EXCLUDED.has(status)) { output.excluded++; continue; }
      const bucket = DONE.has(status) ? 'published' : PENDING.has(status) ? 'pending' : 'uncertain';
      const publishedAt = timestamp(row.publishedAt);
      const at = (bucket === 'published' ? publishedAt : 0) || timestamp(row.scheduledAt || row.scheduleTime);
      if (!at) { output.missingDate++; continue; }
      const day = dayKey(at, tz);
      if (day < startDay) continue;
      const recordId = safeId(row.creatorId);
      let account = recordId ? ids.get(recordId) : null;
      if (!account) {
        const byName = names.get(username(row.creatorUsername || row.username));
        // A known, precise ID mismatch must not attach a different account's records by name.
        if (byName && (!recordId || !safeId(byName.creatorId) || recordId === safeId(byName.creatorId))) account = byName;
      }
      const accountKey = account && String(account.creatorId == null ? '' : account.creatorId);
      if (!account || !accountKeys.get(accountKey) || !output.byAccount[accountKey]) { output.unmatched++; continue; }
      const empty = () => ({ pending: 0, published: 0, uncertain: 0 });
      const counts = output.byAccount[accountKey][day] || (output.byAccount[accountKey][day] = empty());
      const totals = output.totals[day] || (output.totals[day] = empty());
      counts[bucket]++; totals[bucket]++; output.records++;
      if (bucket === 'uncertain') output.unknown++;
      if (bucket === 'published' && !publishedAt) output.fallbackPublishedDate++;
      if (day > output.endDay) output.endDay = day;
    }
    return output;
  }
  scope.AccountSchedule = Object.freeze({ collectPages, build, dayKey, addDays, daysFrom });
})(globalThis);
