// Account country and type use the same provider metadata in the browser and before publication.
(function (scope) {
  'use strict';
  const COUNTRY_DEF = [
    ['英国', '非欧盟', 'united kingdom', 'great britain', 'britain', 'england', 'uk', 'gb'],
    ['意大利', '欧盟', 'italy', 'italia', 'it'],
    ['西班牙', '欧盟', 'spain', 'españa', 'es'],
    ['法国', '欧盟', 'france', 'fr'],
    ['德国', '欧盟', 'germany', 'deutschland', 'de'],
    ['荷兰', '欧盟', 'netherlands', 'holland', 'nl'],
    ['比利时', '欧盟', 'belgium', 'be'],
    ['波兰', '欧盟', 'poland', 'pl'],
    ['爱尔兰', '欧盟', 'ireland', 'ie'],
    ['葡萄牙', '欧盟', 'portugal', 'pt'],
    ['奥地利', '欧盟', 'austria', 'at'],
    ['瑞典', '欧盟', 'sweden', 'se'],
    ['丹麦', '欧盟', 'denmark', 'dk'],
    ['芬兰', '欧盟', 'finland', 'fi'],
    ['希腊', '欧盟', 'greece', 'gr'],
    ['捷克', '欧盟', 'czech', 'czechia', 'cz'],
    ['匈牙利', '欧盟', 'hungary', 'hu'],
    ['罗马尼亚', '欧盟', 'romania', 'ro'],
    ['保加利亚', '欧盟', 'bulgaria', 'bg'],
    ['克罗地亚', '欧盟', 'croatia', 'hr'],
    ['斯洛伐克', '欧盟', 'slovakia', 'sk'],
    ['斯洛文尼亚', '欧盟', 'slovenia', 'si'],
    ['立陶宛', '欧盟', 'lithuania', 'lt'],
    ['拉脱维亚', '欧盟', 'latvia', 'lv'],
    ['爱沙尼亚', '欧盟', 'estonia', 'ee'],
    ['卢森堡', '欧盟', 'luxembourg', 'lu'],
    ['马耳他', '欧盟', 'malta', 'mt'],
    ['塞浦路斯', '欧盟', 'cyprus', 'cy'],
    ['美国', '其他', 'united states', 'usa', 'us'],
    ['加拿大', '其他', 'canada', 'ca'],
    ['澳大利亚', '其他', '澳洲', 'australia', 'au'],
    ['瑞士', '其他', 'switzerland', 'ch']
  ].map(d => ({ name: d[0], region: d[1], alias: [d[0]].concat(d.slice(2)) }));
  function matchCountry(t) {
    const s = String(t || '').trim().toLowerCase();
    if (!s) return null;
    for (const c of COUNTRY_DEF) {
      for (const al of c.alias) {
        if (/[^\x00-\x7f]/.test(al)) { if (s.includes(al)) return c; }
        else if (al.length <= 3) { if (s === al) return c; }
        else if (new RegExp('(^|[^a-z])' + al.replace(/ /g, '[ _-]?') + '([^a-z]|$)').test(s)) return c;
      }
    }
    return null;
  }
  function collectStr(v, out, depth) {
    if (v == null || depth > 3) return;
    if (typeof v === 'string') { const s = v.trim(); if (s && s.length <= 30 && !/^https?:/i.test(s)) out.push(s); return; }
    if (Array.isArray(v)) { for (const x of v) collectStr(x, out, depth + 1); return; }
    if (typeof v === 'object') for (const k of Object.keys(v)) collectStr(v[k], out, depth + 1);
  }
  const authChannels = { TIKTOK_BUSINESS_ACCOUNT_API: 'business', TIKTOK_SHOP_CREATOR: 'shop' };
  const shopTypes = { TIKTOK_MARKETING_ACCOUNT: '营销号', TIKTOK_OFFICIAL_ACCOUNT: '官方号', TIKTOK_AFFILIATE_ACCOUNT: '联盟达人' };
  const tagFields = ['tags', 'tagList', 'tagNames', 'tagName', 'tag', 'labels', 'labelList', 'labelNames', 'label', 'accountTags', 'shopTags', 'shopName', 'groupName', 'remark'];
  function analyzeAcct(raw, requestedChannel) {
    const tagText = [];
    for (const key of tagFields) collectStr(raw[key], tagText, 0);
    const tags = [...new Set(tagText.flatMap(s => s.split(/[,，;；、|]+/)).map(s => s.trim()).filter(Boolean))];
    // selectionRegion is the shop's selling market. Registration and authorization regions are fallbacks.
    const regions = [raw.selectionRegion, raw.countryCode, raw.country, raw.market, raw.registerRegion, raw.region, String(raw.oauthRegion || '').split('_')[0]];
    const declared = regions.find(value => typeof value === 'string' && value.trim());
    const tagged = [...new Set(tags.map(matchCountry).filter(Boolean))];
    const country = declared ? matchCountry(declared) : tagged.length === 1 ? tagged[0] : null;
    const channel = raw.authSource ? authChannels[raw.authSource] || '' : requestedChannel || '';
    const userType = String(raw.userType || raw.accountType || '').trim();
    const type = channel === 'business' ? 'business' : channel === 'shop' ? userType || 'shop' : 'unknown';
    let typeLabel = '账号类型未标注';
    if (channel === 'business') typeLabel = 'TikTok Business';
    if (channel === 'shop') typeLabel = 'TikTok Shop 达人' + (userType ? ' · ' + (shopTypes[userType] || userType) : '');
    return { tags, country: country?.name || '', region: country?.region || '', type, typeLabel, channel };
  }
  const api = { countries: COUNTRY_DEF, analyzeAcct };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else scope.AccountMarket = api;
})(globalThis);
