"use strict";

const { readJson, atomicWrite, normalizeScope } = require("./store");

function parseTarget(raw) {
  if (typeof raw !== "string" || raw.length > 4096) throw new Error("请输入 TikTok Shop 美区店铺或商品链接");
  let url;
  try { url = new URL(raw.trim()); }
  catch { throw new Error("链接格式不正确，请粘贴完整链接"); }
  if (url.protocol !== "https:" || url.hostname !== "shop.tiktok.com" || url.port || url.username || url.password) {
    throw new Error("请使用以 https://shop.tiktok.com/us/ 开头的公开链接");
  }
  const shop = url.pathname.match(/^\/us\/store\/([^/]+)\/(\d{15,22})\/?$/);
  const product = url.pathname.match(/^\/us\/pdp\/(?:[^/]+\/)?(\d{15,22})\/?$/);
  if (!shop && !product) throw new Error("链接应为美区店铺主页或单个商品详情页");
  const type = shop ? "shop" : "product";
  const id = shop ? shop[2] : product[1];
  return {
    key: type + ":" + id, type, id,
    url: type === "shop" ? url.origin + url.pathname.replace(/\/$/, "") : url.origin + "/us/pdp/" + id,
    name: type === "shop" ? decodeURIComponent(shop[1]) : "商品 " + id
  };
}

function loadTargets() {
  const saved = readJson("targets.json", { version: 1, targets: [] });
  if (!Array.isArray(saved.targets)) throw new Error("链接监控配置格式错误");
  return saved.targets;
}

function loadConfirmations() {
  return readJson("targets.json", {}).confirmations || [];
}

function loadAutoConfirmationPolicy() {
  const stored = readJson("targets.json", {}).autoConfirmationPolicy || {};
  if (stored.excluded != null && !Array.isArray(stored.excluded)) throw new Error("自动确认排除列表格式错误");
  return {
    enabled: true, windowMs: 6 * 60 * 60 * 1000, threshold: 10, comparison: ">",
    ...stored, excluded: [...new Set(stored.excluded || [])]
  };
}

function saveTargets(targets, confirmations = loadConfirmations(), autoConfirmationPolicy = loadAutoConfirmationPolicy()) {
  const saved = readJson("targets.json", { version: 1 });
  const json = JSON.stringify({ ...saved, targets, confirmations, autoConfirmationPolicy });
  atomicWrite("targets.json", json);
  atomicWrite("targets.js", "window.MONITOR_TARGETS = " + json + ";\n");
}

function addTarget(targets, stores, url) {
  const parsed = parseTarget(url);
  const registered = targets.find(target => target.key === parsed.key);
  if (registered) return { target: registered, alreadyExists: true, status: registered.status };
  if (parsed.type === "shop") {
    const existing = stores.find(store => store.shop.id === parsed.id);
    if (existing) return {
      target: { ...parsed, name: existing.shop.name, url: existing.shop.url, status: "monitoring" },
      alreadyExists: true, status: "monitoring"
    };
  }
  const target = { ...parsed, addedAt: new Date().toISOString(), status: "queued" };
  targets.push(target);
  try { saveTargets(targets); }
  catch (error) { targets.pop(); throw error; }
  return { target, alreadyExists: false, status: "queued" };
}

function groupsForTargets(targets) {
  const groups = targets.filter(target => target.type === "shop").map(target => ({
    shop: { id: target.id, name: target.name, url: target.url, type: "shop" },
    scope: { mode: "newest" }, baseline: { items: [] }, samples: []
  }));
  if (targets.some(target => target.type === "product")) groups.push({
    shop: { id: "products", name: "单个商品", type: "products" },
    scope: { mode: "direct" }, baseline: { items: [] }, samples: []
  });
  return groups;
}

function setConfirmation(confirmations, stores, live, input, autoConfirmationPolicy) {
  if (typeof input?.groupId !== "string" || typeof input.productId !== "string" || typeof input.confirmed !== "boolean") {
    throw new Error("请选择要确认的商品");
  }
  const store = stores.find(item => item.shop.id === input.groupId);
  if (!store) throw new Error("店铺或商品分组不存在");
  const key = input.groupId + ":" + input.productId;
  const index = confirmations.findIndex(item => item.key === key);
  if (!input.confirmed) {
    if (index >= 0) confirmations.splice(index, 1);
    if (autoConfirmationPolicy && !autoConfirmationPolicy.excluded.includes(key)) {
      autoConfirmationPolicy.excluded = [...autoConfirmationPolicy.excluded, key];
    }
    return key;
  }
  const samples = [...store.samples, ...(live[input.groupId]?.samples || [])];
  const latest = samples
    .filter(sample => sample.sortMode != null ? ["newest", "direct"].includes(sample.sortMode)
      : /^(?:Chrome\s+)?(?:店铺)?新品上架(?:排序|列表|$)/.test(sample.source || ""))
    .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
  const source = latest.find(sample => sample.products.some(item => item.id === input.productId));
  const raw = source?.products.find(item => item.id === input.productId);
  const product = raw && normalizeScope(store, { ...source, products: [{ ...raw }] }, samples).products[0];
  if (!product || ["old", "baseline"].includes(product.status)) throw new Error("该商品尚未采集或已被排除");
  if (index < 0) {
    confirmations.push({ key, groupId: input.groupId, productId: input.productId, confirmedAt: new Date().toISOString(), source: "manual" });
  } else if (confirmations[index].source !== "manual") {
    confirmations[index] = { ...confirmations[index], source: "manual" };
  }
  if (autoConfirmationPolicy) autoConfirmationPolicy.excluded = autoConfirmationPolicy.excluded.filter(id => id !== key);
  return key;
}

module.exports = { parseTarget, loadTargets, loadConfirmations, loadAutoConfirmationPolicy, saveTargets, addTarget, groupsForTargets, setConfirmation };
