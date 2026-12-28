import {marketCode,verifyZone} from './regions.mjs';
import { prefFile, readJson, resolvePrompt, saveJson } from './ledger.mjs';

const fields = new Set(['provider', 'model', 'allowOneGeneration', 'maxCredits', 'review', 'postProcessing',
  'tz', 'hours', 'dailyPerAccount', 'minGapMin', 'globalDailyCap', 'jitterMin', 'visibleTraceCode', 'size',
  'channel', 'market', 'account', 'accountMode', 'allowedUsernames', 'product', 'replacements', 'titleTemplate', 'finalSha256ByVideo',
  'generationMode', 'titleMode', 'musicDefault', 'latestMinute', 'accountPriority']);
const hasText = value => typeof value === 'string' && value.trim() !== '';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// One atomic write commits the choice and its audit entry together. The CLI holds the writer lock.
export async function remember(scope, patch, reason, file = prefFile) {
  if (!hasText(scope) || ['__proto__', 'constructor', 'prototype'].includes(scope)) throw Error('请指定 defaults 或完整的商品名称');
  if (!hasText(reason)) throw Error('请记录这次用户明确提出的选择或理由');
  if (!object(patch) || !Object.keys(patch).length) throw Error('需要要保存的偏好字段');
  const prefs = await readJson(file);
  const current = scope === 'defaults' ? prefs.defaults : (Object.hasOwn(prefs.products, scope) ? prefs.products[scope] : {});
  const before = {};
  const after = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!fields.has(key) || value === undefined) throw Error(`无法保存偏好字段 ${key}`);
    if (Object.hasOwn(current, key)) before[key] = current[key];
    if (key === 'replacements') {
      if (!object(value) || Object.entries(value).some(([k,v]) => !/^\[[^\[\]\r\n]+\]$/.test(k) || (v !== null && !hasText(v)))) throw Error('替换内容需要使用原文方括号占位符和对应文字');
      after[key] = { ...current[key], ...value };
    } else if (key === 'finalSha256ByVideo') {
      if (scope === 'defaults') throw Error('最终成片审核记录须保存到具体商品名下');
      if (!object(value) || Object.entries(value).some(([id, digest]) => !/^[a-zA-Z0-9_-]+$/.test(id) || typeof digest !== 'string' || !/^[a-f\d]{64}$/i.test(digest))) throw Error('finalSha256ByVideo 需要视频 ID 对应的 64 位十六进制 SHA-256');
      after[key] = { ...current[key], ...value };
    } else {
      after[key] = value;
    }
  }
  const entry = { at: new Date().toISOString(), scope, reason: reason.trim(), before, after };
  const updated = { ...current, ...after };
  if (scope === 'defaults') prefs.defaults = updated;
  else prefs.products[scope] = updated;
  (prefs.history ??= []).push(entry);
  await saveJson(file, prefs);
  return entry;
}

export function renderTitle(script, template) {
  if (!hasText(template)) return '';
  return template.replace(/\{(n|title)\}/g, (_, name) => name === 'n' ? String(script.number ?? 0) : script.title).trim();
}

export function checkSettings(script, settings) {
  const s = settings || {};
  const missing = [];
  if (s.generationMode === 'per-request') {
    if (!s.candidates?.length) missing.push('本批生成前指定渠道和模型，可按优先顺序给多个');
  } else {
    if (!['autonimbus', 'kanhai'].includes(s.provider)) missing.push('选择出片渠道 autonimbus 或 kanhai');
    if (!hasText(s.model)) missing.push('填写该渠道的实际模型 ID（按当前模型清单核对）');
    if (s.allowOneGeneration !== true) missing.push('确认每次正式发布可为所选脚本生成一条付费视频（allowOneGeneration=true）');
  }
  if (s.maxCredits != null) {
    if (typeof s.maxCredits !== 'number' || !Number.isFinite(s.maxCredits) || s.maxCredits < 0) missing.push('maxCredits 需要非负数字或 null');
    else missing.push(`当前无法核验模型的实时单条报价，不能按 ${s.maxCredits} 积分上限自动生成`);
  }
  if (!['existing-approval', 'technical'].includes(s.review)) missing.push('选择审核方式 existing-approval（沿用已审核成片）或 technical（自动技术检查）');
  if (!['original', 'existing-final', 'hook-3s'].includes(s.postProcessing)) missing.push('选择原片原声、前三秒钩子字幕或已审核后期版本');
  if (!/^\d{2,4}x\d{2,4}$/.test(s.size || '') || String(s.size).split('x').some(n => Number(n) === 0)) missing.push('填写生成分辨率，例如 720x1280');
  if (!marketCode(s.market) || (script.market && marketCode(script.market)!==marketCode(s.market))) missing.push('稿件市场与目标国家不一致或未识别');
  try { verifyZone(s.market,s.tz); } catch(e){missing.push(e.message);}
  if (!['shop', 'business'].includes(s.channel)) missing.push('选择灵途带货（shop）或普通发布（business）渠道');
  if (s.accountMode != null && !['fixed', 'rotate'].includes(s.accountMode)) missing.push('账号模式须为 fixed（指定账号）或 rotate（满额轮换）');
  if (s.allowedUsernames != null && (!Array.isArray(s.allowedUsernames) || s.allowedUsernames.some(name => !hasText(name) || !/^@?[\w.]+$/.test(name)))) missing.push('账号范围需要用户名数组，如没有指定名单请使用 []');
  if (s.accountMode !== 'rotate' && !['id', 'creatorId', 'username'].every(k => hasText(s.account?.[k]) && !/^DEMO_/i.test(s.account[k]))) missing.push('绑定真实发布账号，含字符串 id、creatorId 和 username');
  if (s.account != null && [s.account.countryCode,s.account.country,s.account.region].some(value=>hasText(value)&&marketCode(value)!==marketCode(s.market))) missing.push('指定账号地区与目标站点不符');
  if (s.channel === 'shop') {
    if (!hasText(s.product?.productId) || /^DEMO_/i.test(s.product.productId)) missing.push('绑定本次带货的商品 productId（字符串）');
    if (!['SHOP', 'SHOWCASE'].includes(s.product?.source)) missing.push('选择挂车商品来源 SHOP（店铺）或 SHOWCASE（橱窗）');
    if (!hasText(s.product?.title) || Array.from(s.product.title).length > 30) missing.push('填写 1–30 个字符的购物车商品标题');
  }
  if (!hasText(s.tz)) missing.push('选择发布排期时区，例如 America/New_York');
  else {
    try { new Intl.DateTimeFormat('en-US', {timeZone:s.tz}); }
    catch { missing.push(`排期时区无效：${s.tz}`); }
  }
  if (!Array.isArray(s.hours) || !s.hours.length || s.hours.some(h => !Number.isInteger(h) || h < 0 || h > 23)) missing.push('选择当地发布整点列表（0–23）');
  if (s.latestMinute != null && (!Number.isInteger(s.latestMinute) || s.latestMinute<0 || s.latestMinute>=1440)) missing.push('每日最晚排期需要有效的本地时间');
  for (const [key, label, min, max] of [['dailyPerAccount', '每账号每日条数', 1, 20], ['minGapMin', '同账号最小间隔分钟', 1, 720], ['jitterMin', '随机偏移分钟', 0, 120], ['globalDailyCap', '每日总量上限', 0, 500]]) {
    if (s[key] !== undefined && (!Number.isInteger(s[key]) || s[key] < min || s[key] > max)) missing.push(`${label}（${key}）应为 ${min}–${max} 的整数`);
  }
  if (s.visibleTraceCode !== undefined && typeof s.visibleTraceCode !== 'boolean') missing.push('visibleTraceCode 需要 true 或 false');
  const { remaining } = resolvePrompt(script, s.replacements ?? {});
  for (const marker of remaining) missing.push(`按实物填写提示词占位符 ${marker}`);
  if (s.titleMode==='workflow-model') return missing;
  if (!hasText(s.titleTemplate)) missing.push('填写平台发布标题，可用固定标题或 {n}、{title}（后者沿用源脚本标题的语言）');
  else if (/\{[^{}]*\}/.test(s.titleTemplate.replace(/\{(?:n|title)\}/g, ''))) missing.push('发布标题模板只支持 {n} 和 {title} 两个占位符');
  else if (Array.from(renderTitle(script, s.titleTemplate)).length > 4000) missing.push('灵途发布标题上限为 4000 字符');
  return missing;
}
