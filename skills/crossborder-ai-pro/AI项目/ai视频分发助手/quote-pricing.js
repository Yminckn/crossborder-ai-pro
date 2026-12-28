// 看海模型目录里的积分字段和金额字段分别计量。报价只使用积分字段。
(() => {
  const missing = { label: '暂无报价', detail: '渠道尚未提供该模型的积分报价' };
  const format = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 5 });

  function points(value) {
    if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
    const amount = Number(value);
    return Number.isFinite(amount) && amount >= 0 ? amount : null;
  }

  function resolutionOf(size) {
    const value = String(size || '').trim().toLowerCase();
    // 与 server.ts 的 khTranslate 使用同一个短边分档规则。
    const dimensions = /^(\d+)[x×](\d+)$/.exec(value);
    if (!dimensions) return value;
    const short = Math.min(Number(dimensions[1]), Number(dimensions[2]));
    if (short >= 1080) return '1080p';
    return short >= 720 ? '720p' : '480p';
  }

  function rateText(normal, member, unit) {
    const parts = [];
    if (normal !== null) parts.push('普通 ' + format.format(normal));
    if (member !== null) parts.push('会员 ' + format.format(member));
    return parts.length ? parts.join(' / ') + ' 积分' + unit : '';
  }

  function quoteForSpec(model, seconds, resolution) {
    const billing = [model.billingMode, model.billing, model.pricingType];
    const perSecond = billing.includes('per_second');
    const fixed = billing.some(value => ['fixed', 'per_generation', 'per_job'].includes(value));
    const tiers = model.resolutionPoints?.[resolution];
    const scopedRate = points(model.rates?.[resolution]?.pointsPerSecond);
    const hasTierTable = Object.keys(model.resolutionPoints || {}).length > 0;
    const rateResolutions = Object.keys(model.rates || {});
    const defaultSpec = resolution === resolutionOf(model.defaultResolution);
    const singleRate = rateResolutions.length === 1 && rateResolutions[0] === resolution;
    const useBaseTier = !hasTierTable && (!rateResolutions.length || defaultSpec || singleRate);
    let normal = points(tiers?.normal);
    let member = points(tiers?.member);
    let account = points(model.priceOverrides?.[resolution]?.[seconds]);
    let accountRate = null;
    if (perSecond) {
      if (useBaseTier) {
        normal ??= points(model.normalPointsPerSecond);
        member ??= points(model.memberPointsPerSecond);
      }
      accountRate = scopedRate ?? (useBaseTier ? points(model.pointsPerSecond) : null);
      if (account === null && accountRate !== null) account = accountRate * seconds;
    } else if (fixed) {
      if (useBaseTier) {
        normal ??= points(model.normalPoints);
        member ??= points(model.memberPoints);
      }
      if (!hasTierTable || defaultSpec) account ??= points(model.points);
    } else {
      // 规格价是这一条的总积分，即使供应商尚未说明计费方式也可显示。
      normal = member = null;
    }
    const factor = perSecond ? seconds : 1;
    const normalTotal = normal === null ? null : normal * factor;
    const memberTotal = member === null ? null : member * factor;
    const tiersTotal = rateText(normalTotal, memberTotal, '/条');
    const accountText = account === null ? '' : '规格价 ' + format.format(account) + ' 积分/条';
    // 大部分规格价与普通价相同。单独列出专属价格或规格例外。
    const separateAccount = account !== null && (normalTotal === null || format.format(account) !== format.format(normalTotal));
    const label = separateAccount ? accountText : tiersTotal;
    if (!label) return missing;
    const details = [label];
    if (separateAccount && tiersTotal) details.push(tiersTotal);
    if (perSecond) {
      const rates = rateText(normal, member, '/秒');
      if (rates) details.push(rates);
      else if (accountRate !== null) details.push(format.format(accountRate) + ' 积分/秒');
    }
    const prices=[normalTotal,memberTotal,account].filter(x=>x!=null);
    return { label, detail: details.join(' · '), upper: prices.length?Math.max(...prices):null };
  }

  function quote(model, seconds, size, provider) {
    if (!model || provider !== 'kanhai') return missing;
    const resolutions = [model.resolution ?? model.resolutions ?? []].flat()
      .map(resolutionOf).filter(Boolean);
    const durations = [model.duration_options ?? model.durations ?? model.seconds ?? []].flat()
      .map(Number).filter(value => Number.isFinite(value) && value > 0);
    const requestedResolution = resolutionOf(size);
    const requestedSeconds = Number(seconds);
    const wrongSize = requestedResolution && resolutions.length && !resolutions.includes(requestedResolution);
    const wrongTime = requestedSeconds > 0 && durations.length && !durations.includes(requestedSeconds);
    const defaults = resolutionOf(model.defaultResolution) || resolutions[0] || '';
    const resolution = wrongSize ? defaults : (requestedResolution || defaults);
    const duration = wrongTime || !(requestedSeconds > 0)
      ? Number(model.defaultDuration) || durations[0] : requestedSeconds;
    if (!(duration > 0)) return missing;
    const result = quoteForSpec(model, duration, resolution);
    const spec = [resolution.toUpperCase(), duration + ' 秒'].filter(Boolean).join(' · ');
    if (wrongTime || wrongSize) {
      return {
        label: result === missing ? '当前规格不支持' : spec + ' · ' + result.label,
        detail: '该模型不支持当前规格，可用规格 ' + spec + ' · ' + result.label,
      };
    }
    if (result === missing) {
      const hasOtherPrices = [model.priceOverrides, model.rates, model.resolutionPoints]
        .some(table => Object.keys(table || {}).length > 0);
      return hasOtherPrices ? { label: '当前规格暂无报价', detail: spec + ' · 当前规格暂无报价' } : missing;
    }
    return { label: result.label, detail: spec + ' · ' + result.detail, upper:result.upper };
  }

  window.VideoModelPricing = { quote };
})();
