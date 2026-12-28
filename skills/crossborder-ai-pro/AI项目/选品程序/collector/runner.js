"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { alertWindowMs, root, dataDir, loadShops, readJson, saveLive, saveState, alertsForSample, normalizeScope } = require("./store");
const { initializeSchedule, updateSchedule, collectionPlan, applySchedulePolicy, normalInterval, confirmedInterval, slowInterval, noGrowthDurationMs } = require("./schedule");
const { loadTargets, loadConfirmations, loadAutoConfirmationPolicy, saveTargets, addTarget, groupsForTargets, setConfirmation } = require("./targets");
const { prepareMetricStore, sixHourSales } = require("../sales-metrics");

const port = Number(process.env.CB_WATCH_PORT || 8796);
const intervalMs = normalInterval;
const stores = loadShops().filter(s => s?.shop?.id && s.shop.id !== "products");
const targets = loadTargets();
const confirmations = loadConfirmations();
let autoConfirmationPolicy = loadAutoConfirmationPolicy();
const live = readJson("live.json", {});
const previousState = process.argv.includes("--new-session") ? null : readJson("monitor.json", null);
const now = new Date().toISOString();
const state = {
  sessionId: previousState?.sessionId || crypto.randomUUID(),
  startedAt: previousState?.startedAt || now,
  running: true, status: "starting", paused: previousState?.paused === true || !!previousState?.egoHold, intervalMs, pid: process.pid,
  egoHold: previousState?.egoHold || null,
  round: previousState?.round || 0, lastRoundAt: previousState?.lastRoundAt || null, nextRunAt: previousState?.nextRunAt || null,
  roundStartedAt: previousState?.roundStartedAt,
  roundCompleted: previousState?.roundCompleted || 0,
  roundSuccess: previousState?.roundSuccess || 0,
  roundFailed: previousState?.roundFailed || 0,
  shops: previousState?.shops || {}, alerts: previousState?.alerts || [], revision: Date.now()
};
state.queryPolicy = { noGrowthDurationMs, normalIntervalMs: normalInterval, slowIntervalMs: slowInterval };
state.queryPolicy.confirmedIntervalMs = confirmedInterval;
state.queryPolicy.backoffIntervalsMs = [slowInterval];
state.queryPolicy.browser = "ego";
state.queryPolicy.maxActivePages = 2;
state.queryPolicy.verificationAction = "skip";
state.queryPolicy.alertWindowMs = alertWindowMs;
state.queryPolicy.autoConfirmation = autoConfirmationPolicy;
state.nextConfirmedRunAt = previousState?.nextConfirmedRunAt || null;
if (previousState && previousState.intervalMs !== intervalMs && previousState.status !== "collecting") {
  const lastStarted = Date.parse(previousState.roundStartedAt) || Date.parse(previousState.lastRoundAt) || Date.now();
  state.nextRunAt = new Date(Math.max(lastStarted + intervalMs, Date.now() + 1000)).toISOString();
}
for (const [id, entry] of Object.entries(live)) {
  const previousVersion = entry.scheduleVersion;
  initializeSchedule(entry, state.sessionId);
  applySchedulePolicy(entry, confirmations, id);
  if (previousVersion !== entry.scheduleVersion && Date.parse(state.nextRunAt) > Date.now()) {
    for (const item of Object.values(entry.schedule)) {
      if (item.mode !== "slow" && !item.confirmed && Date.parse(item.nextCheckAt) < Date.now()) item.nextCheckAt = state.nextRunAt;
    }
  }
}
let timer;
let confirmedTimer;
let autoConfirmationTimer;
let confirmedQueued = false;
let stopping = false;
let browserQueue = Promise.resolve();
const queuedKeys = new Set();
let controller = new AbortController();

function allStores() {
  return [...stores, ...groupsForTargets(targets).filter(group => group.shop.type !== "products")];
}

function monitoredGroups() {
  return [...allStores(), ...groupsForTargets(targets).filter(store => store.shop.type === "products")];
}

function targetCatalog() {
  return { targets, groups: groupsForTargets(targets), confirmations, autoConfirmationPolicy };
}

function isRemoved(groupId, productId) {
  return live[groupId]?.schedule?.[productId]?.mode === "removed";
}

function checkAutomaticConfirmations(groups = monitoredGroups()) {
  if (stopping || state.paused || !autoConfirmationPolicy.enabled) return [];
  const checkedAt = Date.now();
  const excluded = new Set(autoConfirmationPolicy.excluded);
  const known = new Set(confirmations.map(item => item.key));
  const additions = [];
  for (const store of groups) {
    const groupId = store.shop.id;
    const view = prepareMetricStore(store, live[groupId]);
    for (const [productId, product] of view.allProducts) {
      const key = groupId + ":" + productId;
      if (known.has(key) || excluded.has(key) || isRemoved(groupId, productId) || !product.url) continue;
      const metric = sixHourSales(view, productId, checkedAt);
      if (!metric || !(metric.diff > autoConfirmationPolicy.threshold)) continue;
      additions.push({
        key, groupId, productId, confirmedAt: new Date(checkedAt).toISOString(), source: "automatic",
        metric: { diff: metric.diff, start: new Date(metric.start).toISOString(), end: new Date(metric.end).toISOString() }
      });
      known.add(key);
    }
  }
  state.autoConfirmationCheckedAt = new Date(checkedAt).toISOString();
  state.autoConfirmationError = null;
  if (!additions.length) return additions;
  const draft = [...confirmations, ...additions];
  saveTargets(targets, draft, autoConfirmationPolicy);
  confirmations.splice(0, confirmations.length, ...draft);
  ensureConfirmationSchedules();
  const affected = new Set(additions.map(item => item.groupId));
  for (const groupId of affected) applySchedulePolicy(live[groupId], confirmations, groupId);
  for (const item of additions) {
    const schedule = live[item.groupId].schedule[item.productId];
    schedule.nextCheckAt = new Date(checkedAt).toISOString();
    log("automatically confirmed " + item.key + " six-hour sales " + item.metric.diff);
  }
  saveLive(live);
  armConfirmed();
  state.lastAutoConfirmationAt = new Date(checkedAt).toISOString();
  state.autoConfirmationAddedCount = (state.autoConfirmationAddedCount || 0) + additions.length;
  return additions;
}

function refreshAutomaticConfirmations(groups) {
  try { return checkAutomaticConfirmations(groups); }
  catch (error) {
    state.autoConfirmationError = error.message;
    log("automatic confirmation failed " + error.message);
    return [];
  }
}

function enqueue(operation) {
  browserQueue = browserQueue.then(async () => {
    if (!stopping && !state.paused) await operation();
  }).catch(error => {
    state.lastError = error.message;
    log("queued work failed " + error.message);
    publish();
  });
  return browserQueue;
}

function publish() {
  state.updatedAt = new Date().toISOString();
  state.revision = Math.max(Date.now(), state.revision + 1);
  saveState(state);
}

function log(message) {
  fs.appendFileSync(path.join(dataDir, "collector.log"), new Date().toISOString() + " " + message + "\n");
}

function pauseCollection() {
  if (state.paused || stopping) return false;
  state.paused = true;
  state.status = "paused";
  state.nextRunAt = null;
  state.nextConfirmedRunAt = null;
  clearTimeout(timer);
  clearTimeout(confirmedTimer);
  state.confirming = false;
  // Abort the in-flight scrape so a pause takes effect immediately.
  controller.abort();
  controller = new AbortController();
  log("auto collection paused");
  publish();
  return true;
}

function holdForUser(error) {
  if (stopping || !error?.egoHold) return false;
  state.egoHold = error.egoHold;
  state.lastError = error.message;
  log("Ego waiting for user " + error.message);
  if (!pauseCollection()) publish();
  return true;
}

let returningControl = false;
async function setCollection(input) {
  if (typeof input.paused !== "boolean") throw new Error("开关状态需为 true 或 false");
  if (input.paused) return pauseCollection();
  const afterHandoff = !!state.egoHold;
  if (state.egoHold) {
    if (input.returnControl !== true || input.spaceId !== state.egoHold.id)
      throw new Error("请先处理 Ego 采集空间中的提示，再从看板交还并恢复采集。");
    if (returningControl) throw new Error("正在交还采集空间，请稍候。");
    returningControl = true;
    try {
      await require("./ego").returnControl(state.egoHold);
      if (state.egoHold.verify) log("Ego 旧版验证页已放弃，保留此前的暂停记录，按到期时间继续查询");
      state.egoHold = null;
      state.browserError = state.confirmedBrowserError = null;
    } catch (error) {
      if (error.egoHold) holdForUser(error);
      throw error;
    } finally { returningControl = false; }
  }
  return resumeCollection(afterHandoff);
}

function resumeCollection(afterHandoff = false) {
  if (!state.paused || stopping || state.egoHold) return false;
  state.paused = false;
  state.status = "waiting";
  state.lastError = null;
  publish();
  log("auto collection resumed");
  // An Ego handoff only interrupts this batch. Do not reload the first stores
  // every time the user returns, or reset the thirty-minute deadline.
  const started = Date.parse(state.roundStartedAt);
  const next = started + intervalMs;
  if (afterHandoff && next > Date.now()) {
    state.nextRunAt = new Date(next).toISOString();
    if (Date.parse(state.lastRoundAt) >= started) {
      timer = setTimeout(() => enqueue(() => runRound()), Math.max(1, next - Date.now()));
    } else {
      enqueue(() => runRound(false, true));
    }
  } else enqueue(() => runRound());
  for (const target of targets.filter(item => ["queued", "collecting"].includes(item.status))) {
    queuedKeys.delete(target.key);
    queueTarget(target);
  }
  armConfirmed();
  publish();
  return true;
}

function recordOutcome(store, result, deferSave = false) {
  // A parallel shop can hit a verification prompt while successful product
  // readings are buffered. Persist just those completed readings before stopping.
  if (stopping || (state.paused && !state.egoHold)) return;
  const checkedAt = new Date().toISOString();
  const oldStatus = state.shops[store.shop.id] || {};
  if (result.sample) {
    const entry = live[store.shop.id] ||= { name: store.shop.name, samples: [] };
    initializeSchedule(entry, state.sessionId);
    const previous = entry.samples.at(-1);
    // A confirmation can arrive while a shop page is loading. Never replace its direct check.
    if (result.sample.channel !== "confirmed") {
      const skip = new Set(confirmations.filter(c => c.groupId === store.shop.id).map(c => c.productId));
      result.sample.products = result.sample.products.filter(p => !skip.has(p.id));
      result.sample.productErrors = (result.sample.productErrors || []).filter(p => !skip.has(p.id));
      result.sample.skippedProductIds = [...new Set([...(result.sample.skippedProductIds || []), ...skip])];
      // Use completion order for overlapping channels but keep the real reading time.
      if (Date.parse(previous?.observedAt) > Date.parse(result.sample.observedAt)) {
        for (const product of result.sample.products) product.observedAt ||= result.sample.observedAt;
        result.sample.observedAt = checkedAt;
      }
    }
    const sample = normalizeScope(store, {
      ...result.sample,
      id: state.sessionId + ":" + crypto.randomUUID(),
      sessionId: state.sessionId, round: (previous?.sessionId === state.sessionId ? previous.round : 0) + 1,
      batchRound: state.round,
      sortMode: store.scope?.mode === "direct" ? "direct" : "newest",
      source: result.sample.channel === "confirmed" ? "已确认商品 · 10分钟复查"
        : store.scope?.mode === "direct" ? "指定商品链接 · 自动采集"
        : result.sample.sortFallback ? "默认排序（新品上架为空）· 自动采集" : "新品上架排序 · 自动采集"
    }, entry.samples);
    for (const product of sample.products) {
      const confirmation = confirmations.find(item => item.groupId === store.shop.id && item.productId === product.id);
      const active = confirmation && Date.parse(product.observedAt || sample.observedAt) >= Date.parse(confirmation.confirmedAt)
        && (sample.channel !== "confirmed" || product.confirmationEpoch === confirmation.confirmedAt);
      product.confirmed = !!active;
      product.confirmedAt = active ? confirmation.confirmedAt : null;
    }
    const alerts = alertsForSample(store, sample, previous, entry.samples);
    updateSchedule(entry.schedule, sample);
    applySchedulePolicy(entry, confirmations, store.shop.id);
    entry.samples.push(sample);
    const verificationIds = (sample.productErrors || [])
      .filter(item => item.code === "verification" && !item.unattempted)
      .map(item => item.id);
    if (verificationIds.length) log("round " + state.round + " group " + store.shop.id +
      " " + (sample.channel || "regular") + " TikTok 要求验证，已跳过商品 " + verificationIds.join(","));
    state.alerts.push(...alerts);
    state.shops[store.shop.id] = sample.channel === "confirmed" ? {
      ...oldStatus, name: result.name || store.shop.name, lastConfirmedAt: checkedAt,
      confirmedError: sample.productErrors?.length ? sample.productErrors[0].error : null,
      confirmedVerificationIds: verificationIds
    } : {
      ...oldStatus, name: result.name || store.shop.name, checkedAt, verificationIds, errorCode: null,
      lastSuccessAt: sample.observedAt, error: null,
      count: sample.products.length,
      exactCount: sample.products.filter(p => Number.isSafeInteger(p.soldExact)).length,
      deferredCount: sample.skippedProductIds?.length || 0,
      productErrorCount: sample.productErrors?.length || 0
    };
    if (!deferSave) {
      saveLive(live);
      refreshAutomaticConfirmations([store]);
    }
    log("round " + state.round + " group " + store.shop.id + " saved " + sample.products.length);
  } else {
    const entry = live[store.shop.id];
    if (entry?.samples.length) {
      const previous = entry.samples.at(-1);
      const skippedProductIds = [...new Set([
        ...collectionPlan(entry).skipIds,
        ...confirmations.filter(item => item.groupId === store.shop.id).map(item => item.productId)
      ])];
      const failed = {
        id: state.sessionId + ":" + crypto.randomUUID(), sessionId: state.sessionId,
        round: (previous.sessionId === state.sessionId ? previous.round : 0) + 1,
        observedAt: checkedAt, sortMode: store.scope?.mode === "direct" ? "direct" : "newest",
        source: "采集失败", products: [], skippedProductIds, error: result.error, errorCode: result.code,
        productErrors: Object.keys(entry.schedule || {}).filter(id => !skippedProductIds.includes(id))
          .map(id => ({ id, error: result.error || "采集失败", unattempted: true }))
      };
      updateSchedule(entry.schedule, failed);
      entry.samples.push(failed);
      saveLive(live);
    }
    state.shops[store.shop.id] = { ...oldStatus, name: store.shop.name, checkedAt,
      error: result.error || "商品读取失败", errorCode: result.code || null, verificationIds: [] };
    log("group " + store.shop.id + " error " + state.shops[store.shop.id].error);
  }
  const target = result.sample?.channel === "confirmed" ? null : targets.find(item => item.type === "shop" && item.id === store.shop.id);
  if (target) {
    target.status = result.sample ? "monitoring" : "error";
    target.error = result.sample ? null : result.error;
    target.checkedAt = checkedAt;
    if (result.sample) {
      target.name = result.name || target.name;
      target.lastSuccessAt = result.sample.observedAt;
    }
    saveTargets(targets);
  }
  if (!deferSave) publish();
}

async function collectPinned(requested) {
  requested = requested.filter(item => item.status !== "removed" && !isRemoved("products", item.id));
  const store = groupsForTargets(targets).find(group => group.shop.type === "products");
  if (!store || !requested.length) return;
  const entry = live.products ||= { name: store.shop.name, samples: [] };
  initializeSchedule(entry, state.sessionId);
  const skipIds = new Set(collectionPlan(entry).skipIds);
  const due = requested.filter(target => !skipIds.has(target.id));
  if (!due.length) {
    // A direct link can be confirmed before its queued first check gets the slot.
    for (const target of requested) {
      if (target.status === "collecting") target.status = "monitoring";
    }
    saveTargets(targets);
    return;
  }
  const products = [];
  const productErrors = [];
  const observedAt = new Date().toISOString();
  const { signal } = controller;
  for (const target of due) target.status = "collecting";
  saveTargets(targets);
  publish();
  try {
    const { collectProducts } = require("./scrape");
    await collectProducts({
      products: due, signal,
      onProduct: async result => {
        signal.throwIfAborted();
        const target = due.find(item => item.key === result.key && item.id === result.id);
        if (!target) throw new Error("Unexpected product target");
        target.checkedAt = new Date().toISOString();
        if (result.product) {
          products.push({
            ...result.product, status: "tracked",
            ...(result.shop ? { storeId: result.shop.id, storeName: result.shop.name, storeUrl: result.shop.url } : {})
          });
          target.status = "monitoring";
          target.error = null;
          target.name = result.product.name;
          target.lastSuccessAt = result.product.observedAt;
          if (result.shop) {
            target.storeId = result.shop.id;
            target.storeName = result.shop.name;
            target.storeUrl = result.shop.url;
          }
        } else {
          target.status = "error";
          target.error = result.error || "商品读取失败";
          productErrors.push({ id: target.id, error: target.error, code: result.code, checkStartedAt: result.checkStartedAt });
        }
        saveTargets(targets);
        publish();
      }
    });
  } catch (error) {
    if (signal.aborted && !state.egoHold) return;
    if (!signal.aborted && !holdForUser(error)) state.browserError = error.message;
    for (const target of due.filter(item => item.status === "collecting")) {
      if (state.egoHold) {
        target.status = "queued";
        skipIds.add(target.id);
        continue;
      }
      target.status = "error";
      target.error = error.message;
      productErrors.push({ id: target.id, error: error.message });
    }
    saveTargets(targets);
  }
  if (state.egoHold && !products.length && !productErrors.length) return;
  recordOutcome(store, { name: store.shop.name, sample: {
    observedAt, products, productErrors,
    skippedProductIds: [...new Set([...skipIds, ...targets.filter(item => item.type === "product" && !due.includes(item)).map(item => item.id)])]
  } });
}

async function collectTarget(target) {
  queuedKeys.delete(target.key);
  const beforeStatus = state.status;
  const { signal } = controller;
  state.status = "adding";
  target.status = "collecting";
  saveTargets(targets);
  publish();
  try {
    if (target.type === "product") await collectPinned([target]);
    else {
      const store = allStores().find(item => item.shop.id === target.id);
      await require("./scrape").collectRound({
        shops: [{ ...store, collectionPlan: collectionPlan(live[target.id]) }],
        signal, onShop: result => { if (!signal.aborted) recordOutcome(store, result); }
      });
    }
  } catch (error) {
    if (signal.aborted || holdForUser(error)) {
      // Paused mid-request: keep the target queued so resume picks it up again.
      target.status = "queued";
      saveTargets(targets);
    } else {
      target.status = "error";
      target.error = error.message;
      saveTargets(targets);
      if (target.type === "shop") recordOutcome(allStores().find(item => item.shop.id === target.id), { error: error.message });
      state.lastError = error.message;
      state.browserError = error.message;
    }
  } finally {
    state.status = state.paused ? "paused" : beforeStatus === "error" ? "error" : "waiting";
    armConfirmed();
    publish();
  }
}

function queueTarget(target) {
  if (target.status === "removed" || (target.type === "product" && isRemoved("products", target.id))) return;
  if (queuedKeys.has(target.key)) return;
  queuedKeys.add(target.key);
  enqueue(() => collectTarget(target));
}

function confirmationProduct(confirmation) {
  if (isRemoved(confirmation.groupId, confirmation.productId)) return null;
  const entry = live[confirmation.groupId];
  const id = confirmation.productId;
  let product = entry?.schedule?.[id];
  if (!product?.url) {
    const baseline = allStores().find(store => store.shop.id === confirmation.groupId)?.samples || [];
    for (const sample of [...baseline,...(entry?.samples || [])].reverse()) {
      product = sample.products?.find(item => item.id === id && item.url);
      if (product) break;
    }
  }
  if (!product?.url) return null;
  return { id, url: product.url, key: confirmation.key,
    shopId: confirmation.groupId === "products" ? undefined : confirmation.groupId };
}

function ensureConfirmationSchedules() {
  for (const confirmation of confirmations) {
    const entry = live[confirmation.groupId] ||= { name: confirmation.groupId, samples: [] };
    initializeSchedule(entry, state.sessionId);
    if (entry.schedule[confirmation.productId]) continue;
    const product = confirmationProduct(confirmation);
    entry.schedule[confirmation.productId] = {
      name: product?.name || confirmation.productId, en: product?.en, url: product?.url,
      status: "candidate", sessionId: state.sessionId,
      lastRound: entry.samples.at(-1)?.sessionId === state.sessionId ? entry.samples.at(-1).round : 0,
      lastObservedAt: null, lastSoldExact: null, lastValid: false, noGrowthSince: null,
      mode: "normal", intervalMs: confirmedInterval, confirmed: true, confirmedAt: confirmation.confirmedAt,
      nextCheckAt: new Date().toISOString()
    };
  }
}

function armConfirmed() {
  clearTimeout(confirmedTimer);
  if (stopping || state.paused || !confirmations.length || confirmedQueued) {
    state.nextConfirmedRunAt = null;
    return;
  }
  ensureConfirmationSchedules();
  const active = confirmations.filter(item => !isRemoved(item.groupId, item.productId));
  if (!active.length) { state.nextConfirmedRunAt = null; return; }
  const times = active.map(item => {
    const next = live[item.groupId]?.schedule?.[item.productId]?.nextCheckAt;
    return Date.parse(next) || Date.now();
  });
  const next = Math.max(Date.now() + 1000, Math.min(...times));
  state.nextConfirmedRunAt = new Date(next).toISOString();
  // Confirmed products have their own page in the same Ego space. A long shop
  // round must not delay this timer. Keep only one confirmed batch in flight.
  confirmedTimer = setTimeout(async () => {
    if (stopping || state.paused || confirmedQueued) return;
    confirmedQueued = true;
    state.nextConfirmedRunAt = null;
    try { await runConfirmed(controller.signal); }
    catch (error) {
      if (!stopping && !state.paused) {
        state.confirmedBrowserError = error.message;
        log("confirmed check failed " + error.message);
      }
    } finally {
      confirmedQueued = false;
      state.confirming = false;
      if (!stopping) { armConfirmed(); publish(); }
    }
  }, Math.min(2147483647, Math.max(1, next - Date.now())));
}

async function runConfirmed(signal) {
  if (stopping || state.paused || signal.aborted) return;
  const cycleAt = new Date().toISOString();
  const requested = confirmations.filter(item => {
    if (isRemoved(item.groupId, item.productId)) return false;
    const next = live[item.groupId]?.schedule?.[item.productId]?.nextCheckAt;
    return !(Date.parse(next) > Date.now());
  });
  if (!requested.length) return;
  const groups = [...allStores(), ...groupsForTargets(targets).filter(store => store.shop.type === "products")];
  const results = new Map();
  const products = [];
  state.confirming = true;
  state.confirmedBrowserError = null;
  state.confirmedCompleted = 0;
  state.confirmedTotal = requested.length;
  publish();
  for (const confirmation of requested) {
    const result = results.get(confirmation.groupId) || {
      observedAt: cycleAt, cycleAt, channel: "confirmed", products: [], productErrors: [], skippedProductIds: []
    };
    results.set(confirmation.groupId, result);
    const product = confirmationProduct(confirmation);
    if (product) products.push(product);
    else {
      result.productErrors.push({ id: confirmation.productId, error: "商品链接记录不可用", checkStartedAt: new Date().toISOString() });
      state.confirmedCompleted += 1;
    }
  }
  try {
    await require("./scrape").collectProducts({
      products, signal, confirmed: true,
      onProduct: async result => {
        signal.throwIfAborted();
        const confirmation = requested.find(item => item.key === result.key);
        if (!confirmation) throw new Error("Unexpected confirmed product");
        const group = results.get(confirmation.groupId);
        if (result.product) group.products.push({
          ...result.product, status: confirmation.groupId === "products" ? "tracked" : "candidate",
          confirmationEpoch: confirmation.confirmedAt,
          ...(result.shop ? { storeId: result.shop.id, storeName: result.shop.name, storeUrl: result.shop.url } : {})
        });
        else group.productErrors.push({ id: confirmation.productId, error: result.error || "商品读取失败",
          code: result.code, checkStartedAt: result.checkStartedAt });
        const target = confirmation.groupId === "products" ? targets.find(item => item.type === "product" && item.id === confirmation.productId) : null;
        const active = confirmations.some(item => item.key === confirmation.key && item.confirmedAt === confirmation.confirmedAt);
        if (target && active) {
          target.checkedAt = new Date().toISOString();
          target.status = result.product ? "monitoring" : "error";
          target.error = result.product ? null : result.error;
          if (result.product) { target.name = result.product.name; target.lastSuccessAt = result.product.observedAt; }
          saveTargets(targets, confirmations);
        }
        state.confirmedCompleted += 1;
        publish();
      }
    });
  } catch (error) {
    if (!signal.aborted && !holdForUser(error)) {
      state.confirmedBrowserError = error.message;
      for (const confirmation of requested) {
        const group = results.get(confirmation.groupId);
        if (!group.products.some(product => product.id === confirmation.productId) &&
            !group.productErrors.some(item => item.id === confirmation.productId)) {
          group.productErrors.push({ id: confirmation.productId, error: error.message, checkStartedAt: new Date().toISOString() });
        }
      }
      state.lastError = error.message;
    }
  }
  if (stopping || ((state.paused || signal.aborted) && !state.egoHold)) return;
  const updated = [];
  for (const [groupId, sample] of results) {
    const store = groups.find(item => item.shop.id === groupId);
    if (!store) {
      // An orphaned confirmation cannot be queried. Never retry it every second.
      for (const c of requested.filter(c => c.groupId === groupId)) {
        live[groupId].schedule[c.productId].nextCheckAt = new Date(Date.now() + confirmedInterval).toISOString();
      }
      continue;
    }
    // A cancel/reconfirm during a request must not replace the new confirmation's baseline or deadline.
    const stillActive = id => {
      const requestedConfirmation = requested.find(item => item.groupId === groupId && item.productId === id);
      return confirmations.some(item => item.key === requestedConfirmation?.key && item.confirmedAt === requestedConfirmation.confirmedAt);
    };
    sample.products = sample.products.filter(product => stillActive(product.id));
    sample.productErrors = sample.productErrors.filter(product => stillActive(product.id));
    const checked = new Set([...sample.products.map(product => product.id), ...sample.productErrors.map(item => item.id)]);
    sample.skippedProductIds = Object.keys(live[groupId]?.schedule || {}).filter(id => !checked.has(id));
    if (!checked.size) continue;
    // Record in completion order even when shop and confirmation jobs overlap.
    sample.observedAt = new Date().toISOString();
    recordOutcome(store, { sample }, true);
    updated.push(store);
  }
  saveLive(live);
  if (updated.length) refreshAutomaticConfirmations(updated);
  if (!state.egoHold) state.lastConfirmedRunAt = new Date().toISOString();
  publish();
}

async function runRound(retryOnly = false, continuing = false) {
  if (stopping || state.paused) return;
  const { signal } = controller;
  state.browserError = null;
  const started = retryOnly || continuing ? Date.parse(state.roundStartedAt) : Date.now();
  const roundStores = allStores();
  const roundProducts = targets.filter(item => item.type === "product" && item.status !== "removed" && !isRemoved("products", item.id) && !queuedKeys.has(item.key)
    && !confirmations.some(confirmation => confirmation.groupId === "products" && confirmation.productId === item.id));
  if (!retryOnly && !continuing) state.round += 1;
  state.status = "collecting";
  state.roundStartedAt = new Date(started).toISOString();
  state.lastError = null;
  state.roundShopTotal = roundStores.length;
  if (!retryOnly && !continuing) {
    state.roundCompleted = 0;
    state.roundSuccess = 0;
    state.roundFailed = 0;
  }
  state.nextRunAt = new Date(started + intervalMs).toISOString();
  publish();
  log("round " + state.round + (continuing ? " resumed" : " started"));
  function counts() {
    const checked = roundStores.map(store => state.shops[store.shop.id]).filter(item => item?.checkedAt >= state.roundStartedAt);
    state.roundCompleted = checked.length;
    state.roundFailed = checked.filter(item => item.error).length;
    state.roundSuccess = checked.length - state.roundFailed;
  }
  try {
    const { collectRound } = require("./scrape");
    const onShop = result => {
      signal.throwIfAborted();
      const store = roundStores.find(item => item.shop.id === result.id);
      if (!store) throw new Error("Unexpected shop ID");
      recordOutcome(store, result);
      counts();
      publish();
    };
    // A verification is a recorded failure. Skip both quick retry paths for
    // this round. The next scheduled round still includes this store.
    const failedStores = () => roundStores.filter(store => {
      const status = state.shops[store.shop.id];
      return status?.error && status.errorCode !== "verification";
    });
    const planned = selected => selected.map(store => {
      const plan = collectionPlan(live[store.shop.id]);
      const confirmedIds = new Set(confirmations.filter(item => item.groupId === store.shop.id).map(item => item.productId));
      return { ...store, collectionPlan: {
        skipIds: [...new Set([...plan.skipIds, ...confirmedIds])],
        dueProducts: plan.dueProducts.filter(item => !confirmedIds.has(item.id))
      } };
    });
    const pending = retryOnly ? failedStores() : continuing
      ? roundStores.filter(store => !(state.shops[store.shop.id]?.checkedAt >= state.roundStartedAt))
      : roundStores;
    if (pending.length) await collectRound({ shops: planned(pending), signal, onShop });
    // Leave time for the next ordinary round. Do not let retries monopolize
    // the only shop page, or re-query a store already finished before handoff.
    const spare = Math.floor((started + intervalMs - Date.now() - 10000) / 95000);
    if (!signal.aborted && !retryOnly && spare > 0) {
      const retry = failedStores().filter(store => pending.includes(store)).slice(0, spare);
      if (retry.length) await collectRound({ shops: planned(retry), signal, onShop });
    }
  } catch (error) {
    // A user pause or an Ego handoff is not a failure of every pending shop.
    if (!signal.aborted && !holdForUser(error)) {
      state.browserError = error.message;
      state.lastError = error.message;
      for (const store of roundStores) {
        if (state.shops[store.shop.id]?.checkedAt >= state.roundStartedAt) continue;
        recordOutcome(store, { error: error.message });
      }
      counts();
      log("round failed " + error.message);
    } else {
      log("round " + state.round + " aborted for pause");
    }
  }
  if (!retryOnly && !signal.aborted && !stopping && !state.paused) await collectPinned(roundProducts);
  if (stopping || state.paused || signal.aborted) return;
  state.lastRoundAt = new Date().toISOString();
  state.status = state.roundSuccess ? "waiting" : "error";
  const next = Math.max(started + intervalMs, Date.now() + 1000);
  state.nextRunAt = new Date(next).toISOString();
  armConfirmed();
  publish();
  log("round " + state.round + " completed " + state.roundSuccess + "/" + roundStores.length);
  timer = setTimeout(() => enqueue(() => runRound()), next - Date.now());
}

const files = new Map([
  ["/", "index.html"], ["/index.html", "index.html"],
  ["/dashboard.js", "dashboard.js"], ["/dashboard.css", "dashboard.css"],
  ["/sales-metrics.js", "sales-metrics.js"],
  ["/records.js", "records.js"], ["/shops.js", "shops.js"],
  ["/data/shop-samples.js", "data/shop-samples.js"],
  ["/data/live.js", "data/live.js"], ["/data/monitor.js", "data/monitor.js"],
  ["/data/targets.js", "data/targets.js"],
  ["/assets/baseline.png", "assets/baseline.png"]
]);
const server = http.createServer(async (request, response) => {
  if (!["127.0.0.1:" + port, "localhost:" + port].includes(request.headers.host)) {
    response.writeHead(403); response.end(); return;
  }
  const url = new URL(request.url, "http://127.0.0.1");
  if (url.pathname === "/api/local-health" && request.method === "GET") {
    response.writeHead(200, {"Content-Type":"application/json","Cache-Control":"no-store"});
    response.end(JSON.stringify({service:"native-watch",root,pid:process.pid})); return;
  }
  response.setHeader("Cache-Control", "no-store");
  if (url.pathname === "/api/targets" && request.method === "POST") {
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    if (request.headers.origin && !["http://127.0.0.1:" + port, "http://localhost:" + port].includes(request.headers.origin)) {
      response.writeHead(403).end(JSON.stringify({ error: "请在本机销量看板添加链接" }));
      return;
    }
    if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
      response.writeHead(415).end(JSON.stringify({ error: "请提交 JSON 格式链接" }));
      return;
    }
    try {
      let body = "";
      for await (const chunk of request) {
        body += chunk.toString("utf8");
        if (Buffer.byteLength(body) > 8192) throw new Error("链接内容过长");
      }
      const result = addTarget(targets, allStores(), JSON.parse(body).url);
      if (result.target.type === "product" && isRemoved("products", result.target.id)) throw new Error("该商品已被移出监控");
      if (!result.alreadyExists) {
        queueTarget(result.target);
        publish();
      }
      response.writeHead(result.alreadyExists ? 200 : 202).end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400).end(JSON.stringify({ error: error.message }));
    }
    return;
  }
  if (url.pathname === "/api/control" && request.method === "POST") {
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    if (request.headers.origin && !["http://127.0.0.1:" + port, "http://localhost:" + port].includes(request.headers.origin)) {
      response.writeHead(403).end(JSON.stringify({ error: "请在本机销量看板操作自动采集" }));
      return;
    }
    if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
      response.writeHead(415).end(JSON.stringify({ error: "请提交 JSON 格式的开关状态" }));
      return;
    }
    try {
      let body = "";
      for await (const chunk of request) {
        body += chunk.toString("utf8");
        if (Buffer.byteLength(body) > 2048) throw new Error("开关内容过长");
      }
      const input = JSON.parse(body);
      await setCollection(input);
      response.writeHead(200).end(JSON.stringify({ paused: state.paused, egoHold: state.egoHold, status: state.status, nextRunAt: state.nextRunAt }));
    } catch (error) {
      response.writeHead(400).end(JSON.stringify({ error: error.message }));
    }
    return;
  }
  if (url.pathname === "/api/confirmations" && request.method === "POST") {
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    if (request.headers.origin && !["http://127.0.0.1:" + port, "http://localhost:" + port].includes(request.headers.origin)) {
      response.writeHead(403).end(JSON.stringify({ error: "请在本机销量看板管理已确认新品" }));
      return;
    }
    if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
      response.writeHead(415).end(JSON.stringify({ error: "请提交 JSON 格式的商品确认信息" }));
      return;
    }
    try {
      let body = "";
      for await (const chunk of request) {
        body += chunk.toString("utf8");
        if (Buffer.byteLength(body) > 8192) throw new Error("商品确认内容过长");
      }
      const input = JSON.parse(body);
      if (input.confirmed && isRemoved(input.groupId, input.productId)) throw new Error("该商品已被移出监控");
      const draft = [...confirmations];
      const policyDraft = { ...autoConfirmationPolicy, excluded: [...autoConfirmationPolicy.excluded] };
      const key = setConfirmation(draft, monitoredGroups(), live, input, policyDraft);
      const changed = draft.length !== confirmations.length;
      saveTargets(targets, draft, policyDraft);
      confirmations.splice(0, confirmations.length, ...draft);
      autoConfirmationPolicy = policyDraft;
      state.queryPolicy.autoConfirmation = autoConfirmationPolicy;
      ensureConfirmationSchedules();
      const entry = live[input.groupId];
      if (entry) {
        applySchedulePolicy(entry, confirmations, input.groupId);
        const schedule = entry.schedule[input.productId];
        if (changed && input.confirmed && schedule) schedule.nextCheckAt = new Date().toISOString();
        saveLive(live);
      }
      armConfirmed();
      publish();
      response.writeHead(200).end(JSON.stringify({ ...targetCatalog(), key }));
    } catch (error) {
      response.writeHead(400).end(JSON.stringify({ error: error.message }));
    }
    return;
  }
  if (request.method !== "GET") {
    response.writeHead(405).end();
    return;
  }
  if (["/api/monitor", "/api/live", "/api/targets"].includes(url.pathname)) {
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.end(JSON.stringify(url.pathname === "/api/monitor" ? state : url.pathname === "/api/live" ? live : targetCatalog()));
    return;
  }
  const file = files.get(url.pathname);
  if (!file) {
    response.writeHead(404).end();
    return;
  }
  const type = file.endsWith(".html") ? "text/html" : file.endsWith(".js") ? "text/javascript"
    : file.endsWith(".css") ? "text/css" : "image/png";
  response.setHeader("Content-Type", type + (type.startsWith("image") ? "" : "; charset=utf-8"));
  const stream = fs.createReadStream(path.join(root, file));
  stream.on("error", () => response.writeHead(404).end());
  stream.pipe(response);
});
server.on("error", error => {
  console.error(error.code === "EADDRINUSE" ? "采集器已经运行或端口 8796 正被使用。" : error.message);
  process.exit(1);
});
server.listen(port, "127.0.0.1", () => {
  fs.mkdirSync(dataDir, { recursive: true });
  ensureConfirmationSchedules();
  saveLive(live);
  saveTargets(targets, confirmations, autoConfirmationPolicy);
  refreshAutomaticConfirmations();
  publish();
  log("started session " + state.sessionId);
  if (state.paused) {
    state.status = "paused";
    state.nextRunAt = null;
    state.nextConfirmedRunAt = null;
    publish();
  } else if (process.argv.includes("--resume") && previousState?.status !== "collecting" && Date.parse(state.nextRunAt) > Date.now()) {
    state.status = "waiting";
    publish();
    timer = setTimeout(() => enqueue(() => runRound()), Date.parse(state.nextRunAt) - Date.now());
  } else enqueue(() => runRound(process.argv.includes("--retry-failed") && !!previousState?.roundStartedAt));
  if (!state.paused) {
    for (const target of targets.filter(item => ["queued", "collecting"].includes(item.status))) queueTarget(target);
  }
  armConfirmed();
  autoConfirmationTimer = setInterval(() => {
    if (stopping || state.paused) return;
    const additions = refreshAutomaticConfirmations();
    if (additions.length || state.autoConfirmationError) publish();
  }, 60000);
  publish();
});

function stop() {
  stopping = true;
  controller.abort();
  clearTimeout(timer);
  clearTimeout(confirmedTimer);
  clearInterval(autoConfirmationTimer);
  state.running = false;
  state.status = "stopped";
  state.nextRunAt = null;
  state.nextConfirmedRunAt = null;
  publish();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
