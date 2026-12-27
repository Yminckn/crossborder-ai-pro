"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { CONFIG, launch, waitDevtools, openPage, sleep } = require("./lib");

fs.mkdirSync(CONFIG.debugDir, { recursive: true });
const logFile = path.join(CONFIG.debugDir, "login.log");
const log = line => {
  const text = new Date().toISOString() + " " + line;
  fs.appendFileSync(logFile, text + "\n", "utf8");
  console.log(text);
};

const PROBE = "(() => {" +
  "var t = document.body.innerText || '';" +
  "var top = t.slice(0, 400);" +
  "var loggedOut = top.indexOf('Log in') >= 0 || top.indexOf('登录') >= 0;" +
  "var links = 0; var all = document.querySelectorAll('a');" +
  "for (var i = 0; i < all.length; i += 1) { if (all[i].href.indexOf('/pdp/') >= 0) links += 1; }" +
  "return { loggedOut: loggedOut, links: links, head: top.split(String.fromCharCode(10)).join(' ').slice(0, 110) };" +
  "})()";

(async () => {
  fs.writeFileSync(logFile, "", "utf8");
  const port = 9411;
  log("启动可见浏览器，配置目录 " + CONFIG.profileDir);
  launch(true, port);
  await waitDevtools(port);
  const page = await openPage(port);
  await page.goto(CONFIG.shopUrl, 7000);
  log("已打开店铺页，等待登录（最多 15 分钟）");

  const deadline = Date.now() + 15 * 60 * 1000;
  let state = null;
  while (Date.now() < deadline) {
    await sleep(4000);
    try {
      state = await page.evaluate(PROBE);
      log("检查: 未登录=" + state.loggedOut + " 商品链接=" + state.links + " | " + state.head);
      if (!state.loggedOut && state.links >= 8) break;
    } catch (error) {
      log("检查失败: " + error.message);
    }
  }

  if (!state || state.loggedOut) {
    log("超时：仍未检测到登录态");
    page.close();
    process.exit(1);
  }

  log("登录成功，保存配置并关闭窗口");
  page.close();
  try {
    const version = await (await fetch("http://127.0.0.1:" + port + "/json/version")).json();
    const browserWs = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise(resolve => { browserWs.onopen = resolve; setTimeout(resolve, 3000); });
    browserWs.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    await sleep(2000);
  } catch (error) {
    log("关闭浏览器失败: " + error.message);
  }
  log("完成");
  process.exit(0);
})().catch(error => { log("失败: " + error.stack); process.exit(1); });
