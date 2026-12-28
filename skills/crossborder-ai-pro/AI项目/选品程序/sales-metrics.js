"use strict";

(() => {
  const zone = "Asia/Shanghai";
  const dateFormat = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
  const timeFormat = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const sixHours = 6 * 60 * 60 * 1000;

  function hasExact(product) {
    return Number.isSafeInteger(product?.soldExact) && product.soldExact >= 0;
  }

  function readTime(sample, id) {
    const ms = Date.parse(sample.rows.get(id)?.observedAt);
    return Number.isFinite(ms) ? ms : +sample.time;
  }

  function listingDay(raw) {
    if (typeof raw !== "string") return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      const time = new Date(raw + "T00:00:00+08:00");
      return Number.isFinite(time.getTime()) && dateFormat.format(time) === raw ? raw : null;
    }
    if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(raw)) return null;
    const time = new Date(raw);
    return Number.isFinite(time.getTime()) ? dateFormat.format(time) : null;
  }

  function prepareMetricStore(data, runtimeEntry) {
    const dated = data.scope?.mode === "date";
    const schedule = runtimeEntry?.schedule || {};
    const removed = new Set(Object.keys(schedule).filter(id => schedule[id]?.mode === "removed"));
    const snapshots = [...(data.samples || []), ...(runtimeEntry?.samples || [])];
    const selected = snapshots.filter(s => {
      const newest = s.sortMode != null ? s.sortMode === "newest"
        : /^(?:Chrome\s+)?(?:店铺)?新品上架(?:排序|列表|$)/.test(s.source || "");
      return (newest || s.sortMode === "direct") && Number.isFinite(Date.parse(s.observedAt));
    }).sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
    const allProducts = new Map();
    let latestAt = 0;
    const lastRead = new Map();
    let previousSample;
    let comparable = new Map();
    const listingDates = new Map();
    if (dated) {
      for (const sample of selected) {
        for (const product of sample.products || []) {
          const day = listingDay(product.listedAt);
          if (day) listingDates.set(String(product.id), day);
        }
      }
    }
    const samples = selected.map(sample => {
      const time = new Date(sample.observedAt);
      latestAt = Math.max(latestAt, +time);
      const rows = new Map();
      for (const product of sample.products || []) {
        if (!product.id || removed.has(String(product.id)) || ["old", "baseline"].includes(product.status)) continue;
        const title = String(product.en || product.name).toLocaleLowerCase();
        if (product.status !== "tracked" && (data.baseline?.items || []).some(item => item.en && title.startsWith(item.en.toLocaleLowerCase()))) continue;
        const id = String(product.id);
        let row = product;
        if (dated && product.status !== "tracked") {
          const day = listingDates.get(id);
          if (day && day < data.scope.since) continue;
          row = { ...row, listedDay: day };
        }
        rows.set(id, row);
        const observedAt = Date.parse(row.observedAt);
        if (Number.isFinite(observedAt)) latestAt = Math.max(latestAt, observedAt);
        allProducts.set(id, row);
      }
      const result = { shopId: data.shop.id, sessionId: sample.sessionId || null, round: sample.sequence ?? sample.round, time,
        day: dateFormat.format(time), clock: timeFormat.format(time), source: sample.source || "", sortMode: sample.sortMode,
        channel: sample.channel, rows,
        skipped: new Set((sample.skippedProductIds || []).map(String).filter(id => !removed.has(id))),
        errors: new Map((sample.productErrors || []).filter(entry => !removed.has(String(entry.id)))
          .map(entry => [String(entry.id), entry.error || "查询失败"])),
        readings: new Map(), priorReadings: new Map() };
      const consecutive = previousSample && previousSample.sessionId === result.sessionId &&
        (!result.sessionId || (Number.isInteger(result.round) && result.round === previousSample.round + 1));
      if (!consecutive) comparable.clear();
      const nextComparable = new Map();
      for (const id of [...result.skipped, ...result.errors.keys()]) {
        if (lastRead.has(id)) result.readings.set(id, lastRead.get(id));
        if (result.skipped.has(id) && !result.errors.has(id) && comparable.has(id)) nextComparable.set(id, comparable.get(id));
      }
      for (const [id, product] of rows) {
        result.readings.set(id, result);
        lastRead.set(id, result);
        if (comparable.has(id)) result.priorReadings.set(id, comparable.get(id));
        if (hasExact(product)) nextComparable.set(id, result);
      }
      comparable = nextComparable;
      previousSample = result;
      return result;
    });
    return { data, dated, allProducts, samples, latestAt, latestExact: comparable, schedule };
  }

  function sixHourSales(store, id, now) {
    let sample = store.latestExact.get(id);
    if (!sample) return null;
    const end = readTime(sample, id);
    const cutoff = now - sixHours;
    if (end < cutoff || end > now) return null;
    const lastSold = sample.rows.get(id).soldExact;
    let start = end;
    let firstSold = lastSold;
    while ((sample = sample.priorReadings.get(id))) {
      const previousTime = readTime(sample, id);
      const previousSold = sample.rows.get(id).soldExact;
      if (previousTime < cutoff || previousTime >= start || previousSold > firstSold) break;
      start = previousTime;
      firstSold = previousSold;
    }
    return start < end ? { diff: lastSold - firstSold, start, end } : null;
  }

  const metrics = { prepareMetricStore, sixHourSales, hasExact, readTime, dateFormat, timeFormat };
  if (typeof module !== "undefined" && module.exports) module.exports = metrics;
  if (typeof window !== "undefined") window.SHOP_SALES_METRICS = metrics;
})();
