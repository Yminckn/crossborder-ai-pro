"use strict";

const normalInterval = 30 * 60 * 1000;
const confirmedInterval = 30 * 60 * 1000;
const hour = 60 * 60 * 1000;
const day = 24 * hour;
const backoffIntervals = Object.freeze([6 * hour, day, 2 * day, 3 * day, 30 * day]);
const slowInterval = backoffIntervals[0];
const noGrowthDurationMs = 3 * hour;

function exact(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function enterStage(item, stage, sold, observedAt) {
  item.mode = "slow";
  item.slowStage = stage;
  item.stageSold = sold;
  item.stageStartedAt = observedAt;
  item.intervalMs = backoffIntervals[stage];
  item.nextCheckAt = new Date(Date.parse(observedAt) + item.intervalMs).toISOString();
}

function retryStageIfDue(item, time) {
  if (time >= Date.parse(item.nextCheckAt)) {
    item.nextCheckAt = new Date(time + item.intervalMs).toISOString();
  }
}

function checkSlowStage(item, before, sold, observedAt) {
  const time = Date.parse(observedAt);
  if (exact(sold) && exact(before.stageSold) && sold > before.stageSold) {
    item.noGrowthSince = observedAt;
    return; // The normal schedule was set from this observation.
  }
  Object.assign(item, {
    mode: "slow", slowStage: before.slowStage, intervalMs: before.intervalMs,
    stageStartedAt: before.stageStartedAt, stageSold: before.stageSold, nextCheckAt: before.nextCheckAt
  });
  if (!exact(sold)) {
    retryStageIfDue(item, time);
    return;
  }
  const start = Date.parse(item.stageStartedAt);
  const deadline = Date.parse(item.nextCheckAt);
  if (!exact(item.stageSold) || sold < item.stageSold || !Number.isFinite(start) || !Number.isFinite(deadline)) {
    enterStage(item, item.slowStage, sold, observedAt);
    return;
  }
  if (time < deadline || time - start < item.intervalMs) return;
  if (item.slowStage + 1 < backoffIntervals.length) {
    enterStage(item, item.slowStage + 1, sold, observedAt);
    return;
  }
  item.mode = "removed";
  item.removedAt = observedAt;
  item.intervalMs = 0;
  item.nextCheckAt = null;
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
    const sameEpoch = sameSession && (before.confirmedAt || null) === confirmedAt;
    const lastExactSold = sameEpoch ? before.lastExactSold : null;
    const unchanged = sameEpoch && before.lastValid && before.lastRound === sample.round - 1
      && valid && lastExactSold === product.soldExact;
    const noGrowthSince = valid ? (unchanged && before.noGrowthSince || observedAt) : null;
    const baseIntervalMs = product.confirmed ? confirmedInterval : normalInterval;
    const checkStart = Date.parse(product.checkStartedAt);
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
    if (sameSession && before.mode === "slow") {
      checkSlowStage(item, before, product.soldExact, observedAt);
    } else if (valid && observedTime - Date.parse(noGrowthSince) >= noGrowthDurationMs) {
      enterStage(item, 0, product.soldExact, observedAt);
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
    if (!skipped.has(id) && item.mode === "slow") retryStageIfDue(item, time);
    item.lastRound = sample.round;
  }
  for (const failure of sample.productErrors || []) {
    const before = schedule[failure.id];
    if (!before || before.mode === "removed" || before.sessionId !== sample.sessionId || before.lastRound >= sample.round) continue;
    before.lastRound = sample.round;
    before.noGrowthSince = null;
    before.lastValid = false;
    if (failure.deferred) continue;
    const start = Date.parse(failure.checkStartedAt);
    const attemptTime = Number.isFinite(start) ? start : time;
    if (before.mode === "slow") retryStageIfDue(before, Math.max(time, attemptTime));
    else before.nextCheckAt = new Date(attemptTime + before.intervalMs).toISOString();
    before.lastAttemptAt = failure.checkStartedAt || sample.observedAt;
    before.lastError = failure.error;
  }
  return schedule;
}

function initializeSchedule(entry, sessionId) {
  if (entry.scheduleSessionId === sessionId && entry.schedule) {
    if (entry.scheduleVersion === 3) return;
    if (entry.scheduleVersion === 2) {
      for (const item of Object.values(entry.schedule)) {
        if (item.mode !== "slow") continue;
        const deadline = Date.parse(item.nextCheckAt);
        const anchor = Number.isFinite(deadline) ? deadline - (item.intervalMs || slowInterval) : Date.parse(item.lastObservedAt);
        item.slowStage = 0;
        item.stageSold = exact(item.lastExactSold) ? item.lastExactSold : (exact(item.lastSoldExact) ? item.lastSoldExact : null);
        item.stageStartedAt = Number.isFinite(anchor) ? new Date(anchor).toISOString() : null;
        item.intervalMs = slowInterval;
        if (!Number.isFinite(deadline) && Number.isFinite(anchor)) item.nextCheckAt = new Date(anchor + slowInterval).toISOString();
      }
      entry.scheduleVersion = 3;
      return;
    }
  }
  const schedule = Object.fromEntries(Object.entries(entry.schedule || {}).filter(([, item]) => item.mode === "removed"));
  const samples = entry.samples.filter(sample => sample.sessionId === sessionId && ["newest", "direct"].includes(sample.sortMode))
    .sort((a, b) => a.round - b.round);
  for (const sample of samples) updateSchedule(schedule, sample);
  entry.schedule = schedule;
  entry.scheduleVersion = 3;
  entry.scheduleSessionId = sessionId;
}

function collectionPlan(entry, now = Date.now()) {
  const skipIds = [];
  const dueProducts = [];
  for (const [id, item] of Object.entries(entry?.schedule || {})) {
    if (item.mode === "removed" || ["old", "baseline"].includes(item.status)) {
      skipIds.push(id);
      continue;
    }
    if (item.mode === "slow" && Date.parse(item.nextCheckAt) > now) skipIds.push(id);
    else dueProducts.push({ id, name: item.name, en: item.en, url: item.url, status: item.status });
  }
  dueProducts.sort((a, b) => Date.parse(entry.schedule[a.id].lastObservedAt) - Date.parse(entry.schedule[b.id].lastObservedAt));
  return { skipIds, dueProducts };
}

function applySchedulePolicy(entry, confirmations, groupId) {
  const confirmed = new Map(confirmations.filter(item => item.groupId === groupId).map(item => [item.productId, item]));
  for (const [id, item] of Object.entries(entry.schedule || {})) {
    if (item.mode === "removed") continue;
    const confirmation = confirmed.get(id);
    const epochChanged = (item.confirmedAt || null) !== (confirmation?.confirmedAt || null);
    if (epochChanged) {
      item.lastValid = false;
      item.noGrowthSince = null;
      item.lastExactSold = null;
      item.lastExactAt = null;
    }
    item.confirmed = !!confirmation;
    item.confirmedAt = confirmation?.confirmedAt || null;
    if (item.mode === "slow") continue;
    const intervalMs = confirmation ? confirmedInterval : normalInterval;
    if (item.intervalMs !== intervalMs || epochChanged || !Number.isFinite(Date.parse(item.nextCheckAt))) {
      item.nextCheckAt = new Date((Date.parse(item.lastObservedAt) || Date.now()) + intervalMs).toISOString();
    }
    item.intervalMs = intervalMs;
  }
}

module.exports = { normalInterval, confirmedInterval, slowInterval, backoffIntervals, noGrowthDurationMs, updateSchedule, initializeSchedule, collectionPlan, applySchedulePolicy };
