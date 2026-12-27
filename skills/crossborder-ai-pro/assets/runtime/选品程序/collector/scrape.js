"use strict";

const path = require("node:path");
const cp = require("node:child_process");
const { CONFIG, parseSold } = require("./lib");

const newest = /^(?:新品上架|最新上架|new arrivals?|newest|latest)$/i;
const sortButton = /排序方式|sort by/i;
const selectedSort = /(?:排序方式|sort by)\s*[:：]\s*(?:新品上架|最新上架|new arrivals?|newest|latest)/i;
const shopAddress = /^https:\/\/shop\.tiktok\.com\/us\/store\/[^/?#]+\/(\d+)\/?$/;
const productLinks = 'a[href*="/us/pdp/"]';
let chromium;

function installedChromium() {
  if (chromium) return chromium;
  try { chromium = require("playwright").chromium; }
  catch {
    const packageRoot = cp.execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "(Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation"],
      { timeout: 12000, encoding: "utf8", windowsHide: true }).trim();
    if (!packageRoot) throw new Error("本机未找到 Playwright 或 Codex 浏览器运行库");
    chromium = require(path.join(packageRoot, "dependencies", "node", "node_modules", "playwright")).chromium;
  }
  return chromium;
}

// Capture rendered product cards only. TikTok can display a numeric label, a rounded
// label, or no label. Keep headings, rating counts and prices out of the sale count.
function readCards({selector,skipIds}) {
  const seen = new Set();
  const skip = new Set(skipIds);
  const products = [];
  for (const link of document.querySelectorAll(selector)) {
    const url = new URL(link.href);
    const id = url.pathname.match(/\/(\d+)\/?$/)?.[1];
    const name = link.innerText.trim().replace(/\s+/g, " ");
    if (!id || url.hostname !== "shop.tiktok.com" || !name || seen.has(id) || !link.getClientRects().length) continue;
    seen.add(id);
    if (!skip.has(id)) {
      let card = link.parentElement;
      while (card.parentElement && card.parentElement.querySelectorAll(selector).length === 1) card = card.parentElement;
      const line = card.innerText.match(/(?:^|\s)([\d,.]+(?:\s*[KMB万千])?\+?)\s*(?:已售出|已售|sold)(?=\s|$)/i);
      products.push({id,name,en:name,url:url.origin+url.pathname,soldLabel:line ? line[1].replace(/\s/g,"") : "未显示"});
    }
    if (seen.size >= 20) break;
  }
  return {products,discoveredProductIds:[...seen],discoveredCount:seen.size,skippedProductIds:[...skip],productErrors:[]};
}

class PageFailure extends Error {
  constructor(message, retry = true) { super(message); this.retry = retry; }
}

async function selectNewest(page) {
  const button = page.getByRole("button", {name:sortButton}).first();
  await button.waitFor({state:"visible",timeout:10000});
  const option = page.getByText(newest).first();
  const selected = page.getByRole("button",{name:selectedSort});
  if (await selected.count()) return;
  const before = await page.evaluate(selector=>Array.from(document.querySelectorAll(selector),a=>a.href),productLinks);
  for (let attempt=0; attempt<5; attempt++) {
    if (await option.isVisible()) break;
    // The storefront's chip wrapper intercepts pointer events over its own button.
    // Invoke the visible HTML button's normal page-defined click handler.
    await button.evaluate(el=>el.click());
    if (await option.waitFor({state:"visible",timeout:2800}).then(()=>true,()=>false)) break;
  }
  if (!(await option.isVisible())) throw new PageFailure("店铺未提供可用的新品上架菜单");
  // An unchanged first screen can be legitimate for small shops. Detect an actual
  // list refresh independently of whether the final product IDs happen to differ.
  await page.evaluate(selector=>{
    const old=[...document.querySelectorAll(selector)];
    window.__shopCollectorListChanged=false;
    const observer=new MutationObserver(()=>{
      if (old.some(a=>!a.isConnected) || document.querySelectorAll(selector).length!==old.length) {
        window.__shopCollectorListChanged=true;
        observer.disconnect();
      }
    });
    observer.observe(document.body,{subtree:true,childList:true});
  },productLinks);
  await option.evaluate(el=>el.click());
  await selected.first().waitFor({state:"visible",timeout:7000});
  if (!before.length) return;
  await page.waitForFunction(({selector,before})=>{
    const links=Array.from(document.querySelectorAll(selector),a=>a.href);
    return window.__shopCollectorListChanged || links.join("\n")!==before.join("\n");
  },{selector:productLinks,before},{timeout:8500});
}

async function readShop(page,shop,skipIds) {
  const address = shopAddress.exec(shop.url);
  if(!address || address[1]!==String(shop.id)) throw new PageFailure("店铺链接和编号不匹配",false);
  const res = await page.goto(shop.url,{waitUntil:"domcontentloaded",timeout:22000});
  if (!res || res.status()>=400) throw new PageFailure("店铺响应 HTTP "+(res?.status() || "未知"),![401,403,404,429].includes(res?.status()));
  await page.waitForFunction(()=>document.body && ([...document.querySelectorAll("button")].some(b=>/排序方式|sort by/i.test(b.innerText)) ||
    /verify you are human|security check|安全验证|验证码|captcha/i.test(document.body.innerText.slice(0,500))),null,{timeout:10000});
  const challenge = page.getByText(/^(?:verify you are human|security check|complete the verification|安全验证|请完成验证|请先完成验证)[.!。]?$/i);
  if (await challenge.first().isVisible())
    throw new PageFailure("页面要求验证，未获得公开商品列表",false);
  await page.waitForLoadState("load",{timeout:10000}).catch(()=>{});
  await selectNewest(page);
  // Some storefronts expose the 新品上架 sort but return an empty result set there
  // (observed on newly opened US shops whose listings carry no new-arrival flag).
  // Fall back to the storefront's default list so the shop still gets a baseline;
  // the sample source records that the newest view was empty.
  let sortFallback=false;
  try {
    await page.waitForFunction(selector=>[...document.querySelectorAll(selector)].some(link=>link.innerText.trim() && link.getClientRects().length),
      productLinks,{timeout:8500});
  } catch (error) {
    const empty = await page.getByText(/^(?:No results found|未找到结果|没有找到相关商品)$/i).first().isVisible().catch(()=>false);
    if (!empty) throw error;
    await page.reload({waitUntil:"domcontentloaded",timeout:22000}).catch(()=>{});
    await page.waitForFunction(selector=>[...document.querySelectorAll(selector)].some(link=>link.innerText.trim() && link.getClientRects().length),
      productLinks,{timeout:12000}).catch(()=>{});
    sortFallback=true;
  }
  const scanned=await page.evaluate(readCards,{selector:productLinks,skipIds});
  const observedAt=new Date().toISOString();
  if(!scanned.discoveredCount) throw new PageFailure(sortFallback ? "店铺新品上架为空且默认列表未返回商品卡" : "店铺新品视图未返回商品卡");
  const finalUrl=new URL(page.url());
  const resolved=shopAddress.exec(finalUrl.origin+finalUrl.pathname);
  const sortConfirmed=await page.getByRole("button",{name:selectedSort}).count();
  if(resolved?.[1]!==address[1] || (!sortFallback && !sortConfirmed))
    throw new PageFailure("店铺身份或新品排序未能确认");
  for(const product of scanned.products){
    product.soldExact=parseSold(product.soldLabel);
    product.status="candidate";
  }
  const title=await page.title();
  return {id:String(shop.id),name:title.replace(/\s*[-|–]\s*TikTok Shop.*$/i,"").trim() || shop.name,
    sample:{observedAt,sortFallback,sortMode:"newest",
      source:(sortFallback ? "店铺默认排序（新品上架为空），当前可见前 " : "店铺新品上架排序，当前可见前 ")+scanned.discoveredCount+" 件",...scanned}};
}

function detailSales({shopId,allowMissing}) {
  const heading=document.querySelector("h1");
  if (!heading || !heading.innerText.trim() || !heading.getClientRects().length) return null;
  // The innermost section containing the H1 and seller identity is the product
  // summary. A larger ancestor also contains the seller's own lifetime sales.
  let section=heading.parentElement;
  while(section && section!==document.body && !section.querySelector('a[href*="/us/store/"]')) section=section.parentElement;
  if (!section || section===document.body) return null;
  const seller=section.querySelector('a[href*="/us/store/"]');
  const sellerUrl=new URL(seller.href);
  const sellerPath=sellerUrl.pathname.match(/^\/us\/store\/([^/]+)\/(\d+)\/?$/);
  if (!sellerPath || sellerUrl.origin!=="https://shop.tiktok.com" || (shopId && sellerPath[2]!==shopId)) return null;
  const shop={id:sellerPath[2],name:seller.innerText.trim().replace(/^(?:sold by|销售店铺|售卖店铺)\s*/i,"").trim() || sellerPath[1],
    url:sellerUrl.origin+sellerUrl.pathname};
  const matches=[];
  for (const span of section.querySelectorAll("span")) {
    if (!span.getClientRects().length) continue;
    const label=span.innerText.trim();
    const match=label.match(/^(?:已售(?:出)?|sold)\s*([\d,.]+\s*[KMB万千]?\+?)$/i) ||
      label.match(/^([\d,.]+\s*[KMB万千]?\+?)\s*(?:已售(?:出)?|sold)$/i);
    if(match) matches.push(match[1].replace(/\s/g,""));
  }
  if (matches.length!==1 && !allowMissing) return null;
  return {name:heading.innerText.trim(),soldLabel:matches.length===1 ? matches[0] : "未显示",shop};
}

function productAddress(value,id) {
  let u;
  try { u=new URL(value); } catch { return false; }
  if (u.origin!=="https://shop.tiktok.com" || u.username || u.password) return false;
  return u.pathname.match(/^\/us\/pdp\/(?:[^/]+\/)?(\d+)\/?$/)?.[1]===id;
}

async function openProduct(page,product,timeout) {
  const id=String(product.id);
  if (!productAddress(product.url,id)) throw new PageFailure("商品链接与编号不匹配");
  const response=await page.goto(product.url,{waitUntil:"domcontentloaded",timeout});
  if (!response?.ok() || !productAddress(page.url(),id)) throw new PageFailure("商品详情页返回错误或发生跳转");
}

async function checkDetails(context,shop,sample,plan,deadline,signal) {
  const seen = new Set([...sample.discoveredProductIds,...(plan.skipIds || [])]);
  let page;
  try {
    for (const product of plan.dueProducts || []) {
      const id=String(product.id);
      if (seen.has(id)) continue;
      seen.add(id);
      signal?.throwIfAborted();
      const budget=Math.min(14000,deadline-Date.now());
      if (budget<2000) {
        sample.productErrors.push({id,error:"本轮店铺复查时间已到，下轮继续",deferred:true});
        continue;
      }
      let timeout;
      try {
        if (!page || page.isClosed()) page=await context.newPage();
        const currentPage=page;
        timeout=setTimeout(()=>currentPage.close().catch(()=>{}),budget);
        await openProduct(page,product,budget);
        // Only a count in the verified product/seller identity's own
        // summary qualifies; store totals, recommendation cards and reviews do not.
        const label=await page.waitForFunction(detailSales,{shopId:String(shop.id),allowMissing:false},{timeout:4000});
        const {name,soldLabel}=await label.jsonValue();
        const soldExact=parseSold(soldLabel);
        if (soldExact===null) throw new PageFailure("详情页仅显示近似销量 "+soldLabel);
        sample.products.push({id,name,en:name,url:page.url(),soldLabel,soldExact,status:product.status || "candidate",
          origin:"product-detail",observedAt:new Date().toISOString()});
      } catch (error) {
        signal?.throwIfAborted();
        sample.productErrors.push({id,error:error instanceof PageFailure ? error.message : "详情页未能读取可核实的该商品精确销量"});
      } finally {
        clearTimeout(timeout);
      }
    }
  } finally {
    await page?.close().catch(()=>{});
  }
}

async function withBrowser(signal,read) {
  signal?.throwIfAborted();
  // Chrome uses the current Windows system proxy configuration (including PAC) by
  // default. Use the project's dedicated profile, never a personal browser profile.
  const context=await installedChromium().launchPersistentContext(CONFIG.profileDir,{
    executablePath:CONFIG.chrome,headless:false,locale:"zh-CN",timeout:25000,
    viewport:{width:1600,height:1000},args:["--start-minimized","--no-first-run","--no-default-browser-check"]
  });
  const cancel=()=>{context.close().catch(()=>{});};
  signal?.addEventListener("abort",cancel,{once:true});
  try { signal?.throwIfAborted(); return await read(context); }
  finally { signal?.removeEventListener("abort",cancel); await context.close().catch(()=>{}); }
}

async function collectProducts({products,onProduct,signal}) {
  if (!Array.isArray(products) || typeof onProduct!=="function") throw new Error("需要商品列表及采集回调");
  if (!products.length) return;
  await withBrowser(signal,async context=>{
    let next=0;
    async function worker(){
      while(next<products.length) {
        signal?.throwIfAborted();
        const source=products[next++];
        const checkStartedAt=new Date().toISOString();
        const id=String(source.id);
        const key=source.key ?? id;
        let page,outcome;
        try {
          if (!productAddress(source.url,id)) throw new PageFailure("商品链接与编号不匹配");
          page=await context.newPage();
          await openProduct(page,source,22000);
          const identity=await page.waitForFunction(detailSales,{allowMissing:true},{timeout:8000});
          let details=await identity.jsonValue();
          if (details.soldLabel==="未显示") {
            const sales=await page.waitForFunction(detailSales,{shopId:details.shop.id,allowMissing:false},{timeout:2500}).catch(()=>null);
            if (sales) details=await sales.jsonValue();
          }
          if (!productAddress(page.url(),id)) throw new PageFailure("商品详情页发生跳转");
          const {shop,name,soldLabel}=details;
          const url=new URL(page.url());
          outcome={key,id,checkStartedAt,shop,product:{id,name,en:name,url:url.origin+url.pathname,soldLabel,soldExact:parseSold(soldLabel),checkStartedAt,
            observedAt:new Date().toISOString(),origin:"product-detail",status:"tracked"}};
        } catch (error) {
          signal?.throwIfAborted();
          outcome={key,id,checkStartedAt,error:error instanceof PageFailure ? error.message : "未能读取该商品详情及所属店铺"};
        } finally { await page?.close().catch(()=>{}); }
        await onProduct(outcome);
      }
    }
    await Promise.all([worker(),worker()]);
  });
}

async function collectRound({shops,onShop,signal}) {
  if (typeof onShop!=="function" || !Array.isArray(shops)) throw new Error("需要店铺列表及采集回调");
  if (!shops.length) return;
  return withBrowser(signal,context=>collectShops(context,shops,onShop,signal));
}

async function collectShops(context,shops,onShop,signal) {
  let index=0;
  async function worker(){
    while(index<shops.length){
      signal?.throwIfAborted();
      const input=shops[index++];
      const shop=input.shop || input;
      const plan=input.collectionPlan || {};
      let outcome;
      // Bound both attempts in aggregate so a stalled page cannot stall all shops.
      const limit=Date.now()+70000;
      for(let attempt=0; attempt<2; attempt++){
        const page=await context.newPage();
        const timer=setTimeout(()=>page.close().catch(()=>{}),Math.min(38500,Math.max(1,limit-Date.now())));
        try {
          outcome=await readShop(page,shop,plan.skipIds || []);
          break;
        } catch(error) {
          signal?.throwIfAborted();
          const message=error instanceof PageFailure ? error.message :
            /net::ERR_[A-Z_]+/.exec(error.message)?.[0] || "店铺页面或新品排序加载超时";
          outcome={id:String(shop.id),name:shop.name,error:message};
          if(error.retry===false || Date.now()+1000>=limit) break;
        } finally {
          clearTimeout(timer);
          await page.close().catch(()=>{});
        }
        if(attempt===0) await new Promise(resolve=>setTimeout(resolve,1500));
      }
      if (plan.dueProducts?.length && (outcome.sample || outcome.error === "店铺已选新品上架，页面显示暂无商品")) {
        const details = outcome.sample || {observedAt:new Date().toISOString(),sortMode:"newest",source:"已跟踪新品详情复查",
          discoveryError:outcome.error,discoveredCount:0,discoveredProductIds:[],skippedProductIds:plan.skipIds || [],productErrors:[],products:[]};
        await checkDetails(context,shop,details,plan,Math.min(limit+12000,Date.now()+30000),signal);
        if (!outcome.sample && details.products.length) outcome={id:String(shop.id),name:shop.name,sample:details};
        else if (!outcome.sample) outcome.productErrors=details.productErrors;
      }
      await onShop(outcome);
    }
  }
  await Promise.all([worker(),worker()]);
}

module.exports={collectRound,collectProducts};

