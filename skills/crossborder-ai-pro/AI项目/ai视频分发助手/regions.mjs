// Shared by generation, preflight, scheduling and the offline planner.
const entries = [
 ['us','美国','America/Los_Angeles','USA','US','United States','United States of America','美国区','美区'],
 ['de','德国','Europe/Berlin','Germany','Deutschland','德区'],
 ['fr','法国','Europe/Paris','France','法区'],
 ['it','意大利','Europe/Rome','Italy','Italia','意区'],
 ['es','西班牙','Europe/Madrid','Spain','España','西区']
];
const aliases = new Map(entries.flatMap(([k,n,,...others]) => [k,n,...others].map(a=>[a.toLowerCase(),k])));
export const marketCode = value => aliases.get(String(value ?? '').trim().toLowerCase());
export const zones = Object.fromEntries(entries.map(([k,,z])=>[k,z]));
const allowed = {us:['America/Los_Angeles','America/New_York','America/Chicago','America/Denver','America/Phoenix','America/Anchorage','Pacific/Honolulu','America/Detroit','America/Indiana/Indianapolis'],es:['Europe/Madrid','Atlantic/Canary']};
export function verifyZone(country,tz) {
 const key=marketCode(country);
 if (!key || !(allowed[key]||[zones[key]]).includes(tz)) throw Error('市场与当地排期时区不一致，请核对目标站点');
}
export function profileFor(prefs,script,override) {
 const product = prefs.products?.[script.product] || {};
 const base = {...prefs.defaults, ...product};
 const code = marketCode(override || script.market || base.market);
 if (!code || (script.market && marketCode(script.market)!==code)) throw Error('稿件市场与目标不符或未识别，支持 US DE FR IT ES');
 const site = {...prefs.markets?.[code], ...product.markets?.[code]};
 const same = code===marketCode(base.market);
 if (!same) {
   // A shopping cart link and an account are meaningful only inside their own market.
   delete base.account;
   delete base.product;
   delete base.routeDate;
   base.allowedUsernames=[];
   base.accountMode='rotate';
   base.tz=zones[code];
 }
 const result={...base,...site,market:code,replacements:{...prefs.defaults.replacements,...product.replacements,...site.replacements}};
 verifyZone(code,result.tz);
 return result;
}
