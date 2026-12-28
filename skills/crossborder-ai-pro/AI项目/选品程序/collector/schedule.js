"use strict";

const normalInterval = 30 * 60 * 1000;
const confirmedInterval = 10 * 60 * 1000;
const slowInterval = 24 * 60 * 60 * 1000;
const noGrowthDurationMs = 10 * slowInterval;
const scheduleVersion = 4;

function exact(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function postponeDaily(item, time) {
  if (!(Date.parse(item.nextCheckAt) > time)) {
    item.nextCheckAt = new Date(time + slowInterval).toISOString();
  }
}

function updateSchedule(schedule, sample) {
  const time = Date.parse(sample.observedAt);
  if (!Number.isFinite(time)) throw new Error("商品查询记录缺少有效时间");
  for (const product of sample.products) {
    const observedAt = product.observedAt || sample.observedAt;
    const observedTime = Date.parse(observedAt);
    if (!Number.isFinite(observedTime)) throw new Error("商品查询记录缺少有效时间");
    const before = schedule[product.id];
    if (before?.mode === "removed") continue;
    const sameSession = before?.sessionId === sample.sessionId;
    if (sameSession && before.lastRound >= sample.round) continue;
    if (sameSession && observedTime <= Date.parse(before.lastObservedAt)) {
      before.lastRound = sample.round;
      continue;
    }
    const valid = exact(product.soldExact);
    const confirmedAt = product.confirmedAt || null;
    const sameEpoch = sameSession && !!before.confirmed === !!product.confirmed &&
      (before.confirmedAt || null) === confirmedAt;
    const lastExactSold = sameEpoch ? before.lastExactSold : null;
    const unchanged = sameEpoch && before.lastValid && before.lastRound === sample.round - 1
      && valid && lastExactSold === product.soldExact;
    const noGrowthSince = valid ? (unchanged && before.noGrowthSince || observedAt) : null;
    const baseIntervalMs = product.confirmed ? confirmedInterval : normalInterval;
    // Align members of one confirmation batch so 43 products do not start 43 browser jobs.
    const checkStart = Date.parse(sample.cycleAt || product.checkStartedAt);
    const normalStart = product.confirmed && Number.isFinite(checkStart) ? checkStart : observedTime;
    const item = {
      name: product.name, en: product.en, url: product.url,
      status: product.status, sessionId: sample.sessionId, lastRound: sample.round,
      lastObservedAt: observedAt, lastSoldExact: valid ? product.soldExact : null,
      lastExactSold: valid ? product.soldExact : lastExactSold,
      lastExactAt: valid ? observedAt : (sameEpoch ? before.lastExactAt : null),
      confirmed: !!product.confirmed, confirmedAt,
      lastValid: valid, noGrowthSince, mode: "normal", intervalMs: baseIntervalMs,
      nextCheckAt: new Date(normalStart + baseIntervalMs).toISOString()
    };
    // Only ordinary products can enter daily mode. A missed reading is not a sale.
    const daily = sameEpoch && before.mode === "slow";
    const unchangedForTenDays = valid && observedTime - Date.parse(noGrowthSince) >= noGrowthDurationMs;
    const grew = valid && exact(lastExactSold) && product.soldExact > lastExactSold;
    if (!product.confirmed && (daily ? !grew : unchangedForTenDays)) {
      item.mode = "slow";
      item.intervalMs = slowInterval;
      item.nextCheckAt = new Date(observedTime + slowInterval).toISOString();
    }
    schedule[product.id] = item;
  }
  const handled = new Set([...sample.products.map(product => product.id), ...(sample.productErrors || []).map(item => item.id)]);
  const skipped = new Set(sample.skippedProductIds || []);
  for (const [id, item] of Object.entries(schedule)) {
    if (item.mode === "removed" || handled.has(id) || item.sessionId !== sample.sessionId || item.lastRound >= sample.round) continue;
    // An explicit skip advances the round without creating a sales observation.
    // A jump in round numbers leaves intervening checks unaccounted for.
    if (!skipped.has(id) || item.lastRound !== sample.round - 1) {
      item.lastValid = false;
      item.noGrowthSince = null;
    }
    if (!skipped.has(id) && item.mode === "slow") postponeDaily(item, time);
    item.lastRound = sample.round;
  }
  for (const failure of sample.productErrors || []) {
    const before = schedule[failure.id];
    if (!before || before.mode === "removed" || before.sessionId !== sample.sessionId || before.lastRound >= sample.round) continue;
    before.lastRound = sample.round;
    // Queue capacity is an intentional skip, not an observed change or a failed reading.
    if (failure.deferred) continue;
    before.noGrowthSince = null;
    before.lastValid = false;
    // If the whole store was unavailable, this SKU was never queried. Leave
    // it due. Only actual attempts should move it behind other due products.
    if (failure.unattempted) continue;
    const start = Date.parse(sample.cycleAt || failure.checkStartedAt);
    const attemptTime = Number.isFinite(start) ? start : time;
    if (before.mode === "slow") postponeDaily(before, Math.max(time, attemptTime));
    else before.nextCheckAt = new Date(attemptTime + before.intervalMs).toISOString();
    before.lastAttemptAt = failure.checkStartedAt || sample.observedAt;
    before.lastError = failure.error;
  }
  return schedule;
}

function initializeSchedule(entry, sessionId) {
  if (entry.scheduleSessionId === sessionId && entry.scheduleVersion === scheduleVersion && entry.schedule) return;
  // Replay this session's exact observations, never the old multi-stage deadlines.
  // Keep explicitly excluded records and any imported items without sample history.
  const old = entry.schedule || {};
  const schedule = Object.fromEntries(Object.entries(old).filter(([, item]) => item.mode === "removed"));
  const samples = (entry.samples || []).filter(sample => sample.sessionId === sessionId && ["newest", "direct"].includes(sample.sortMode))
    .sort((a, b) => a.round - b.round);
  for (const sample of samples) updateSchedule(schedule, sample);
  if (entry.scheduleSessionId === sessionId) {
    for (const [id, prior] of Object.entries(old)) {
      if (schedule[id]) continue;
      const { slowStage, stageSold, stageStartedAt, ...item } = prior;
      const end = Date.parse(item.lastExactAt || item.lastObservedAt);
      const daily = !item.confirmed && exact(item.lastExactSold) && item.lastValid &&
        end - Date.parse(item.noGrowthSince) >= noGrowthDurationMs;
      item.mode = daily ? "slow" : "normal";
      item.intervalMs = item.confirmed ? confirmedInterval : daily ? slowInterval : normalInterval;
      const last = Math.max(Date.parse(item.lastAttemptAt) || 0, Date.parse(item.lastObservedAt) || 0);
      item.nextCheckAt = new Date(last ? last + item.intervalMs : Date.now()).toISOString();
      schedule[id] = item;
    }
  }
  entry.schedule = schedule;
  entry.scheduleVersion = scheduleVersion;
  entry.scheduleSessionId = sessionId;
}

function collectionPlan(entry, now = Date.now()) {
  const skipIds = [];
  const dueProducts = [];
  for (const [id, item] of Object.entries(entry?.schedule || {})) {
    if (item.confirmed || item.mode === "removed" || ["old", "baseline"].includes(item.status)) {
      skipIds.push(id);
      continue;
    }
    if (item.mode === "slow" && Date.parse(item.nextCheckAt) > now) skipIds.push(id);
    else dueProducts.push({ id, name: item.name, en: item.en, url: item.url, status: item.status });
  }
  // The off-list time budget can run out on large shops. Handle a due daily
  // check first, and rotate past unavailable items instead of retrying the
  // same first few detail pages every round.
  const lastTry = item => Math.max(Date.parse(item.lastObservedAt) || 0, Date.parse(item.lastAttemptAt) || 0);
  dueProducts.sort((a, b) => {
    const x = entry.schedule[a.id], y = entry.schedule[b.id];
    return Number(y.mode === "slow") - Number(x.mode === "slow") || lastTry(x) - lastTry(y)
      || (Date.parse(x.lastObservedAt) || 0) - (Date.parse(y.lastObservedAt) || 0);
  });
  return { skipIds, dueProducts };
}

function applySchedulePolicy(entry, confirmations, groupId) {
  const confirmed = new Map(confirmations.filter(item => item.groupId === groupId).map(item => [item.productId, item]));
  for (const [id, item] of Object.entries(entry.schedule || {})) {
    if (item.mode === "removed") continue;
    const confirmation = confirmed.get(id);
    const epochChanged = !!item.confirmed !== !!confirmation ||
      (item.confirmedAt || null) !== (confirmation?.confirmedAt || null);
    if (epochChanged) {
      item.lastValid = false;
      item.noGrowthSince = null;
      item.lastExactSold = null;
      item.lastExactAt = null;
    }
    item.confirmed = !!confirmation;
    item.confirmedAt = confirmation?.confirmedAt || null;
    if (item.mode === "slow" && !confirmation && !epochChanged) continue;
    item.mode = "normal";
    const intervalMs = confirmation ? confirmedInterval : normalInterval;
    if (item.intervalMs !== intervalMs || epochChanged || !Number.isFinite(Date.parse(item.nextCheckAt))) {
      const last = Date.parse(item.lastObservedAt);
      item.nextCheckAt = new Date(confirmation && epochChanged || !Number.isFinite(last)
        ? Date.now() : last + intervalMs).toISOString();
    }
    item.intervalMs = intervalMs;
  }
}

module.exports = { normalInterval, confirmedInterval, slowInterval, noGrowthDurationMs, updateSchedule, initializeSchedule, collectionPlan, applySchedulePolicy };
