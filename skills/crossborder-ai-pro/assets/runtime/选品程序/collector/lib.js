"use strict";
/**
 * 选品观察台 · 销量采集器
 * 用法：
 *   node collector.js --login      打开可见窗口，手动登录一次（登录态保存在专用配置目录）
 *   node collector.js --discover   登录后抓一次页面结构，输出到 debug/ 便于核对选择器
 *   node collector.js              执行一次采集，把结果追加进 records.js
 *   node collector.js --dry        采集但不写文件，打印结果
 */
const cp = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const CONFIG = {
  shopUrl: "https://shop.tiktok.com/us",
  pdpBase: "https://shop.tiktok.com/us/pdp/",
  chrome: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  profileDir: path.resolve(__dirname, "..", ".browser-profile"),
  recordsPath: path.join(__dirname, "..", "records.js"),
  debugDir: path.join(__dirname, "debug"),
  maxProducts: 24,
  pageSettleMs: 6000,
  pdpSettleMs: 2500,
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function launch(visible, port) {
  fs.mkdirSync(CONFIG.profileDir, { recursive: true });
  const args = [
    "--no-first-run", "--no-default-browser-check", "--disable-crash-reporter",
    "--disable-breakpad", "--disable-features=Translate",
    "--remote-debugging-port=" + port,
    "--user-data-dir=" + CONFIG.profileDir,
  ];
  if (!visible) args.push("--headless=new", "--disable-gpu", "--window-size=1440,1200");
  else args.push("--window-size=1440,1100");
  args.push("about:blank");
  return cp.spawn(CONFIG.chrome, args, { stdio: "ignore", detached: visible, windowsHide: false });
}

async function waitDevtools(port, timeoutMs = 25000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return await response.json();
    } catch { /* 还没起来 */ }
    await sleep(300);
  }
  throw new Error("Chrome 调试端口没起来");
}

async function openPage(port) {
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?url=about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("CDP 连接失败"));
  });
  let nextId = 1;
  const pending = new Map();
  ws.onmessage = event => {
    const message = JSON.parse(String(event.data));
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message.result ?? message.error);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}) => new Promise(resolve => {
    const id = nextId++;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1200, deviceScaleFactor: 1, mobile: false });
  return {
    send,
    close: () => { try { ws.close(); } catch {} },
    async goto(url, settleMs) {
      await send("Page.navigate", { url });
      await sleep(settleMs);
    },
    async text() {
      const result = await send("Runtime.evaluate", { expression: "document.body ? document.body.innerText : ''", returnByValue: true });
      return String(result.result?.value ?? "");
    },
    async evaluate(expression) {
      const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error("页面脚本出错: " + JSON.stringify(result.exceptionDetails).slice(0, 300));
      return result.result?.value;
    },
  };
}

function parseSold(label) {
  const text = String(label ?? "").trim().replace(/\s*(?:已售出|已售|sold)$/i, "").trim();
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(text)) return null;
  const value = Number(text.replace(/,/g, ""));
  return Number.isSafeInteger(value) ? value : null;
}

module.exports = { CONFIG, launch, waitDevtools, openPage, parseSold, sleep };
