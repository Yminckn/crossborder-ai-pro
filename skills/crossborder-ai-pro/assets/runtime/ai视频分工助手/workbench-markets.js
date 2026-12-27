// The country key travels with each script, video and publication draft.
(() => {
  const list = [
    { key: 'us', name: '美国', lang: 'English', languageCode: 'en', tz: 'America/Los_Angeles' },
    { key: 'uk', name: '英国', lang: 'English', languageCode: 'en', tz: 'Europe/London' },
    { key: 'ca', name: '加拿大', lang: 'English', languageCode: 'en', tz: 'America/Toronto' },
    { key: 'au', name: '澳大利亚', lang: 'English', languageCode: 'en', tz: 'Australia/Sydney' },
    { key: 'it', name: '意大利', lang: 'Italian', languageCode: 'it', tz: 'Europe/Rome' },
    { key: 'de', name: '德国', lang: 'German', languageCode: 'de', tz: 'Europe/Berlin' },
    { key: 'fr', name: '法国', lang: 'French', languageCode: 'fr', tz: 'Europe/Paris' },
    { key: 'es', name: '西班牙', lang: 'Spanish', languageCode: 'es', tz: 'Europe/Madrid' },
    { key: 'nl', name: '荷兰', lang: 'Dutch', languageCode: 'nl', tz: 'Europe/Amsterdam' },
    { key: 'pl', name: '波兰', lang: 'Polish', languageCode: 'pl', tz: 'Europe/Warsaw' },
    { key: 'pt', name: '葡萄牙', lang: 'Portuguese', languageCode: 'pt', tz: 'Europe/Lisbon' }
  ];
  function allowsTimeZone(market, zone) {
    if (!market || !zone) return false;
    if (zone === market.tz || (market.key === 'us' && ['America/New_York', 'America/Chicago'].includes(zone))) return true;
    try {
      const region = market.key === 'uk' ? 'GB' : market.key.toUpperCase();
      const locale = new Intl.Locale('und-' + region);
      const zones = locale.getTimeZones?.() || locale.timeZones || [];
      const canonical = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
      return zones.includes(canonical);
    } catch { return false; }
  }
  const catalog = { list, get: key => list.find(market => market.key === key), allowsTimeZone };
  if (typeof module !== 'undefined' && module.exports) module.exports = catalog;
  if (typeof window !== 'undefined') window.WorkbenchMarkets = catalog;
})();
