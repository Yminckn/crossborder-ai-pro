"use strict";

(() => {
  const byId = id => document.getElementById(id);
  const added = Array.isArray(window.ADDED_SHOPS) ? window.ADDED_SHOPS : [];
  const shops = new Map([window.SHOP_RECORDS, ...added].filter(store => store?.shop?.id && Array.isArray(store.samples))
    .map(store => [String(store.shop.id), store]));
  if (!window.SHOP_RECORDS || !Array.isArray(window.ADDED_SHOPS) || !shops.size) {
    byId("data-error").hidden = false;
  }
  if (!shops.size) return;

  const { prepareMetricStore, sixHourSales, hasExact, readTime, dateFormat, timeFormat } = window.SHOP_SALES_METRICS;
  const num = new Intl.NumberFormat("zh-CN");
  const fixedShops = new Map(shops);
  let targets = [];
  let confirmations = new Map();
  let autoConfirmationPolicy;
  let savingConfirmation = false;
  let catalogRevision = 0;
  let catalogVersion = "";
  let submittedTarget;
  let activeShop;
  let filter = "all";
  let monitor = window.MONITOR_STATE || {};
  let live = window.SHOP_LIVE || {};
  const served = ["http:", "https:"].includes(location.protocol);
  let connection = served ? "connecting" : "file";
  let detailSelection;
  let alertsBySample = new Map();
  let lastSalesMinute;

  function prepareShop(data) {
    return prepareMetricStore(data, live[data.shop.id]);
  }

  function directStoreName(product) {
    if (product.storeName) return product.storeName;
    const target = targets.find(t => t.type === "product" && String(t.id) === String(product.id));
    return target?.storeName || shops.get(String(product.storeId || target?.storeId))?.shop.name || "";
  }

  let views = new Map([...shops].map(([id, data]) => [id, prepareShop(data)]));
  function currentDay() {
    if (connection !== "file") return dateFormat.format(new Date());
    const stamp = monitor.lastRoundAt || monitor.startedAt;
    const last = Math.max(Date.parse(stamp) || 0, ...Object.values(monitor.shops || {}).map(s => Date.parse(s.checkedAt) || 0));
    return dateFormat.format(last || new Date());
  }

  function inPeriod(sample, date) {
    if (date === "run") return sample.sessionId === monitor.sessionId;
    return !date || sample.day === date;
  }

  function selectShop(id) {
    activeShop = views.get(id);
    byId("store-select").value = activeShop ? id : "all";
    if (byId("detail").open) byId("detail").close();
    renderShop();
  }

  function make(tag, value, cls) {
    const node = document.createElement(tag);
    if (value !== undefined && value !== null) node.textContent = value;
    if (cls) node.className = cls;
    return node;
  }

  function setLink(node, value) {
    node.hidden = true;
    node.removeAttribute("href");
    if (!value) return;
    try {
      const url = new URL(value);
      if (url.protocol === "https:") {
        node.href = url.href;
        node.hidden = false;
      }
    } catch { /* Incomplete links stay hidden. */ }
  }

  function localAsset(value) {
    return typeof value === "string" && !/^(?:[a-z]+:|[\\/])/i.test(value) && !value.split(/[\\/]/).includes("..");
  }

  function salesLabel(product) {
    if (!product) return "未采集";
    if (hasExact(product)) return num.format(product.soldExact);
    return product.soldLabel || "未显示";
  }

  function readingCell(sample, id) {
    const product = sample.rows.get(id);
    if (!product && sample.errors.has(id)) {
      const cell = make("td", "查询失败", "sample-error");
      cell.title = sample.errors.get(id);
      return cell;
    }
    if (!product && sample.skipped.has(id)) return make("td", "未到查询时间", "quiet");
    return make("td", salesLabel(product), hasExact(product) ? "value" : "quiet");
  }

  function scheduleCell(store, id) {
    const entry = store.schedule[id];
    if (!entry) return make("td", "—", "quiet");
    const minutes = entry.intervalMs / 60000;
    const days = minutes / (24 * 60);
    const interval = Number.isFinite(minutes) && minutes > 0
      ? (days === 1 ? "每天一次" : "每 " + minutes + " 分钟") : "计划待更新";
    const cell = make("td", interval, entry.mode === "slow" ? "schedule-cell slow" : "schedule-cell");
    if (entry.nextCheckAt) cell.append(make("small", "下次 " + timeLabel(entry.nextCheckAt), "sample-source"));
    cell.title = "下次查询时间使用北京时间";
    return cell;
  }

  function delta(sample, id) {
    const previous = sample.priorReadings.get(id);
    const current = sample.rows.get(id);
    const prior = previous?.rows.get(id);
    if (!hasExact(current) || !hasExact(prior)) return null;
    const diff = current.soldExact - prior.soldExact;
    const now = readTime(sample, id);
    const before = readTime(previous, id);
    const minutes = (now - before) / 60000;
    if (minutes <= 0) return null;
    const sameConfirmation = current.confirmed && prior.confirmed && current.confirmedAt &&
      current.confirmedAt === prior.confirmedAt;
    const alert = sameConfirmation && sample.sessionId && diff >= 3 && minutes <= (monitor.queryPolicy?.alertWindowMs || 1800000) / 60000 &&
      alertsBySample.has([sample.shopId, id, before, now].join("/"));
    return { diff, alert, minutes };
  }

  function deltaCell(change) {
    if (!change) return make("td", "—", "quiet");
    const label = (change.diff > 0 ? "+" : "") + num.format(change.diff);
    const duration = change.minutes > 11 ? "（" + Math.round(change.minutes) + " 分钟）" : "";
    const cell = make("td", label + (change.alert ? " 件 · 达标" : "") + duration, change.alert ? "alert" : change.diff > 0 ? "rise" : "quiet");
    cell.title = "该商品两次实测间隔 " + Number(change.minutes.toFixed(2)) + " 分钟";
    return cell;
  }

  function sixHourCell(sales) {
    if (!sales) {
      const cell = make("td", "—", "quiet");
      cell.title = "近 6 小时内缺少两次可比较的精确销量";
      return cell;
    }
    const minutes = Math.floor((sales.end - sales.start) / 60000);
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    const coverage = [hours && hours + " 小时", remainder && remainder + " 分钟"].filter(Boolean).join(" ") || "不足 1 分钟";
    const cell = make("td", num.format(sales.diff), "value");
    cell.append(make("small", "已记录 " + coverage, "sample-source"));
    cell.title = timeLabel(new Date(sales.start).toISOString()) + " 至 " + timeLabel(new Date(sales.end).toISOString()) + "（北京时间）";
    return cell;
  }

  function descendingKnown(a, b) {
    if (a === b) return 0;
    if (a == null) return 1;
    if (b == null) return -1;
    return b - a;
  }

  function emptyRow(body, columns, text) {
    const cell = make("td", text, "empty");
    cell.colSpan = columns;
    const row = make("tr");
    row.append(cell);
    body.append(row);
  }

  function showDetail(store, id) {
    const { allProducts, samples, data, dated } = store;
    const info = allProducts.get(id);
    if (!info) {
      if (byId("detail").open) byId("detail").close();
      detailSelection = null;
      return;
    }
    detailSelection = { shopId: data.shop.id, id };
    byId("detail-name").textContent = info.name || info.en || id;
    byId("detail-en").textContent = info.en && info.en !== info.name ? info.en : "";
    const owner = data.shop.type === "products" && directStoreName(info);
    byId("detail-id").textContent = (owner ? owner + " · 单品监控" : data.shop.name)
      + " · 商品 ID " + id + (dated ? " · 上架日期 " + (info.listedDay || "待核实") : "");
    const confirmation = confirmations.get(data.shop.id + ":" + id);
    if (confirmation) {
      const automatic = confirmation.source === "automatic";
      const reason = automatic && Number.isSafeInteger(confirmation.metric?.diff)
        ? "（当时近6小时销量 " + num.format(confirmation.metric.diff) + " 件）" : "";
      byId("detail-id").textContent += " · " + (automatic ? "自动确认于 " : "手动确认于 ") + timeLabel(confirmation.confirmedAt) + reason;
    }
    setLink(byId("detail-link"), info.url);
    const body = byId("detail-body");
    body.replaceChildren();
    for (let index = samples.length - 1; index >= 0; index--) {
      const sample = samples[index];
      if (!sample.rows.has(id) && !sample.errors.has(id)) continue;
      const row = make("tr");
      const stamp = readTime(sample, id);
      const observed = make("td", dateFormat.format(stamp) + " " + timeFormat.format(stamp));
      const source = sample.channel !== "confirmed" && sample.rows.get(id)?.origin === "product-detail"
        ? "商品详情页复查" : sample.source;
      if (source) observed.append(make("small", source, "sample-source"));
      row.append(observed, readingCell(sample, id), deltaCell(delta(sample, id)));
      body.append(row);
    }
    if (!byId("detail").open) byId("detail").showModal();
  }

  function productCell(store, product) {
    const cell = make("td", null, "item-col");
    const entry = make("div", null, "entry");
    if (product.image && localAsset(product.image)) {
      const image = make("img", null, "thumb");
      image.loading = "lazy";
      image.alt = "";
      image.src = product.image;
      image.addEventListener("error", () => image.hidden = true, { once: true });
      entry.append(image);
    }
    const text = make("div");
    const name = make("button", product.name || product.en || product.id, "product-name");
    name.title = "查看此商品的销量历史";
    name.addEventListener("click", () => showDetail(store, String(product.id)));
    text.append(name);
    if (product.en && product.en !== product.name) {
      const en = make("span", product.en, "en");
      en.title = product.en;
      text.append(en);
    }
    entry.append(text);
    cell.append(entry);
    return cell;
  }

  function renderSales() {
    const summary = !activeShop;
    const online = connection === "online";
    const windowEnd = online ? Date.now() : Math.max(0, ...[...views.values()].map(store => store.latestAt));
    lastSalesMinute = Math.floor(windowEnd / 60000);
    const date = byId("date-filter").value;
    const query = byId("search").value.trim().toLocaleLowerCase();
    const visibleStores = summary ? [...views.values()] : [activeShop];
    const shopPeriods = visibleStores.map(store => ({
      store, period: store.samples.filter(sample => inPeriod(sample, date))
    }));
    const head = make("tr");
    if (summary) head.append(make("th", "店铺"));
    head.append(make("th", "商品", "item-col"), make("th", "监控范围", "status-col"));
    if (activeShop?.dated) head.append(make("th", "上架日期（北京）"));
    const history = summary ? [] : shopPeriods[0].period.slice(-6);
    if (summary) {
      head.append(make("th", "采集时间（北京）"), make("th", "累计销量"));
    } else {
      for (const sample of history) {
        const th = make("th", sample.clock, "sample-col");
        const source = sample.channel === "confirmed" ? "已确认复查" : sample.sortMode === "direct" ? "单品查询" : "新品上架";
        th.append(make("small", sample.day.slice(5) + " · " + source));
        th.title = sample.day + " " + sample.clock + " 北京时间";
        head.append(th);
      }
    }
    const changeHeader = make("th", "最近增量 ↓");
    changeHeader.setAttribute("aria-sort", "descending");
    const sixHourHeader = make("th", "近6小时销量");
    sixHourHeader.title = (online ? "以当前时间" : "以最近一次记录时间") + "为准，显示窗口内首末两次可比较实测的累计销量差。";
    head.append(make("th", "当前查询计划（北京）"), changeHeader, sixHourHeader);
    byId("sales-head").replaceChildren(head);
    const body = byId("sales-body");
    body.replaceChildren();
    const entries = [];
    for (const {store, period} of shopPeriods) {
      const seen = new Set();
      for (const sample of [...period].reverse()) {
        for (const [id, reading] of sample.readings) {
          if (seen.has(id)) continue;
          seen.add(id);
          const product = reading.rows.get(id);
          const owner = store.data.shop.type === "products" ? directStoreName(product) : product.storeName;
          const confirmed = confirmations.has(store.data.shop.id + ":" + id);
          if ((filter === "new" && !confirmed) || (filter === "candidate" && confirmed)) continue;
          if (![store.data.shop.name, owner, product.name, product.en, id].some(value =>
            String(value ?? "").toLocaleLowerCase().includes(query))) continue;
          const changeAt = summary ? sample : history.at(-1);
          const lastObservation = changeAt.skipped.has(id) && !changeAt.errors.has(id) ? changeAt.readings.get(id) : changeAt;
          const change = lastObservation ? delta(lastObservation, id) : null;
          const sixHour = sixHourSales(store, id, windowEnd);
          entries.push({store, sample, reading, id, product, change, sixHour});
        }
      }
    }
    entries.sort((a, b) => {
      return descendingKnown(a.change?.diff, b.change?.diff) ||
        descendingKnown(a.sixHour?.diff, b.sixHour?.diff) || readTime(b.reading, b.id) - readTime(a.reading, a.id);
    });
    for (const {store, sample, reading, id, product, change, sixHour} of entries) {
      const row = make("tr");
      if (summary) {
        const cell = make("td");
        const owner = store.data.shop.type === "products" && directStoreName(product);
        const link = make("a", owner ? owner + " / 单品" : store.data.shop.name);
        link.href = "#shop=" + encodeURIComponent(store.data.shop.id);
        cell.append(link);
        row.append(cell);
      }
      const groupId = store.data.shop.id;
      const confirmation = confirmations.get(groupId + ":" + id);
      const confirmed = !!confirmation;
      const status = make("td", confirmed ? "已确认新品" : "普通监控", confirmed ? "status new" : "status");
      if (confirmation) status.append(make("small", confirmation.source === "automatic" ? "销量达标自动加入" : "手动加入", "sample-source"));
      const action = make("button", confirmed ? "取消确认" : "加入已确认", "confirm-action");
      action.type = "button";
      action.disabled = !served || savingConfirmation;
      action.title = !served ? "在实时看板中管理已确认新品" : action.textContent + " · " + (product.name || product.en || id);
      action.addEventListener("click", () => changeConfirmation(groupId, id, !confirmed, product.name || product.en || id));
      status.append(action);
      row.append(productCell(store, product), status);
      if (store === activeShop && store.dated) row.append(make("td", product.listedDay || "未核实", "listed-day"));
      if (summary) {
        const stamp = readTime(reading, id);
        const observed = make("td", dateFormat.format(stamp) + " " + timeFormat.format(stamp), "observed-time");
        const value = make("td", salesLabel(product), hasExact(product) ? "value" : "quiet");
        if (reading !== sample) {
          const state = readingCell(sample, id);
          const label = make("small", "本轮" + state.textContent, "sample-source");
          label.title = state.title;
          value.append(label);
          observed.title = "上次实际查询时间";
        }
        row.append(observed, value);
      } else {
        for (const snap of history) {
          row.append(readingCell(snap, id));
        }
      }
      row.append(scheduleCell(store, id), deltaCell(change), sixHourCell(sixHour));
      body.append(row);
    }
    if (!entries.length) {
      const message = query ? "没有匹配的商品。" : filter === "new" ? "当前范围内尚无已确认新品。可在商品行点击“加入已确认”。" : "当前范围内暂无商品记录。";
      emptyRow(body, head.children.length, message);
    }
    byId("row-count").textContent = "共 " + entries.length + " 件商品" +
      (!summary && shopPeriods[0].period.length > 6 ? "，表内显示最近 6 次采集。" : "");
  }

  function renderBaseline(baseline) {
    const body = byId("baseline-body");
    body.replaceChildren();
    const preview = byId("baseline-preview");
    preview.hidden = true;
    for (const product of baseline.items || []) {
      const row = make("tr");
      const name = make("td", product.name || product.en);
      if (product.name && product.en) name.append(make("span", product.en, "en"));
      row.append(name, make("td", product.soldLabel || "未显示"));
      body.append(row);
    }
    if (!body.children.length) emptyRow(body, 2, "尚无截图商品记录。");
    if (baseline.image && localAsset(baseline.image)) {
      preview.hidden = false;
      byId("baseline-image").src = baseline.image;
      byId("baseline-image").onerror = () => { preview.hidden = true; };
      byId("baseline-link").href = baseline.image;
      byId("full-image").href = baseline.image;
    }
  }

  function showView(view) {
    byId("sales-view").hidden = view !== "sales";
    byId("baseline-view").hidden = view !== "baseline";
    for (const item of document.querySelectorAll("[data-view]")) {
      const active = item.dataset.view === view;
      item.classList.toggle("selected", active);
      if (active) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    }
  }

  function showFilter(value) {
    filter = value;
    for (const item of document.querySelectorAll("[data-filter]")) {
      const active = item.dataset.filter === value;
      item.classList.toggle("on", active);
      item.setAttribute("aria-pressed", String(active));
    }
    renderSales();
  }

  let dateTouched = false;
  function renderShop(preserve = false) {
    const single = activeShop;
    const stores = single ? [single] : [...views.values()];
    const allSamples = stores.flatMap(store => store.samples).sort((a, b) => b.time - a.time);
    const data = single?.data;
    const picker = byId("date-filter");
    const oldDate = picker.value;
    const dates = [...new Set(allSamples.map(s => s.day))];
    if (monitor.sessionId) dates.unshift("run");
    picker.replaceChildren();
    for (const value of [...dates, ""]) {
      const option = make("option", value === "run" ? "本次运行 · 全部日期" : value || "全部日期");
      option.value = value;
      picker.append(option);
    }
    picker.value = dateTouched && [...dates, ""].includes(oldDate) ? oldDate : (monitor.sessionId ? "run" : "");
    const visible = allSamples.filter(s => inPeriod(s, picker.value));
    const latest = visible[0];
    const products = new Map([...visible].reverse().flatMap(s => [...s.readings].map(([id, reading]) =>
      [s.shopId + ":" + id, reading.rows.get(id)])));
    const confirmed = [...products.keys()].filter(key => confirmations.has(key)).length;
    const ordinary = products.size - confirmed;
    byId("shop-name").textContent = data?.shop.name || "全部店铺";
    const productGroup = data?.shop.type === "products";
    const shopCount = shops.size - Number(shops.has("products"));
    const hasTracked = [...products.values()].some(p => p.status === "tracked");
    byId("shop-id").textContent = productGroup ? "商品详情页" : data ? "店铺 ID " + data.shop.id : shopCount + " 家店铺";
    setLink(byId("shop-link"), data?.shop.url);
    byId("recent-time").textContent = latest?.clock || "—";
    byId("recent-day").textContent = latest?.day || "暂无采集";
    byId("candidate-count").textContent = ordinary;
    byId("new-count").textContent = confirmed;
    byId("sample-label").textContent = single ? "采集次数" : "已采集店铺";
    byId("sample-count").textContent = single ? visible.length : new Set(visible.map(s => s.shopId).filter(id => id !== "products")).size;
    byId("scope-note").textContent = !single ? (targets.some(t => t.type === "product") ? "商品来源　新品上架排序和已添加的单品链接" : "商品来源　新品上架排序")
      : productGroup ? "查看已添加商品链接的销量记录" : single.dated ? "商品上架范围　" + data.scope.since + " 起（含当天，北京时间）"
      : data.scope?.mode === "newest" ? "商品来源　店铺新品上架排序" : "商品上架范围　基线截图之后";
    const note = byId("check-note");
    note.hidden = true;
    const liveShop = monitor.shops?.[data?.shop.id];
    if (single && (liveShop?.error || (!monitor.sessionId && data.check?.state === "error"))) {
      note.hidden = false;
      note.textContent = liveShop?.error || data.check?.note || "最近一次采集失败。";
    } else if (single) {
      const pending = targets.filter(t => t.status !== "removed" && (productGroup ? t.type === "product" : t.type === "shop" && t.id === data.shop.id)
        && (t.error || !t.lastSuccessAt));
      if (pending.length) {
        note.hidden = false;
        note.replaceChildren(...pending.map(t => make("span", (t.name || t.id) + " · " +
          (t.error ? "查询失败：" + t.error : t.status === "collecting" ? "正在采集" : "等待首次采集"))));
      }
    }
    const automatic = autoConfirmationPolicy?.enabled && autoConfirmationPolicy.comparison === ">" &&
      Number.isFinite(autoConfirmationPolicy.threshold);
    byId("confirmation-policy").textContent = automatic ? "手动或达标自动加入，每 10 分钟复查" : "每 10 分钟复查";
    byId("table-caption").textContent = "先按最近增量降序，同增量按近6小时销量降序。" +
      (automatic ? "近6小时销量超过 " + autoConfirmationPolicy.threshold + " 件时自动加入已确认新品。" : "") +
      "普通商品连续 10 天销量无增长后，每天查询一次，恢复增长后每 30 分钟查询。已确认新品始终每 10 分钟查询。";
    if (!preserve) byId("search").value = "";
    const hasBaseline = !!data?.baseline?.items?.length;
    document.querySelector('[data-view="baseline"]').hidden = !hasBaseline;
    for (const [key, title, count] of [["all", hasTracked || productGroup ? "全部商品" : "新品排序商品", products.size], ["candidate", "普通监控", ordinary], ["new", "已确认新品", confirmed]]) {
      document.querySelector('[data-filter="' + key + '"]').textContent = title + "（" + count + "）";
    }
    if (!preserve) {
      showView("sales");
      if (hasBaseline) renderBaseline(data.baseline);
    }
    showFilter(preserve ? filter : "all");
    renderMonitor();
  }
  for (const button of document.querySelectorAll("[data-view]")) {
    button.addEventListener("click", () => showView(button.dataset.view));
  }
  for (const button of document.querySelectorAll("[data-filter]")) {
    button.addEventListener("click", () => showFilter(button.dataset.filter));
  }
  byId("close-detail").addEventListener("click", () => byId("detail").close());
  byId("search").addEventListener("input", renderSales);
  byId("date-filter").addEventListener("change", () => {
    dateTouched = true;
    renderShop(true);
  });
  function timeLabel(raw) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? dateFormat.format(ms) + " " + timeFormat.format(ms) : "—";
  }

  function indexAlerts() {
    alertsBySample = new Map((monitor.alerts || []).map(a => [
      [a.shopId, a.productId, Date.parse(a.previousAt), Date.parse(a.observedAt)].join("/"), a
    ]));
  }

  function renderAutoSwitch() {
    const toggle = byId("auto-toggle");
    if (!toggle) return;
    const online = connection === "online";
    const paused = !!monitor.paused || monitor.status === "paused";
    const hold = paused && monitor.egoHold;
    toggle.setAttribute("aria-checked", paused ? "false" : "true");
    toggle.disabled = !served || !online || togglingAuto;
    const skipLegacy = hold?.verify && monitor.queryPolicy?.verificationAction === "skip";
    byId("auto-state").textContent = !served ? "离线快照" : !online ? "未连接" : skipLegacy ? "已暂停"
      : hold ? (hold.verify ? "待验证" : "待交还") : paused ? "已暂停"
      : monitor.status === "collecting" ? "采集中" : monitor.status === "confirming" ? "复查中" : "运行中";
    byId("auto-toggle-label").textContent = skipLegacy ? "跳过并恢复"
      : hold ? (hold.verify ? "已验证，恢复" : "交还并恢复") : paused ? "开启采集" : "暂停采集";
    byId("auto-hint").textContent = autoNotice || (!served ? "打开实时看板后可控制"
      : skipLegacy ? "放弃旧验证页，交还采集空间并恢复定时查询"
      : hold?.verify ? "在 Ego 按 Ctrl + Tab 找到验证页，完成后点击上方按钮"
      : hold ? "请先处理 Ego 中的提示，完成后点击上方按钮" : paused ? "定时采集已停止，点击开启立即恢复" : "点击后停止定时采集，随时可恢复");
    toggle.closest(".auto-switch").classList.toggle("paused", paused);
    toggle.closest(".auto-switch").classList.toggle("error", !!autoNotice);
  }

  function renderMonitor() {
    const online = connection === "online";
    const state = { collecting: "正在采集店铺", confirming: "正在复查已确认新品", adding: "正在采集新链接", waiting: "等待下轮采集", paused: "自动采集已暂停", error: "采集异常" };
    const runStatus = monitor.running ? (monitor.confirming && monitor.status === "waiting"
      ? state.confirming : state[monitor.status] || "采集服务已启动") : "自动采集已停止";
    const connectionText = { file: "本地快照", connecting: "正在连接采集服务", offline: "连接中断，稍后重试" };
    byId("run-status").textContent = online ? runStatus : connectionText[connection];
    byId("source-mode").textContent = online ? (monitor.queryPolicy?.browser === "ego" ? "实时看板 · Ego 后台采集" : "实时看板") : connectionText[connection];
    const issue = byId("collector-issue");
    const hold = monitor.egoHold;
    const message = hold?.verify && monitor.queryPolicy?.verificationAction === "skip"
      ? "上次因验证暂停。点左侧「跳过并恢复」可放弃旧验证页。以后遇到验证会记录失败，继续采集下一项。"
      : hold ? (hold.verify
      ? "Ego「选品观察台 · 后台销量采集」有页面需要验证。按 Ctrl + Tab 切到 Security Check 标签，完成验证后点左侧「已验证，恢复」。"
      : "你正在使用 Ego 的「选品观察台 · 后台销量采集」空间。处理完后，请点左侧「交还并恢复」。")
      : !monitor.paused && (monitor.browserError || monitor.confirmedBrowserError);
    issue.hidden = !online || !message;
    issue.textContent = issue.hidden ? "" : message;
    byId("live-link").hidden = connection !== "file";
    byId("run-times").textContent = monitor.sessionId ? [
      monitor.round ? "第 " + monitor.round + " 轮" : "等待首轮",
      monitor.status === "collecting" && Number.isInteger(monitor.roundCompleted)
        ? "本轮进度 " + monitor.roundCompleted + "/" + (monitor.roundShopTotal ?? (shops.size - Number(shops.has("products")))) + " 家" : "",
      monitor.confirming ? "已确认复查 " + monitor.confirmedCompleted + "/" + monitor.confirmedTotal : "",
      "上轮完成 " + timeLabel(monitor.lastRoundAt),
      online && monitor.running && monitor.nextRunAt ? "普通采集 " + timeLabel(monitor.nextRunAt) : "",
      online && monitor.running && monitor.nextConfirmedRunAt ? "已确认复查 " + timeLabel(monitor.nextConfirmedRunAt) : "",
      "北京时间"
    ].filter(Boolean).join(" · ") : "等待采集服务状态";
    const relevant = id => !activeShop || String(activeShop.data.shop.id) === String(id);
    const statuses = Object.entries(monitor.shops || {}).filter(([id]) => relevant(id));
    const failures = statuses.filter(([, s]) => s.error);
    const skipped = statuses.flatMap(([id, s]) => [
      {id, time:s.checkedAt, label:"普通商品", ids:s.verificationIds},
      {id, time:s.lastConfirmedAt, label:"已确认新品", ids:s.confirmedVerificationIds}
    ]).filter(row => row.ids?.length);
    const skippedCount = skipped.reduce((count,row) => count + row.ids.length,0);
    const alerts = (monitor.alerts || []).filter(a => relevant(a.shopId) && views.get(String(a.shopId))?.schedule[a.productId]?.mode !== "removed")
      .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
    byId("monitor-log-summary").textContent = "销量提醒 " + alerts.length + " 条 · 采集失败 " + failures.length + " 家"
      + (skippedCount ? " · 验证跳过 " + skippedCount + " 件" : "");
    byId("alert-list").replaceChildren(...alerts.map(a => {
      const li = make("li");
      const store = views.get(String(a.shopId));
      const label = a.name || a.productId;
      const item = store?.allProducts.has(String(a.productId)) ? make("button", label, "inline-product") : make("span", label);
      if (item.tagName === "BUTTON") item.addEventListener("click", () => showDetail(store, String(a.productId)));
      li.append(make("span", (a.shopName || store?.data.shop.name || a.shopId) + " · "), item,
        make("span", " · " + timeLabel(a.previousAt) + " 至 " + timeLabel(a.observedAt) +
          " · " + a.from + " → " + a.to + "（+" + a.delta + " 件）"));
      return li;
    }));
    if (!alerts.length) {
      byId("alert-list").append(make("li", "暂无销量提醒"));
    }
    byId("failure-list").replaceChildren(...failures.map(([id, s]) => {
      const li = make("li");
      const link = make("a", s.name || shops.get(id)?.shop.name || id);
      link.href = "#shop=" + encodeURIComponent(id);
      li.append(link, make("span", " · " + timeLabel(s.checkedAt) + " · " + s.error));
      return li;
    }));
    for (const row of skipped) {
      const li = make("li");
      const link = make("a", monitor.shops[row.id]?.name || shops.get(row.id)?.shop.name || row.id);
      link.href = "#shop=" + encodeURIComponent(row.id);
      li.append(link, make("span", " · " + timeLabel(row.time) + " · " + row.label + "需验证，已跳过 " + row.ids.join("、")));
      byId("failure-list").append(li);
    }
    if (!failures.length && !skipped.length) byId("failure-list").append(make("li", monitor.sessionId ? "暂无失败记录" : "暂无采集状态"));
    renderAutoSwitch();
  }

  let audio;
  let togglingAuto = false;
  let autoNotice = "";
  byId("auto-toggle").addEventListener("click", async () => {
    if (togglingAuto) return;
    const paused = !!monitor.paused || monitor.status === "paused";
    togglingAuto = true;
    autoNotice = "";
    renderAutoSwitch();
    try {
      const response = await fetch("/api/control", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused: !paused, returnControl: paused && !!monitor.egoHold, spaceId: monitor.egoHold?.id }),
        signal: AbortSignal.timeout(monitor.egoHold ? 40000 : 20000)
      });
      const result = await response.json();
      if (!response.ok) throw Error(result.error || "切换失败，请重试。");
      monitor = { ...monitor, paused: !!result.paused, egoHold: result.egoHold || null,
        status: result.status || monitor.status, nextRunAt: result.nextRunAt };
    } catch (error) {
      autoNotice = "切换失败：" + (error.name === "TimeoutError" ? "请求超时，请重试" : error.message || "采集服务无响应");
    } finally {
      togglingAuto = false;
      renderAutoSwitch();
      if (!autoNotice) refresh();
    }
  });
  byId("alert-sound").disabled = !served;
  byId("alert-sound").addEventListener("change", async event => {
    if (!event.target.checked) return;
    try {
      audio ||= new AudioContext();
      await audio.resume();
    } catch {
      byId("alert-sound").checked = false;
    }
  });
  function soundAlert() {
    if (!audio || !byId("alert-sound").checked || audio.state !== "running") return;
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    tone.connect(volume).connect(audio.destination);
    volume.gain.setValueAtTime(0.08, audio.currentTime);
    volume.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.4);
    tone.frequency.value = 720;
    tone.start();
    tone.stop(audio.currentTime + 0.4);
  }

  let lastDay = "";
  let lastVersion;
  let previousAlertIds;
  let refreshing = false;
  let refreshAgain = false;
  let timer;

  function applyCatalog(catalog) {
    const version = JSON.stringify(catalog);
    if (catalogVersion === version) return false;
    catalogVersion = version;
    targets = catalog.targets || [];
    confirmations = new Map((catalog.confirmations || []).map(c => [c.groupId + ":" + c.productId, c]));
    autoConfirmationPolicy = catalog.autoConfirmationPolicy;
    shops.clear();
    for (const [id, shop] of fixedShops) shops.set(id, shop);
    const groups = catalog.groups || targets.filter(t => t.type === "shop").map(t => ({
      shop: {id: t.id, name: t.name || t.id, url: t.url}, scope: {mode: "newest"}, samples: []
    }));
    if (!catalog.groups && targets.some(t => t.type === "product")) groups.push({
      shop: {id: "products", type: "products", name: "单个商品"}, scope: {mode: "direct"}, samples: []
    });
    for (const group of groups) {
      const id = String(group.shop.id);
      if (!shops.has(id)) shops.set(id, group);
    }
    renderShopOptions();
    return true;
  }

  async function changeConfirmation(groupId, productId, confirmed, name) {
    if (!served || savingConfirmation) return;
    const message = byId("confirmation-message");
    savingConfirmation = true;
    message.classList.remove("error");
    message.textContent = "正在保存…";
    renderSales();
    try {
      const response = await fetch("/api/confirmations", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ groupId, productId, confirmed }), signal: AbortSignal.timeout(15000) });
      const result = await response.json();
      if (!response.ok || !Array.isArray(result.confirmations)) throw Error(result.error || "保存失败，请重试。");
      catalogRevision++;
      applyCatalog(result);
      const excluded = autoConfirmationPolicy?.excluded?.includes(groupId + ":" + productId);
      message.textContent = name + (confirmed ? " · 已加入已确认新品。" : excluded ? " · 已取消确认，后续可手动加入。" : " · 已取消确认。");
    } catch (error) {
      message.classList.add("error");
      message.textContent = error.name === "TimeoutError" ? "未收到保存结果，正在重新读取名单。" : error.message || "无法连接采集服务。";
    } finally {
      savingConfirmation = false;
      renderShop(true);
      if (byId("detail").open && detailSelection) showDetail(views.get(detailSelection.shopId), detailSelection.id);
      refresh();
    }
  }

  function setTargetMessage(message, error = false) {
    const node = byId("target-message");
    node.textContent = message;
    node.classList.toggle("error", error);
  }

  function updateTargetMessage() {
    if (!submittedTarget) return;
    const target = targets.find(t => t.key === submittedTarget.key);
    if (!target) return;
    const label = target.name || target.id;
    if (target.status === "removed") {
      setTargetMessage(label + " · 已移出监控。");
      submittedTarget = null;
      return;
    }
    if (target.error) setTargetMessage(label + " · 采集失败：" + target.error, true);
    else if (target.lastSuccessAt) setTargetMessage(label + " · 最近采集 " + timeLabel(target.lastSuccessAt) + "（北京时间）");
    else return;
    const item = make("a", "查看记录");
    item.href = "#shop=" + encodeURIComponent(target.type === "shop" ? target.id : "products");
    byId("target-message").append(item);
    if (!target.error) submittedTarget = null;
  }

  async function refresh() {
    if (refreshing) { refreshAgain = true; return; }
    window.clearTimeout(timer);
    refreshing = true;
    try {
      const readRevision = catalogRevision;
      const read = async path => {
        const response = await fetch(path, { cache: "no-store", signal: AbortSignal.timeout(10000) });
        if (!response.ok) throw Error("监控接口 " + response.status);
        return response.json();
      };
      const [next, catalog] = await Promise.all([read("/api/monitor"), read("/api/targets")]);
      const catalogChanged = readRevision === catalogRevision && applyCatalog(catalog);
      const version = [next.sessionId, next.revision].join("/");
      const changed = catalogChanged || version !== lastVersion || next.revision == null;
      if (changed) live = await read("/api/live");
      monitor = next;
      const reconnected = connection !== "online";
      connection = "online";
      if (changed || lastDay !== currentDay()) {
        const selected = linkedShop();
        views = new Map([...shops].map(([id, data]) => [id, prepareShop(data)]));
        activeShop = views.get(selected);
        storeSelect.value = selected;
        indexAlerts();
        renderShop(true);
        if (byId("detail").open && detailSelection) {
          const store = views.get(detailSelection.shopId);
          if (store) showDetail(store, detailSelection.id);
        }
        lastVersion = version;
        lastDay = currentDay();
      } else {
        if (reconnected || Math.floor(Date.now() / 60000) !== lastSalesMinute) renderSales();
        renderMonitor();
      }
      updateTargetMessage();
      const ids = new Set((monitor.alerts || []).map(a => a.id));
      if (previousAlertIds && [...ids].some(id => !previousAlertIds.has(id))) soundAlert();
      previousAlertIds = ids;
    } catch {
      const wasOnline = connection === "online";
      connection = "offline";
      if (wasOnline) renderSales();
      renderMonitor();
    } finally {
      refreshing = false;
      timer = window.setTimeout(refresh, refreshAgain ? 0 : 15000);
      refreshAgain = false;
    }
  }
  const storeSelect = byId("store-select");
  function renderShopOptions() {
    const selected = linkedShop();
    byId("store-label").textContent = "切换店铺（" + (shops.size - Number(shops.has("products"))) + "）";
    const overview = make("option", "全部店铺");
    overview.value = "all";
    storeSelect.replaceChildren(overview);
    for (const [id, store] of shops) {
      const option = make("option", store.shop.type === "products" ? "单个商品" : store.shop.name);
      option.value = id;
      storeSelect.append(option);
    }
    storeSelect.value = selected;
  }
  function linkedShop() {
    const selected = new URLSearchParams(location.hash.slice(1)).get("shop");
    return shops.has(selected) ? selected : "all";
  }
  storeSelect.addEventListener("change", () => { location.hash = "shop=" + encodeURIComponent(storeSelect.value); });
  window.addEventListener("hashchange", () => selectShop(linkedShop()));
  const submitButton = byId("add-target");
  const targetInput = byId("target-url");
  byId("target-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (!served || submitButton.disabled) return;
    const url = targetInput.value.trim();
    submittedTarget = null;
    if (!url) {
      setTargetMessage("请先粘贴店铺或商品链接。", true);
      targetInput.focus();
      return;
    }
    submitButton.disabled = true;
    setTargetMessage("正在添加…");
    try {
      const response = await fetch("/api/targets", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }), signal: AbortSignal.timeout(18000) });
      const result = await response.json();
      if (!response.ok || !result.target) throw Error(result.error || "添加失败，请检查链接后重试。");
      const target = result.target;
      const label = target.name || target.id;
      const group = target.type === "shop" ? target.id : "products";
      const status = result.alreadyExists ? "已经在监控" : result.status === "collecting" ? "已加入，正在采集" : "已加入，等待采集";
      setTargetMessage(label + " · " + status + "。");
      if (!result.alreadyExists) submittedTarget = target;
      const link = make("a", "查看记录");
      link.href = "#shop=" + encodeURIComponent(group);
      byId("target-message").append(link);
      targetInput.value = "";
      refresh();
    } catch (error) {
      setTargetMessage(error.name === "TimeoutError" ? "请求超时，可稍后重新提交同一链接。" : error.message || "采集服务连接失败。", true);
    } finally {
      submitButton.disabled = false;
    }
  });
  if (!served) {
    targetInput.disabled = true;
    submitButton.disabled = true;
    const open = make("a", "打开实时看板添加链接 ↗");
    open.href = "http://127.0.0.1:8796/";
    byId("target-message").append(open);
  }
  renderShopOptions();
  if (window.MONITOR_TARGETS) {
    applyCatalog(window.MONITOR_TARGETS);
    views = new Map([...shops].map(([id, data]) => [id, prepareShop(data)]));
  }
  indexAlerts();
  selectShop(linkedShop());
  renderAutoSwitch();
  if (served) refresh();
})();
