"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
// The dashboard's 30-minute sales alert is independent of the 10-minute query cadence.
const alertWindowMs = 30 * 60 * 1000;

const root = path.resolve(__dirname, "..");
const dataDir = path.join(root, "data");

function loadShops() {
  const context = vm.createContext({ window: {} });
  for (const file of ["records.js", "data/shop-samples.js", "shops.js"]) {
    vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context, { timeout: 1000 });
  }
  const stores = [context.window.SHOP_RECORDS, ...context.window.ADDED_SHOPS];
  return JSON.parse(JSON.stringify(stores));
}

function readJson(name, fallback) {
  const file = path.join(dataDir, name);
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function atomicWrite(name, value) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, name);
  const temporary = file + "." + process.pid + ".tmp";
  fs.writeFileSync(temporary, value, "utf8");
  fs.renameSync(temporary, file);
}

function saveLive(live) {
  const json = JSON.stringify(live);
  atomicWrite("live.json", json);
  atomicWrite("live.js", "window.SHOP_LIVE = " + json + ";\n");
}

function saveState(state) {
  const json = JSON.stringify(state);
  atomicWrite("monitor.json", json);
  atomicWrite("monitor.js", "window.MONITOR_STATE = " + json + ";\n");
}

function exact(product) {
  return Number.isSafeInteger(product?.soldExact) && product.soldExact >= 0;
}

function alertsForSample(store, current, previous, history = previous ? [previous] : []) {
  return current.products.flatMap(product => {
    if (!product.confirmed || !product.confirmedAt || !exact(product)) return [];
    let before;
    let priorSample;
    for (let index = history.length - 1; index >= 0; index--) {
      const candidate = history[index];
      if (candidate.sessionId !== current.sessionId) break;
      if (candidate.productErrors?.some(item => item.id === product.id)) break;
      const reading = candidate.products.find(item => item.id === product.id);
      if (reading) { before = reading; priorSample = candidate; break; }
      if (!candidate.skippedProductIds?.includes(product.id)) break;
    }
    if (!before?.confirmed || before.confirmedAt !== product.confirmedAt || !exact(before)) return [];
    const observedAt = product.observedAt || current.observedAt;
    const previousAt = before.observedAt || priorSample.observedAt;
    const elapsed = Date.parse(observedAt) - Date.parse(previousAt);
    if (!(elapsed > 0 && elapsed <= alertWindowMs)) return [];
    const delta = product.soldExact - before.soldExact;
    if (delta < 3) return [];
    return [{
      id: current.id + ":" + product.id,
      shopId: store.shop.id, shopName: store.shop.name, productId: product.id,
      name: product.name, from: before.soldExact, to: product.soldExact, delta,
      previousAt, observedAt
    }];
  });
}

function normalizeScope(store, sample, history) {
  const known = new Map();
  for (const prior of [...store.samples, ...history]) {
    for (const product of prior.products || []) known.set(product.id, product);
  }
  const beijingDay = value => new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date(value));
  sample.products = sample.products.map(product => {
    const before = known.get(product.id);
    const listedAt = before?.listedAt || product.listedAt;
    const title = String(product.en || product.name).toLocaleLowerCase();
    const inScreenshot = (store.baseline?.items || []).some(item =>
      item.en && title.startsWith(item.en.toLocaleLowerCase()));
    let status = "candidate";
    if (product.status === "tracked") status = "tracked";
    else if (inScreenshot) status = "baseline";
    else if (["old", "baseline"].includes(before?.status)) status = before.status;
    else if (store.scope?.mode === "date" && listedAt && Number.isFinite(Date.parse(listedAt))) {
      const day = beijingDay(listedAt);
      status = day < store.scope.since ? "old" : day <= beijingDay(sample.observedAt) ? "new" : "candidate";
    } else if (before?.status === "new") status = "new";
    return { ...product, status, ...(listedAt ? { listedAt } : {}) };
  });
  return sample;
}

module.exports = { alertWindowMs, root, dataDir, loadShops, readJson, atomicWrite, saveLive, saveState, alertsForSample, normalizeScope };
