"use strict";

const { parseSold } = require("./lib");
const ego = require("./ego");
const shopAddress = /^https:\/\/shop\.tiktok\.com\/us\/store\/[^/?#]+\/(\d+)\/?$/;
const productLinks = 'a[href*="/us/pdp/"]';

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

// Runs inside the page. Use the same control for waiting and clicking. No
// system pointer, keyboard, foreground activation or external dependencies.
function sortControl({ part, click = false }) {
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
  const label = el => (el.innerText || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ");
  const pattern = part === "option" ? /^(?:新品上架|最新上架|new arrivals?|newest|latest)$/i
    : part === "selected" ? /(?:排序方式|sort by)\s*[:：]\s*(?:新品上架|最新上架|new arrivals?|newest|latest)/i
    : /排序方式|sort by/i;
  const selector = part === "option"
    ? 'button, [role="option"], [role="menuitem"], li, span, div, p, label, a'
    : 'button, [role="button"]';
  const el = Array.from(document.querySelectorAll(selector)).find(node =>
    (part !== "option" || pattern.test(node.textContent.trim())) &&
    visible(node) && pattern.test(label(node)) &&
    (part !== "option" || !Array.from(node.children).some(child => pattern.test(label(child)))));
  if (click && el) el.click();
  return !!el;
}

async function waitForShop(page, predicate, args, timeout, message) {
  try {
    await page.waitForFunction(predicate,args,{timeout,polling:250});
  } catch (error) {
    if (!/timeout|timed out/i.test(error.name+" "+error.message)) throw error;
    throw new PageFailure(message+"（页面超时）");
  }
}

async function selectNewest(page) {
  await waitForShop(page,sortControl,{part:"button"},15000,"店铺排序按钮未加载");
  if (await page.evaluate(sortControl, {part:"selected"})) return;
  const before = await page.evaluate(selector=>Array.from(document.querySelectorAll(selector),a=>a.href),productLinks);
  for (let attempt=0; attempt<5; attempt++) {
    if (await page.evaluate(sortControl,{part:"option"})) break;
    await page.evaluate(sortControl,{part:"button",click:true});
    if (await page.waitForFunction(sortControl,{part:"option"},{timeout:2800}).catch(()=>false)) break;
  }
  if (!(await page.evaluate(sortControl,{part:"option"}))) throw new PageFailure("店铺未提供可用的新品上架菜单");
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
  await page.evaluate(sortControl,{part:"option",click:true});
  await waitForShop(page,sortControl,{part:"selected"},9000,"店铺未切换到新品排序");
  if (!before.length) return;
  await waitForShop(page,({selector,before})=>{
    const links=Array.from(document.querySelectorAll(selector),a=>a.href);
    return window.__shopCollectorListChanged || links.join("\n")!==before.join("\n");
  },{selector:productLinks,before},10000,"新品商品列表未完成刷新");
}

async function readShop(page,shop,skipIds) {
  const address = shopAddress.exec(shop.url);
  if(!address || address[1]!==String(shop.id)) throw new PageFailure("店铺链接和编号不匹配",false);
  await navigate(page, shop.url, 22000);
  const committed = new URL(await page.url());
  if (shopAddress.exec(committed.origin+committed.pathname)?.[1] !== address[1])
    throw new PageFailure("店铺链接发生跳转，未操作页面",false);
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
    await detectChallenge(page);
    const empty = await page.evaluate(() => /^(?:No results found|未找到结果|没有找到相关商品)$/im.test(document.body.innerText));
    if (!empty) throw error;
    await page.reload({waitUntil:"domcontentloaded",timeout:22000});
    await page.waitForFunction(selector=>[...document.querySelectorAll(selector)].some(link=>link.innerText.trim() && link.getClientRects().length),
      productLinks,{timeout:12000}).catch(()=>{});
    sortFallback=true;
  }
  await detectChallenge(page);
  const scanned=await page.evaluate(readCards,{selector:productLinks,skipIds});
  const observedAt=new Date().toISOString();
  if(!scanned.discoveredCount) throw new PageFailure(sortFallback ? "店铺新品上架为空且默认列表未返回商品卡" : "店铺新品视图未返回商品卡");
  const finalUrl=new URL(await page.url());
  const resolved=shopAddress.exec(finalUrl.origin+finalUrl.pathname);
  const sortConfirmed=await page.evaluate(sortControl,{part:"selected"});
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

// Detect an actual verification screen before retrying a slow page. Never
// treat a product title containing a word such as "captcha" as an instruction.
function verificationScreen() {
  const text = document.body?.innerText?.slice(0,800) || "";
  return /^(?:TikTok\s*[-|–]\s*)?(?:security check|安全验证|captcha)(?:\s*[-|–]\s*TikTok)?$/i.test(document.title.trim())
    || /^(?:verify to continue|verify you are human|complete the verification|drag the puzzle piece into place|请完成安全验证|请完成下方验证)\s*[.!！。]?\s*$/im.test(text);
}

// A verification screen ends this item. Never interact with the challenge,
// infer a sales count, or request the same page again in the current round.
class VerificationRequired extends PageFailure {
  constructor() { super("TikTok 要求验证，本次查询失败，已跳过",false); }
}

async function detectChallenge(page) {
  if (await page.evaluate(verificationScreen) === true) throw new VerificationRequired();
}

async function navigate(page, url, timeout) {
  // Wait for a committed NEW document, then for the actual seller or sort
  // control. Unrelated deferred scripts must not gate the whole batch. If
  // navigation never commits, never inspect the old page as a new reading.
  let response;
  try {
    response = await page.goto(url,{waitUntil:"commit",timeout});
  } catch (error) {
    if (/timeout|timed out/i.test(error.name+" "+error.message))
      throw new PageFailure("页面导航超时");
    throw error;
  }
  await detectChallenge(page);
  const status = await page.evaluate(() => performance.getEntriesByType("navigation")[0]?.responseStatus) || Number(response?.status);
  if (status >= 400) throw new PageFailure("页面响应 HTTP "+status,![401,403,404,429].includes(status));
}

async function readProduct(page, product, shopId, timeout, requireExact = false) {
  const id=String(product.id);
  if (!productAddress(product.url,id)) throw new PageFailure("商品链接与编号不匹配",false);
  const deadline = Date.now()+timeout;
  const remaining = maximum => Math.max(1,Math.min(maximum,deadline-Date.now()));
  await navigate(page,product.url,remaining(22000));
  if (!productAddress(await page.url(),id)) throw new PageFailure("商品详情页发生跳转",false);
  // A known store is an identity check, not a requirement for an exact label.
  // Preserve rounded PDP labels for display, but never use them as exact counts.
  const args = { shopId, allowMissing:!requireExact };
  let details = await page.evaluate(detailSales,args);
  if (!details) {
    // Ego waitForFunction returns a boolean, so re-read the summary after hydration.
    await page.waitForFunction(detailSales,args,{timeout:remaining(requireExact ? 5000 : 11000),polling:300})
      .catch(error=>{ if (!/timeout|timed out/i.test(error.name+" "+error.message)) throw error; });
    details = await page.evaluate(detailSales,args);
  }
  if (!details) {
    const reason = await page.evaluate(() => {
      const text = document.title + " " + (document.body?.innerText.slice(0,500) || "");
      if (/unavailable|no longer available|已下架|商品不存在|暂不可用/i.test(text)) return "页面显示商品已下架或暂不可用";
      if (!document.querySelector("h1")) return "商品详情未加载完成";
      return "未能核实商品所属店铺或销量";
    });
    throw new PageFailure(reason,false);
  }
  if (details.soldLabel==="未显示") {
    const exact={shopId:details.shop.id,allowMissing:false};
    if (await page.waitForFunction(detailSales,exact,{timeout:remaining(2500)}).catch(()=>false)) {
      details = await page.evaluate(detailSales,exact) || details;
    }
  }
  await detectChallenge(page);
  const finalUrl=await page.url();
  if (!productAddress(finalUrl,id)) throw new PageFailure("商品详情页发生跳转",false);
  const {shop,name,soldLabel}=details;
  const soldExact=parseSold(soldLabel);
  if (requireExact && soldExact===null) throw new PageFailure("详情页未提供精确销量");
  const url=new URL(finalUrl);
  return {shop,product:{id,name,en:name,url:url.origin+url.pathname,soldLabel,soldExact,
    observedAt:new Date().toISOString(),origin:"product-detail",status:requireExact ? product.status || "candidate" : "tracked"}};
}

function describe(error, fallback) {
  if (ego.controlChanged(error) || /EGO_TASK_SPACE/i.test(error.message)) throw error;
  if (error instanceof PageFailure) return error.message;
  const network = /net::ERR_[A-Z0-9_]+/.exec(error.message)?.[0];
  if (network) return network;
  if (/timeout|timed out|unresponsive/i.test(error.name+" "+error.message)) return fallback+"（页面超时）";
  return fallback;
}

// A challenge may replace a page after DOMContentLoaded or during sorting.
async function pageFailure(page, error, fallback) {
  const message = describe(error,fallback);
  if (!(error instanceof VerificationRequired) &&
      !(error instanceof PageFailure && /链接|导航超时/.test(message)) && !/^net::ERR/.test(message)) {
    try { await detectChallenge(page); }
    catch (next) {
      if (next instanceof VerificationRequired) error=next;
      else describe(next,fallback); // Propagate a real user takeover.
    }
  }
  return error instanceof VerificationRequired
    ? {error:error.message,code:"verification"} : {error:message};
}

async function checkDetails(page, shop, sample, plan, deadline) {
  const seen = new Set([...sample.discoveredProductIds,...(plan.skipIds || [])]);
  for (const product of plan.dueProducts || []) {
    const id=String(product.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const budget=Math.min(14000,deadline-Date.now());
    if (budget<2000) {
      sample.productErrors.push({id,error:"本轮店铺复查时间已到，下轮继续",deferred:true});
      continue;
    }
    try {
      const detail=await readProduct(page,product,String(shop.id),budget,true);
      sample.products.push(detail.product);
    } catch (error) {
      sample.productErrors.push({id,...await pageFailure(page,error,"详情页未能读取可核实的该商品精确销量")});
    }
  }
}

async function productResult(page, source, timeout) {
  const checkStartedAt=new Date().toISOString();
  const id=String(source.id);
  const key=source.key ?? id;
  try {
    const {product,shop}=await readProduct(page,source,source.shopId,timeout);
    return {key,id,checkStartedAt,shop,product:{...product,checkStartedAt}};
  } catch (error) {
    return {key,id,checkStartedAt,...await pageFailure(page,error,"未能读取该商品详情及所属店铺")};
  }
}

async function shopResult(page, input) {
  const { shop, collectionPlan:plan }=input;
  const limit=Date.now()+70000;
  let outcome;
  for (let attempt=0; attempt<2; attempt++) {
    try {
      outcome=await readShop(page,shop,plan.skipIds);
      break;
    } catch(error) {
      outcome={id:String(shop.id),name:shop.name,...await pageFailure(page,error,"店铺页面或新品排序加载超时")};
      if(outcome.code==="verification" || error.retry===false || Date.now()+22000>=limit) break;
    }
  }
  if (outcome.sample && plan.dueProducts.length) {
    // Reuse the same background page for off-list items instead of making a tab per SKU.
    await checkDetails(page,shop,outcome.sample,plan,Math.min(limit+12000,Date.now()+30000));
  }
  return outcome;
}

// Native Ego worker. p1 may be an extension-controlled New Tab, which is not a
// usable document. Leave that tab alone and use a managed about:blank in this space.
async function collectPages(task, {kind,items,useAnchor}, onRow) {
  const tabs=await task.tabs();
  const anchor=useAnchor && tabs.find(t=>t.label==="p1" && t.openedBy==="agent" &&
    (t.url==="about:blank" || t.url.startsWith("https://shop.tiktok.com/")));
  // One worker per queue. A new confirmed cycle must fit into its ten
  // minutes even if the shop is slow. Redistribute unused time as we go.
  if (!items.length) return;
  const deadline=Date.now()+535000;
  const page=anchor ? task.page(anchor.label) : await task.newPage();
  let controlLost=false;
  try {
    for (let i=0;i<items.length;i++) {
      const budget=kind==="confirmed"
        ? Math.max(1500,Math.min(30000,Math.floor((deadline-Date.now())/(items.length-i))-150))
        : 30000;
      const result=kind==="shops" ? await shopResult(page,items[i]) : await productResult(page,items[i],budget);
      await onRow(result);
    }
  } catch (error) {
    controlLost=ego.controlChanged(error) || /EGO_TASK_SPACE/i.test(error.message);
    throw error;
  } finally {
    if (!anchor && !controlLost) await page.close().catch(()=>{});
  }
}

async function collectProducts({products,onProduct,signal,confirmed=false}) {
  if (!Array.isArray(products) || typeof onProduct!=="function") throw new Error("需要商品列表及采集回调");
  const items=products.map(({key,id,url,shopId})=>({key,id,url,shopId}));
  await ego.collect(confirmed ? "confirmed" : "products",items,signal,onProduct);
}

async function collectRound({shops,onShop,signal}) {
  if (typeof onShop!=="function" || !Array.isArray(shops)) throw new Error("需要店铺列表及采集回调");
  const items=shops.map(input=>{
    const {id,name,url}=input.shop || input;
    const {skipIds=[],dueProducts=[]}=input.collectionPlan || {};
    return {shop:{id,name,url},collectionPlan:{skipIds,
      dueProducts:dueProducts.map(({id,url,status})=>({id,url,status}))}};
  });
  await ego.collect("shops",items,signal,onShop);
}

module.exports={collectRound,collectProducts,collectPages,verificationScreen};
