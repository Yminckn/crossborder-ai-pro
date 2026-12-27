const commercialCue = /\b(?:tik\s?tok\s+shop|CTA|link(?:ed|s)?|clickable|checkout|buy\s+(?:it|one|now|yours)|(?:get|grab|order|shop|claim|pick\s+up)\s+(?:yours|one\s+(?:here|now)|it\s+(?:here|now|below)|now)|(?:shopping|yellow|orange|little)\s+(?:cart|bag|basket)|add\s+to\s+(?:your\s+)?(?:cart|bag|basket)|(?:tap|click|hit|press|check)\s+(?:on\s+|out\s+)?(?:the\s+|my\s+)?(?:cart|basket|bag|shop|storefront|button\s+below|product\s+(?:card|tag|page))|(?:in|at)\s+my\s+(?:bio|shop|storefront)|affiliate|promo\s+code|discount\s+code)\b/i;

export function adaptForChannel(prompt, channel) {
  if (channel === 'shop') return prompt;
  if (channel !== 'business') throw Error('未知发布渠道 ' + channel);
  const lines = prompt.split(/(\r\n|\r|\n)/);
  const isShot = line => /^\s*Shot\s+\d+\b/i.test(line);
  const first = lines.findIndex(isShot);
  const last = lines.findLastIndex(isShot);
  const declaredShop = /\bTikTok Shop UGC\b/i.test(prompt);
  let changedCta = false;
  for (let i = 0; i < (first < 0 ? lines.length : first); i++) {
    lines[i] = lines[i].replace(/\bTikTok Shop UGC\b/gi, 'TikTok UGC');
  }
  if (last !== -1) {
    let closing = lines[last];
    closing = closing.replace(/"([^"\r\n]*)"/g, (speech, words) => {
      let neutral;
      if (/^Link['’]s below if you['’]re tired of the soggy sleeve\.$/i.test(words) && /\bsleeve\b/i.test(prompt.slice(0, prompt.lastIndexOf(lines[last])))) {
        neutral = "That's one dry sleeve.";
      } else if (/^Link['’]s below\.$/i.test(words) && /drops roll off/i.test(closing)) {
        neutral = 'Look at those drops roll off.';
      } else if (/[.!?]\s+Link['’]s (?:below|right down there if you want one)(?:\s+if you want one)?\.$/i.test(words)) {
        neutral = words.replace(/\s+Link['’]s (?:below|right down there if you want one)(?:\s+if you want one)?\.$/i, '');
      } else if (/\bOne button, link['’]s below\.$/i.test(words)) {
        neutral = words.replace(/, link['’]s below\.$/i, '.');
      }
      if (neutral === undefined) return speech;
      changedCta = true;
      return '"' + neutral + '"';
    });
    lines[last] = changedCta ? closing.replace(/, close and CTA:/i, ', close:') : closing;
  }
  const adapted = lines.join('');
  if ((declaredShop && !changedCta) || commercialCue.test(adapted)) {
    throw Error('普通发布脚本仍有待核对的购物引导，请改写对应台词或镜头后再生成');
  }
  return adapted;
}
