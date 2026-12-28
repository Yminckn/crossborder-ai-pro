// 自动发布页：只读查询 + 排期草稿 + 干跑校验（P1），以及表格每行的「发布这条」（P2：一次真实发布 1 条，要确认两次）和第 6 步本机发布记录里的「取消」（要确认两次，会请求灵途）。
// 沿用主页面的样式类和 api() 封装；用 DOM 方法而不是 innerHTML，与主页面写法一致。
(() => {
  'use strict';
  const privacy = window.workbenchPrivacy;
  // Keep account identifiers intact when training display uses account aliases.
  const accountName = value => { if (value) privacy?.account(value); return value; };
  const accountDisplay = value => privacy?.account(value) ?? value;
  const accountDetails = { 'data-private-display': 'account' };
  const accountOptionLabels = new WeakMap();
  const modeCopy = (live, simulated) => window.sandboxMode ? simulated : live;
  const confirm = message => window.confirm(window.sandboxMode
    ? '【隔离测试】仅更新测试数据，不调用外部 AI、不扣费、不真实发布。\n\n' + message
    : message);
  const el = (tag, props, ...kids) => {
    const n = document.createElement(tag);
    if (props) for (const [k, v] of Object.entries(props)) {
      if (k === 'style') n.style.cssText = v;
      else if (k.startsWith('on')) n[k] = v;
      else if (k in n) n[k] = v;
      else n.setAttribute(k, v);
    }
    for (const c of kids.flat()) if (c != null) n.append(c);
    return n;
  };
  const modeEl = (tag, props, real, mock) => el(tag, { ...props, 'data-workspace-real': real, 'data-workspace-mock': mock }, window.sandboxMode ? mock : real);
  const refreshModeCopy = () => {
    document.querySelectorAll('[data-workspace-real]').forEach(node => {
      node.textContent = node.getAttribute(window.sandboxMode ? 'data-workspace-mock' : 'data-workspace-real');
    });
    tBase.disabled = tModel.disabled = tConsent.disabled = tThinkScript.disabled = tThinkVoice.disabled = window.sandboxMode === true;
    geelarkCard.hidden = window.sandboxMode !== false;
    if (!geelarkCard.hidden && document.getElementById('ux-page-settings')?.hidden === false) loadGeelarkConfig();
    hkBarSync();
  };
  window.addEventListener('workspace-mode', refreshModeCopy);
  const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  function note(node, content, cls) {
    node.textContent = content;
    node.className = 'muted ' + (cls || '');
  }
  const pick = (o, keys) => { for (const k of keys) if (o && o[k] != null && o[k] !== '') return o[k]; return ''; };
  function raw(node, data) {
    node.textContent = JSON.stringify(data, null, 2).slice(0, 20000);
  }
  function paintAccountOption(option) {
    const item = accountOptionLabels.get(option);
    if (item) option.textContent = (privacy?.hideAccounts ? (item.name ? privacy.account(item.name) : '账号已隐藏') : item.label) + item.details;
  }
  function accountOption(id, name, label, details = '') {
    const option = el('option', { value: id });
    accountOptionLabels.set(option, { name, label, details });
    paintAccountOption(option);
    return option;
  }
  window.addEventListener('workbench-privacy-change', () => {
    [pgAcct, prodAcct].forEach(select => Array.from(select.options).forEach(paintAccountOption));
    paintStats();
    paintAccountHistory();
  });
  const listOf = r => {
    const d = r && r.data !== undefined ? r.data : r;
    if (Array.isArray(d)) return d;
    if (d && typeof d === 'object') {
      for (const k of ['list', 'records', 'items', 'rows', 'products', 'data']) if (Array.isArray(d[k])) return d[k];
      for (const v of Object.values(d)) if (Array.isArray(v)) return v;
    }
    return [];
  };
  const th = (...t) => el('thead', null, el('tr', null, ...t.map(x => el('th', null, x))));
  const field = (label, input, style) => el('div', { className: 'field', style: style || '' }, el('label', null, label), input);
  const numIn = (v, min, max) => el('input', { type: 'number', value: String(v), min: String(min), max: String(max) });

  // ---- 时区工具（与服务端同一算法）----
  const tzParts = (tz, ms) => {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const o = {};
    f.formatToParts(new Date(ms)).forEach(x => { if (x.type !== 'literal') o[x.type] = Number(x.value); });
    return o;
  };
  const tzOffset = (tz, ms) => { const o = tzParts(tz, ms); return Date.UTC(o.year, o.month - 1, o.day, o.hour, o.minute, o.second) - Math.floor(ms / 1000) * 1000; };
  const pad = n => String(n).padStart(2, '0');
  const fmt = (ms, tz) => {
    if (!Number.isFinite(ms)) return '';
    try { const o = tzParts(tz, ms); return o.year + '-' + pad(o.month) + '-' + pad(o.day) + ' ' + pad(o.hour) + ':' + pad(o.minute); } catch (e) { return ''; }
  };
  const parseLocal = (str, tz) => {
    const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})[ T]([0-9]{1,2}):([0-9]{2})$/.exec(String(str).trim());
    if (!m) return NaN;
    try {
      const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
      let t = guess - tzOffset(tz, guess);
      t = guess - tzOffset(tz, t);
      return t;
    } catch (e) { return NaN; }
  };

  // 目标市场：一处选定，联动口播语言（第 3 步）、标题语言（发布页）和发布时区（发布页），避免四个地方手改漏一个。
  // 注意：口播语言和钩子文字都是烧进成片的，发布阶段改不了，所以换市场必须重新出片，不能拿英语片发意大利账号。
  const MARKETS = window.WorkbenchMarkets.list;
  const S = { accounts: [], checked: new Set(), videos: [], picked: new Set(), drafts: [], channel: 'shop', market: '', country: '', type: '' };
  const draftViews = new Map();
  let publishScopeVersion = 0;
  const acctSchedule = { posts: [], loadedAt: 0, result: null, pageStart: '', complete: false, warning: '', loading: false, sequence: 0 };
  let accountLoadSequence = 0;
  const pickedAccounts = () => S.accounts.filter(a => acctVisible(a) && S.checked.has(String(a.creatorId)));

  const analyzeAcct = (raw, channel) => window.AccountMarket.analyzeAcct(raw, channel);
  // 国家 → 该市场观众说的语言。多语言国家给数组，成片语言命中其中之一就算对得上；没列的国家不判断。
  // 用来拦「英语片挂到意大利账号」这种错：口播语言和钩子文字都烧在成片里，发布阶段改不了。
  const COUNTRY_LANG = {
    英国: ['English'], 美国: ['English'], 加拿大: ['English'], 澳大利亚: ['English'], 爱尔兰: ['English'], 马耳他: ['English', 'Maltese'],
    意大利: ['Italian'], 西班牙: ['Spanish'], 法国: ['French'], 比利时: ['Dutch', 'French', 'German'], 卢森堡: ['French', 'German'],
    德国: ['German'], 奥地利: ['German'], 瑞士: ['German', 'French', 'Italian'], 荷兰: ['Dutch'],
    波兰: ['Polish'], 葡萄牙: ['Portuguese'], 瑞典: ['Swedish'], 丹麦: ['Danish'], 芬兰: ['Finnish'],
    希腊: ['Greek'], 塞浦路斯: ['Greek'], 捷克: ['Czech'], 匈牙利: ['Hungarian'], 罗马尼亚: ['Romanian'],
    保加利亚: ['Bulgarian'], 克罗地亚: ['Croatian'], 斯洛伐克: ['Slovak'], 斯洛文尼亚: ['Slovenian'],
    立陶宛: ['Lithuanian'], 拉脱维亚: ['Latvian'], 爱沙尼亚: ['Estonian']
  };
  // 一条成片的语言：生成时记过市场就以市场为准，没记过才用从台词推断的语言，再没有就用 fallback（可能是空串）。钩子生成、账号比对汇总、成片表三处共用这一个口径。
  function vidLangOf(v, fallback) {
    const m = MARKETS.find(x => x.key === v.market);
    return m ? m.lang : (v.lang || fallback || '');
  }
  // 已勾选账号覆盖了哪些语言。unknown 是识别不出国家的账号个数，它们不参与判断。
  function acctLangs() {
    const set = new Set();
    let unknown = 0;
    pickedAccounts().forEach(a => {
      const ls = COUNTRY_LANG[a.country];
      if (!ls) { unknown++; return; }
      ls.forEach(l => set.add(l));
    });
    return { langs: set, unknown };
  }
  function acctVisible(a) {
    return !!S.country && a.country === S.country && a.channel === S.channel && (!S.type || S.type === a.type);
  }
  function updateAcctSel() {
    acctSel.textContent = S.accounts.length ? '已勾选 ' + pickedAccounts().length + ' 个账号。' : '';
  }
  function renderAcctFilter() {
    acctFilter.textContent = '';
    if (!S.accounts.length) { updateAcctSel(); return; }
    const candidates = S.accounts.filter(a => S.country && a.country === S.country && a.channel === S.channel);
    const types = new Map(candidates.map(a => [a.type, a.typeLabel]));
    const filter = el('select', { id: 'pubAccountType', 'aria-label': '账号类型' },
      el('option', { value: '' }, '全部账号类型'),
      ...Array.from(types, ([value, label]) => el('option', { value }, label)));
    filter.value = S.type;
    filter.onchange = () => {
      S.type = filter.value;
      for (const a of S.accounts) if (!acctVisible(a)) S.checked.delete(String(a.creatorId));
      renderAccounts(); renderDrafts(); renderVideos();
    };
    const btn = (text, fn) => el('button', { className: 'sm', onclick: fn }, text);
    acctFilter.append(el('span', { className: 'muted' }, '国家 · ' + (S.country || '待选择')), field('账号类型', filter));
    const vis = S.accounts.filter(a => acctVisible(a) && a.id != null && a.id !== '' && a.creatorId);
    acctFilter.append(
      btn('勾选当前筛选的 ' + vis.length + ' 个', () => { for (const a of vis) S.checked.add(String(a.creatorId)); renderAccounts(); renderDrafts(); }),
      btn('取消勾选当前筛选的', () => { for (const a of vis) S.checked.delete(String(a.creatorId)); renderAccounts(); renderDrafts(); }));
    updateAcctSel();
  }

  document.head.append(el('style', { textContent: '.tabs{display:flex;gap:8px;margin:0 0 16px}.tabs button.on{background:var(--accent);color:#07101e;border-color:var(--accent);font-weight:600}td input,td select{padding:2px 6px;font-size:12px;min-width:0}td input.t{width:100%;min-width:240px}details.raw{margin-top:8px}tr.bad td{background:#2a1618}td.wrap{white-space:normal;min-width:200px}' }));

  // ---- 元素 ----
  const keyIn = el('input', { type: 'password', autocomplete: 'off', placeholder: '发布服务 API Key' });
  const keyState = el('p', { className: 'muted' });
  const geelarkToken = el('input', { id: 'geelarkToken', type: 'password', autocomplete: 'off', placeholder: '输入 GeeLark API Token', 'aria-label': 'GeeLark API Token', oninput: geelarkTokenEdited, onpaste: checkGeelarkPaste });
  const geelarkSaved = el('p', { className: 'muted', role: 'status' });
  const geelarkConnection = el('p', { className: 'muted', role: 'status' });
  const geelarkSave = el('button', { onclick: saveGeelarkToken }, '保存 Token');
  const geelarkTest = el('button', { onclick: testGeelarkConnection }, '测试连接');
  let geelarkConfigVersion = 0;

  const acctBody = el('tbody');
  const acctHead = el('thead');
  const acctScheduleNote = el('p', { id: 'acctScheduleNote', className: 'muted', role: 'status' }, '加载账号后，自动读取每天的待发布和已发布数量。');
  const acctDate = el('input', { id: 'acctScheduleDate', type: 'date', 'aria-label': '每日统计起始日期', onchange: () => {
    if (!acctSchedule.result || !/^\d{4}-\d{2}-\d{2}$/.test(acctDate.value)) return;
    acctSchedule.pageStart = acctDate.value < acctSchedule.result.startDay ? acctSchedule.result.startDay : acctDate.value;
    renderAccounts();
  } });
  const acctPrev = el('button', { type: 'button', onclick: () => moveAccountDays(-7) }, '前 7 天');
  const acctNext = el('button', { type: 'button', onclick: () => moveAccountDays(7) }, '后 7 天');
  const acctToday = el('button', { type: 'button', onclick: () => { acctSchedule.pageStart = acctSchedule.result?.startDay || ''; renderAccounts(); } }, '回到加载当天');
  const acctRefresh = el('button', { type: 'button', id: 'acctScheduleRefresh', onclick: () => loadAccountSchedule() }, '刷新每日统计');
  const acctRange = el('span', { id: 'acctScheduleRange', className: 'muted' });
  const acctScheduleControls = el('div', { className: 'row acct-schedule-controls', hidden: true }, acctPrev, acctToday, acctNext, field('跳转日期', acctDate), acctRefresh, acctRange);

  const acctFilter = el('div', { style: 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:6px 0' });
  const acctSel = el('p', { className: 'muted' });
  const acctState = el('p', { className: 'muted' });
  const acctRaw = el('pre', { className: 'pbox' });

  const prodAcct = el('select');
  let publishProductRequest = 0;
  const prodSrc = el('select', null, el('option', { value: 'shop' }, '店铺商品'), el('option', { value: 'showcase' }, '橱窗商品'));
  const prodKw = el('input', { placeholder: '标题关键词（可选）' });
  const prodBody = el('tbody');
  const prodState = el('p', { className: 'muted' });
  const prodRaw = el('pre', { className: 'pbox' });
  const pId = el('input', { placeholder: 'productId' });
  function limitLinkTitle(input) {
    const chars = Array.from(input.value);
    if (chars.length > 30) input.value = chars.slice(0, 30).join('');
    return input.value;
  }
  const pTitle = el('input', { placeholder: '购物车标题，最多 30 字', oninput: () => limitLinkTitle(pTitle) });
  const pSource = el('select', null, el('option', { value: 'SHOP' }, 'SHOP 店铺商品'), el('option', { value: 'SHOWCASE' }, 'SHOWCASE 橱窗商品'));

  const vidBody = el('tbody');
  const vidState = el('p', { className: 'muted' });

  const tzSel = el('select');
  const fDaily = numIn(3, 1, 20);
  const fGap = numIn(90, 1, 720);
  // 发布时段：24 个整点复选框，勾选的整点才会排期（默认 10:00-21:00）
  const hourBoxes = Array.from({ length: 24 }, (_, h) => el('input', { type: 'checkbox', checked: h >= 10 && h <= 21 }));
  const selectedHours = () => hourBoxes.map((c, h) => (c.checked ? h : -1)).filter(h => h >= 0);
  const setHours = pred => hourBoxes.forEach((c, h) => { c.checked = pred(h); });
  const fJit = numIn(15, 0, 120);
  const fGlobal = numIn(0, 0, 500);
  const fStart = el('input', { type: 'date' });
  const fAi = el('input', { type: 'checkbox', checked: true });
  const fTpl = el('input', { value: '{product}' });
  const fTags = el('input', { placeholder: '话题标签，用空格或逗号分隔，不用写 #' });

  const planState = el('p', { className: 'muted' });
  const draftHeadRow = el('tr');
  const draftBody = el('tbody');
  const dryBox = el('div');
  const dryRaw = el('pre', { className: 'pbox' });

  const tBase = el('input', { placeholder: '文本模型服务地址', autocomplete: 'off' });
  const tKey = el('input', { type: 'password', autocomplete: 'off', placeholder: '留空 = 不改已存的密钥' });
  const tModel = el('input', { placeholder: '文本模型型号 ID' });
  const tConsent = el('input', { type: 'checkbox' });
  // 思考档位：只有「脚本生成」和「口播文案」两块看这两个下拉，其余短任务不开。值是预算 token，0 = 关。
  // 档位越高越慢越贵；max_tokens 和超时会按预算自动加，所以不在这里重复暴露。
  const tThinkScript = el('select', { style: 'max-width:170px', title: '只对「提示词制作」的脚本生成生效；2048 大约多花 20-40 秒，8192 可能要好几分钟' }, ...[['0', '关闭'], ['2048', '标准 2048'], ['4096', '高 4096'], ['8192', '超高 8192']].map(([v, n]) => el('option', { value: v }, n)));
  const tThinkVoice = el('select', { style: 'max-width:170px', title: '只对成片卡片的「AI 写口播」生效；它只写一句话，开高档基本是浪费' }, ...[['0', '关闭'], ['1024', '标准 1024'], ['2048', '高 2048'], ['4096', '超高 4096']].map(([v, n]) => el('option', { value: v }, n)));
  const tState = el('p', { className: 'muted' });
  const tLang = el('input', { value: '', readOnly: true });
  const tMax = numIn(150, 40, 300);
  const tTags = numIn(4, 0, 8);

  const postStatus = el('select', null, ...[['', '全部状态'], ['WAITING_SUBMIT', '待提交'], ['PENDING', '排队中'], ['PROCESSING', '处理中'], ['SUCCESS', '成功'], ['FAILED', '失败'], ['SUBMIT_FAILED', '提交失败'], ['CANCELLED', '已取消']].map(([v, n]) => el('option', { value: v }, n)));
  const postSize = el('select', null, ...[['10', '10 条'], ['50', '50 条'], ['100', '100 条'], ['1000', '1000 条'], ['all', '全部']].map(([v, n]) => el('option', { value: v }, n)));
  postSize.value = '50';
  const postBody = el('tbody');
  const postState = el('p', { className: 'muted' });
  const syncState = el('p', { className: 'muted' });
  const localState = el('p', { className: 'muted' });
  const cancelState = el('p', { className: 'muted' });
  const localBody = el('tbody');
  const postRaw = el('pre', { className: 'pbox' });

  // ---- 页面骨架 ----
  const keyCard = el('section', { className: 'card' },
    modeEl('h2', null, '灵途发布服务', '发布服务'),
    el('div', { className: 'row' }, field('x-api-key', keyIn), el('button', { onclick: saveKey }, '保存密钥')),
    keyState,
    modeEl('p', { className: 'muted' }, '密钥只保存在当前项目。排期草稿和发布前检查不会提交；确认发布后会上传成片并创建真实的平台发布任务。', '发布测试只更新本地模拟记录，不上传成片，也不会在平台发布。'));

  const caseKeyInput = el('input', { type: 'password', autocomplete: 'off', placeholder: '灵途创作 API Key' });
  const caseKeyState = el('p', { className: 'muted', role: 'status' });
  const caseKeySave = el('button', { type: 'button', onclick: saveCaseConfig }, '保存创作 Key');
  const caseKeyCard = el('section', { className: 'card' }, el('h2', null, '灵途创作 · 图文案例'),
    el('div', { className: 'row' }, field('创作 API Key', caseKeyInput), caseKeySave),
    el('p', { className: 'muted' }, '选案例时，用创作 Key 读取灵途收录的全部轮播图片。'),
    el('a', { href: 'https://create.ailingtu.cn/docs', target: '_blank', rel: 'noopener noreferrer' }, '灵途创作接口说明'), caseKeyState);

  async function loadCaseConfig() {
    if (window.sandboxMode !== false) return;
    try {
      const status = await api('/api/image/inspirations/config');
      note(caseKeyState, status.fromEnv ? '已通过环境变量配置。' : status.configured ? '本机已保存创作 Key。' : '尚未配置，可载入公开封面与已保存在本机的内页。');
    } catch (e) { note(caseKeyState, e.message, 'bad'); }
  }
  async function saveCaseConfig() {
    if (caseKeySave.disabled || window.sandboxMode !== false) return;
    const key = caseKeyInput.value.trim();
    if (!key) return note(caseKeyState, '请输入灵途创作 Key。', 'bad');
    caseKeySave.disabled = true;
    try {
      await post('/api/image/inspirations/config', { api_key: key });
      caseKeyInput.value = '';
      await loadCaseConfig();
    } catch (e) { note(caseKeyState, e.message, 'bad'); }
    finally { caseKeySave.disabled = false; }
  }
  const geelarkCard = el('section', { id: 'geelarkSettings', className: 'card', hidden: true },
    el('h2', null, 'GeeLark 云手机'),
    el('div', { className: 'row' }, field('API Token', geelarkToken), geelarkSave, geelarkTest),
    geelarkSaved, geelarkConnection,
    el('p', { className: 'muted' }, '从 GeeLark 客户端的 GeeHub 复制 API Token。可粘贴纯 Token，也可保留 Bearer 前缀。测试连接会显示当前凭据可见的云手机数量。'));

  const acctTitle = el('h2', null, '1. 发布账号（带货达人）');
  const acctCard = el('section', { className: 'card' },
    acctTitle,
    el('div', { className: 'row' }, el('button', { onclick: loadAccounts }, '加载已授权账号')),
    acctState,
    acctFilter, acctSel, acctScheduleNote, acctScheduleControls, el('div', { className: 'acct-schedule-scroll', style: 'overflow:auto' }, el('table', { id: 'acctScheduleTable', className: 'acct-schedule-table' }, acctHead, acctBody)),
    el('details', { className: 'raw' }, el('summary', { className: 'muted' }, '查看接口原始响应'), acctRaw));

  const prodCard = el('section', { className: 'card' },
    el('h2', null, '2. 挂车商品'),
    el('div', { className: 'row' }, field('用哪个账号查商品', prodAcct), field('来源', prodSrc, 'max-width:160px'), field('关键词', prodKw), el('button', { onclick: loadProducts }, '查询商品')),
    prodState,
    el('div', { style: 'overflow:auto;max-height:360px' }, el('table', null, th('商品图', 'productId', '标题'), prodBody)),
    el('details', { className: 'raw' }, el('summary', { className: 'muted' }, '查看接口原始响应（商品响应字段文档标注待确认，以此为准）'), prodRaw),
    el('div', { className: 'row', style: 'margin-top:12px' }, field('本批使用的 productId', pId), field('本批商品链接标题（≤30 字）', pTitle), field('来源', pSource, 'max-width:200px')));

  const vidTabs = el('div', { className: 'row' });
  let vTab = 'unpub';
  const vidCard = el('section', { className: 'card' },
    el('h2', null, '3. 选择成片（只列「最近任务」里点过「已审核」的）'),
    vidTabs,
    el('div', { className: 'row' },
      el('button', { onclick: loadVideos }, '刷新'),
      el('button', { onclick: () => { vidShown().forEach(v => S.picked.add(v.id)); renderVideos(); } }, '全选本页'),
      el('button', { onclick: () => { S.picked.clear(); renderVideos(); } }, '清空'),
      el('button', { onclick: () => markOther(true) }, '标为「其他渠道已发布」'),
      el('button', { onclick: () => markOther(false) }, '取消「其他渠道」标记')),
    vidState,
    el('div', { style: 'overflow:auto;max-height:260px' }, el('table', null, th('选', '任务 id', '市场', '语言', '大小', '保存时间', '发布去向'), vidBody)));

  const paramCard = el('section', { className: 'card' },
    el('h2', null, '4. 排期参数'),
    el('div', { className: 'row' }, field('目标地区时区', tzSel, 'min-width:260px'), field('每账号每天上限', fDaily), field('同账号最小间隔（分钟）', fGap)),
    el('div', { style: 'margin-top:10px' },
      el('div', { className: 'muted' }, '发布时段（目标地区当地时间，勾选的整点才会排；同账号自动避开已占用的整点和相邻整点）'),
      el('div', { style: 'display:flex;flex-wrap:wrap;gap:6px 14px;margin:6px 0' }, ...hourBoxes.map((c, h) => el('label', { style: 'display:flex;gap:4px;align-items:center;font-size:12px' }, c, pad(h) + ':00'))),
      el('div', { className: 'row' },
        el('button', { className: 'sm', onclick: () => setHours(h => h >= 10 && h <= 21) }, '10-21 点'),
        el('button', { className: 'sm', onclick: () => setHours(h => h >= 8 && h <= 23) }, '8-23 点'),
        el('button', { className: 'sm', onclick: () => setHours(() => true) }, '全选'),
        el('button', { className: 'sm', onclick: () => setHours(() => false) }, '清空'))),
    el('div', { className: 'row', style: 'margin-top:10px' }, field('随机抖动 ±分钟', fJit), field('全局每天总量（0 = 不限）', fGlobal), field('起始日期（留空 = 今天）', fStart), el('label', { style: 'display:flex;gap:6px;align-items:center;padding-bottom:8px' }, fAi, '标记为 AI 生成内容')),
    el('div', { className: 'row', style: 'margin-top:10px' }, field('视频标题模板（{product} 商品链接标题，{n} 序号，{video} 成片编号）', fTpl), field('视频话题标签', fTags)),
    el('p', { className: 'muted' }, '生成排期草稿后，可以逐条编辑文案。点「AI 生成视频标题」会根据每条成片生成视频标题和话题标签。'));

  // 「同步模型」：用上面填的地址和密钥拉模型列表，在下拉里选一个会自动填到型号 ID；密钥留空就用已保存的。
  const tPick = el('select', { style: 'display:none', onchange: () => { if (tPick.value) tModel.value = tPick.value; } });
  tModel.placeholder = '点「同步模型」后在下方选择，也可以手填';
  async function syncModels() {
    note(tState, '同步模型中…');
    try {
      const r = await post('/api/pub/text-models', { base_url: tBase.value.trim(), api_key: tKey.value.trim() });
      const list = r.models || [];
      tPick.textContent = '';
      tPick.append(el('option', { value: '' }, '共 ' + list.length + ' 个模型，点这里选择'));
      list.forEach(id => tPick.append(el('option', { value: id, selected: id === tModel.value.trim() }, id)));
      tPick.style.display = list.length ? '' : 'none';
      note(tState, list.length ? '同步到 ' + list.length + ' 个模型。在「型号 ID」下面的下拉里选一个，再点「保存」。标题生成走 /v1/messages 格式，非 Claude 系列的模型能不能用取决于你的服务商，生成报错就换 Claude 系列的型号。' : '服务返回的模型列表是空的，请手填型号 ID', list.length ? 'ok' : 'bad');
    } catch (e) { note(tState, '同步失败：' + e.message, 'bad'); }
  }

  const textCard = el('section', { className: 'card' },
    el('h2', null, 'AI 标题设置（文本模型）'),
    el('div', { className: 'row' }, field('接口地址', tBase), field('API Key', tKey), field('型号 ID', el('div', { style: 'display:flex;flex-direction:column;gap:6px' }, tModel, tPick)), el('button', { onclick: syncModels }, '同步模型'), el('button', { onclick: saveText }, '保存')),
    el('div', { className: 'row', style: 'margin-top:10px' }, field('标题语言', tLang, 'max-width:200px'), field('标题+标签总长上限（字）', tMax), field('每条标签个数', tTags),
      el('label', { style: 'display:flex;gap:6px;align-items:center;padding-bottom:8px' }, tConsent, modeEl('span', null, '同意把视频提示词和商品标题发到上面这个文本模型服务（勾选后要点「保存」才生效）', '使用离线模拟响应'))),
    el('div', { className: 'row', style: 'margin-top:6px' },
      field('脚本生成思考', tThinkScript),
      field('口播文案思考', tThinkVoice),
      el('span', { className: 'muted', style: 'align-self:center' }, '只影响这两块；档位越高越慢越贵，服务商不认 thinking 会自动退回不思考')),
    tState,
    modeEl('p', { className: 'muted' }, '密钥只保存在当前项目。保存「同意」后，生成内容会发送到所选文本模型；生成标题只更新草稿，发布需要另行确认。思考只作用于「脚本生成」和「口播文案」两块；服务商不认 thinking 参数时自动退回不思考（脚本那条会在「待确认」里说明，口播只写服务端日志）。', '脚本、标题和钩子使用本地示例响应，用于检查操作流程。无需连接外部模型。'));

  const btnStop = el('button', { disabled: true, onclick: () => { stopBatch = true; btnStop.disabled = true; note(planState, '已收到停止请求，当前这条发完后停止，后面的不发'); } }, '停止批量（当前条发完后）');
  const draftCard = el('section', { className: 'card' },
    el('h2', null, '5. 排期草稿 → 干跑校验'),
    el('div', { className: 'row' },
      el('button', { className: 'primary', onclick: makePlan }, '生成排期草稿'),
      el('button', { onclick: saveDrafts }, '保存草稿'),
      el('button', { onclick: loadDrafts }, '载入已存草稿'),
      el('button', { onclick: genTitles }, 'AI 生成视频标题'),
      el('button', { onclick: dryRun }, '发布前检查'),
      modeEl('button', { className: 'danger', onclick: publishBatch, title: '按顺序逐条发布，任何一条失败或结果不确定就停，不自动重发' }, '批量发布（真实发布）', '模拟批量发布'),
      btnStop),
    planState,
    el('div', { style: 'overflow:auto' }, el('table', { className: 'draft-table' }, el('thead', null, draftHeadRow), draftBody)),
    dryBox,
    el('details', { className: 'raw' }, el('summary', { className: 'muted' }, '查看干跑生成的 post/create 请求体（businessId 是占位符）'), dryRaw));

  // 发布记录两张表的排序：点表头按这一列升序，再点换降序。空值永远排在最后，不跟着翻方向。
  // 只改显示顺序，不重新请求；和「发布后数据」那张表一样，排序不碰接口。
  const localSort = { key: '', dir: 1 };
  const postSort = { key: '', dir: 1 };
  const isBlank = v => v === '' || v === null || v === undefined || (typeof v === 'number' && !isFinite(v));
  function sortRows(rows, st, get) {
    const val = get[st.key];
    if (!st.key || !val) return rows;
    return rows.slice().sort((a, b) => {
      const va = val(a), vb = val(b);
      const ea = isBlank(va), eb = isBlank(vb);
      if (ea && eb) return 0;
      if (ea) return 1;
      if (eb) return -1;
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * st.dir;
      return String(va).localeCompare(String(vb), 'zh', { numeric: true }) * st.dir;
    });
  }
  // 表头：箭头要跟着排序状态一起变，所以每次点完重写一遍表头文字。
  function thSort(st, cols, repaint, tail) {
    const cells = cols.map(([k, label]) => {
      const cell = el('th', { style: 'cursor:pointer;user-select:none;white-space:nowrap', title: '点一下按「' + label + '」升序，再点换降序；空值排在最后' }, label);
      cell.onclick = () => {
        if (st.key === k) st.dir = -st.dir; else { st.key = k; st.dir = 1; }
        paintHead();
        repaint();
      };
      return cell;
    });
    function paintHead() {
      cells.forEach((cell, i) => {
        const k = cols[i][0], label = cols[i][1];
        cell.textContent = label + ' ' + (st.key === k ? (st.dir > 0 ? '▲' : '▼') : '↕');
        cell.className = st.key === k ? 'sorted' : '';
        cell.title = '点一下按「' + label + '」' + (st.key === k ? (st.dir > 0 ? '降序' : '升序') : '升序') + '；空值永远排在最后';
      });
    }
    paintHead();
    return el('thead', null, el('tr', null, ...cells, ...(tail === undefined ? [] : [el('th', null, tail)])));
  }

  const postCard = el('section', { className: 'card' },
    el('h2', null, '6. 发布记录'),
    el('div', { className: 'row' }, field('状态', postStatus, 'max-width:200px'), field('显示条数', postSize, 'max-width:140px'), el('button', { onclick: loadPosts }, '查询'), el('button', { onclick: syncPostStatus, title: '只读发布服务 post/detail，把远端状态写回本机发布记录；要先确认，不发布、不提交、不改期、不取消' }, '刷新本机发布状态（会请求发布服务）')),
    postState,
    syncState,
    el('p', { style: 'font-weight:600' }, '本机发布记录（取消只能在这里点）'),
    el('div', { className: 'row' }, el('button', { onclick: loadLocalPubs, title: '只读本机 pub/published.json，不请求发布服务' }, '读取本机发布记录（不请求发布服务）')),
    localState,
    cancelState,
    el('div', { style: 'overflow:auto' }, el('table', null, thSort(localSort, [['postId', 'postId'], ['status', '本机状态'], ['remote', '远端状态'], ['at', '计划时间'], ['who', '达人'], ['title', '标题']], () => paintLocalPubs(), '操作'), localBody)),
    el('p', { style: 'font-weight:600' }, '远端发布记录（只读）'),
    el('div', { style: 'overflow:auto' }, el('table', null, thSort(postSort, [['postId', 'postId'], ['status', '状态'], ['title', '标题'], ['at', '计划时间'], ['who', '达人'], ['platform', '平台']], () => paintPosts()), postBody)),
    el('details', { className: 'raw' }, el('summary', { className: 'muted' }, '查看接口原始响应'), postRaw));

  let ux = null;
  const main = document.querySelector('main');
  const gen = el('div');
  Array.from(main.children).filter(c => c.tagName !== 'H1' && !c.classList.contains('sub')).forEach(c => gen.append(c));
  const chanSel = el('select', { onchange: () => setChannel(chanSel.value) },
    el('option', { value: 'shop' }, '带货视频（挂商品）'),
    el('option', { value: 'business' }, '不带货视频（商业账号）'));
  const chanCard = el('section', { className: 'card' },
    el('h2', null, '发布渠道'),
    el('div', { className: 'row' }, field('这一批发到哪个渠道', chanSel, 'min-width:360px')),
    el('p', { className: 'muted' }, '带货和不带货的账号要分别在发布服务授权，账号列表不通用，切换渠道后请重新点「加载已授权账号」。不带货使用商业账号发视频，不挂商品，也不传隐私级别。不带货时可以点「AI 生成视频标题」，或在视频标题模板里写固定文案。'));
  function syncPublishMarket(key) {
    const market = MARKETS.find(m => m.key === key);
    S.market = market?.key || '';
    S.country = market?.name || '';
    S.type = '';
    S.checked.clear();
    S.picked.clear();
    publishScopeVersion++;
    tzSel.textContent = '';
    if (market) tzSel.append(el('option', { value: market.tz }, market.name + '（' + market.tz + '）'));
    if (key === 'us') {
      for (const [zone, label] of [['America/Chicago', '美中 芝加哥'], ['America/New_York', '美东 纽约']]) {
        tzSel.append(el('option', { value: zone }, label + '（' + zone + '）'));
      }
    }
    tzSel.value = market?.tz || '';
    tLang.value = market?.lang || '';
    if (acctSchedule.result && market) rebuildAccountSchedule(true);
    else renderAccounts();
    renderVideos(); renderDrafts();
  }
  function setChannel(v) {
    if (S.channel === v) return;
    publishScopeVersion++;
    S.channel = v === 'business' ? 'business' : 'shop';
    postRows = []; postBody.textContent = postRaw.textContent = postState.textContent = '';
    const biz = S.channel === 'business';
    S.accounts = [];
    S.type = '';
    clearPublishProducts();
    S.drafts = draftViews.get(S.channel) || [];
    renderDrafts();
    dryBox.textContent = dryRaw.textContent = '';
    if (inited && !draftViews.has(S.channel)) loadDrafts();
    accountLoadSequence++;
    acctSchedule.sequence++;
    Object.assign(acctSchedule, { posts: [], loadedAt: 0, result: null, pageStart: '', complete: false, warning: '', loading: false });
    acctScheduleControls.hidden = true;
    note(acctScheduleNote, '加载账号后，自动读取每天的待发布和已发布数量。');
    S.checked.clear();
    renderAccounts();
    acctTitle.textContent = biz ? '1. 发布账号（商业账号不带货）' : '1. 发布账号（带货达人）';
    prodCard.style.display = biz ? 'none' : '';
    if (biz && fTpl.value === '{product}') fTpl.value = '';
    if (!biz && !fTpl.value.trim()) fTpl.value = '{product}';
    note(acctState, '已切换到' + (biz ? '不带货' : '带货') + '渠道，请点「加载已授权账号」');
  }
  // ---- 数据复盘：页面平时只读本机缓存；点「查询最新数据」并确认后才请求灵途 ----
  const preview = (value, limit) => String(value || '').slice(0, limit);
  const n0 = v => (v === undefined || v === null || v === '' ? '—' : String(v));
  const pct = (a, b) => (b > 0 ? (a / b * 100).toFixed(1) + '%' : '—');
  const stState = el('p', { className: 'muted' });
  const stInfo = el('p', { className: 'muted' });
  const stGrpBody = el('tbody');
  const stBody = el('tbody');
  const stVideoSearch = el('input', { type: 'search', placeholder: '按成片编号或原文件名搜索', 'aria-label': '按成片编号或原文件名搜索', oninput: () => paintStats() });
  const stReload = el('button', { onclick: () => loadStats() }, '读取本机缓存');
  const stFetch = el('button', { onclick: () => refreshStats() }, '查询最新数据（会请求发布服务）');
  const stMarket = el('select', { id: 'stats-market', 'aria-label': '复盘国家', onchange: () => { note(stState, ''); loadStats(); } },
    el('option', { value: 'all' }, '全部国家'), ...MARKETS.map(m => el('option', { value: m.key }, m.name)));
  stMarket.value = marketKey || 'all';
  const statsZone = () => window.WorkbenchMarkets.get(stMarket.value)?.tz || 'UTC';
  const historyAccount = el('select', { id: 'stats-history-account', 'aria-label': '筛选发布账号', onchange: () => { historyPage = 1; paintAccountHistory(); } });
  const historyFetch = el('button', { id: 'stats-history-fetch', type: 'button', onclick: () => readAccountHistory() }, '读取完整发布记录');
  const historyPublic = el('button', { id: 'stats-history-public', type: 'button', disabled: true, onclick: () => readPublicPosts() }, '补查账号公开作品');
  const historyProfileLink = el('a', { hidden: true, target: '_blank', rel: 'noopener noreferrer' }, '打开 TikTok 主页');
  const historyState = el('p', { className: 'muted', role: 'status' });
  const historyPublicState = el('p', { className: 'muted', role: 'status' });
  const historySummary = el('span', { className: 'muted', 'aria-live': 'polite' });
  const historyBody = el('tbody');
  const historyPrev = el('button', { type: 'button', className: 'sm', onclick: () => { historyPage--; paintAccountHistory(); } }, '上一页');
  const historyNext = el('button', { type: 'button', className: 'sm', onclick: () => { historyPage++; paintAccountHistory(); } }, '下一页');
  const historyCard = el('section', { id: 'stats-account-history', className: 'card' },
    el('h2', null, '账号发布记录'),
    el('div', { className: 'row' }, el('label', { htmlFor: 'stats-history-account' }, '账号'), historyAccount, historyFetch, historyPublic, historyProfileLink),
    historyState, historyPublicState,
    el('div', { className: 'history-scroll' }, el('table', null, th('账号', '状态', '发布时间', '计划时间', '发布标题', '成片编号', '播放', '赞', '评论', '转发', '收藏', '作品'), historyBody)),
    el('div', { className: 'row history-pages' }, historySummary, historyPrev, historyNext));
  const stToggleProducts = el('button', {
    id: 'stats-toggle-products', type: 'button', className: 'sm', hidden: !privacy,
    onclick: () => privacy.setOptions(!privacy.hideProducts, privacy.hideAccounts)
  });
  function syncProductToggle() {
    stToggleProducts.textContent = privacy?.hideProducts ? '显示产品名称' : '隐藏产品名称';
  }
  syncProductToggle();
  window.addEventListener('workbench-privacy-change', syncProductToggle);
  // 两张表的排序状态：和发布记录那两张表一样，点表头升序、再点降序，空值永远排最后。
  // 默认值保持原来的观感：汇总按平均播放高的在前，每条按计划时间新的在前。
  const grpSort = { key: 'play', dir: -1 };
  const rowSort = { key: 'at', dir: -1 };
  // 查询范围：最近多少条（按计划时间从新到旧）、指定日期区间、全部。日期按发布页选的时区解释。
  const stRange = el('select', { onchange: () => { stDates.style.display = stRange.value === 'dates' ? '' : 'none'; } },
    el('option', { value: 'recent' }, '最近的（按计划时间从新到旧）'),
    el('option', { value: 'dates' }, '指定日期范围'),
    el('option', { value: 'all' }, '全部发布记录'));
  const stFrom = el('input', { type: 'date' });
  const stTo = el('input', { type: 'date' });
  const stDates = el('span', { style: 'display:none' }, '从 ', stFrom, ' 到 ', stTo);
  const stOrder = el('select', null,
    el('option', { value: 'recent' }, '优先查最近发布的'),
    el('option', { value: 'oldest' }, '优先查最早发布的'),
    el('option', { value: 'play' }, '优先查上次播放高的'));
  const stLimit = el('select', null, ...[20, 40, 60].map(n => el('option', { value: String(n) }, '最多 ' + n + ' 条')));
  const stCard = el('section', { className: 'card' },
    el('h2', null, '发布后数据（用来复盘脚本）'),
    el('p', { className: 'muted' }, '页面平时只读本机 pub/stats.json 缓存，不请求任何外部接口。点「查询最新数据」并确认后，才会请求发布服务：先 GET 读发布记录拿平台作品 ID，再用 material/fetch 查播放和互动。不发布、不提交、不改期、不取消。发布服务文档没写这个查询是否扣积分，所以一次最多 60 条（再多会超过服务的 240 秒空闲超时，查到一半连接就被掐断），超过 20 条会再问一次；同一条 10 分钟内不重复查。只有发布完成、拿到平台作品 ID 的视频才查得到数据。'),
    el('div', { className: 'row' }, '复盘国家 ', stMarket, stReload, '查询范围 ', stRange, stDates, '查询顺序 ', stOrder, stLimit, stFetch),
    stState, stInfo,
    el('p', { className: 'stats-summary-heading' }, '按提示词汇总', stToggleProducts),
    el('p', { className: 'muted' }, '平均只算已经拿到数据的视频，样本少的时候不要急着下结论。互动率 = (赞 + 评论 + 转发 + 收藏) ÷ 播放。「最近发布」是该提示词下最近一条的发布时间；还没查到实际发布时间的按计划时间算，每条视频表里会标「（计划）」。点表头按这一列排序，再点一次换方向，空值永远排在最后。'),
    el('div', { style: 'overflow:auto' }, el('table', null, thSort(grpSort, [['code', '提示词编号'], ['product', '产品名称'], ['videos', '视频数'], ['data', '有数据'], ['play', '平均播放'], ['digg', '平均点赞'], ['rate', '互动率'], ['last', '最近发布'], ['prompt', '提示词开头']], () => paintStats()), stGrpBody)),
    el('div', { className: 'row' }, el('strong', null, '每条视频'), stVideoSearch),
    el('div', { style: 'overflow:auto' }, el('table', null, thSort(rowSort, [['video', '视频'], ['who', '账号'], ['status', '状态'], ['at', '计划时间'], ['pub', '发布时间'], ['play', '播放'], ['digg', '赞'], ['comment', '评论'], ['share', '转发'], ['collect', '收藏'], ['rate', '互动率'], ['fetch', '数据时间'], ['memo', '备注']], () => paintStats()), stBody)));
  // ---- 提示词制作：产品信息（手填上传 / 灵途商品）→ 文本模型写视频提示词 ----
  // 字符上限：原来写死 8000，改成「3. 生成设置」里的下拉，可选 4000 到 30000，选择记在 localStorage（键 pgMaxChars，index.html 的失败重新生成框读同一个键），默认仍是 8000。
  // 最大值要和 server.ts 存库接口、publisher.ts 历史保存的 30000 一致；这里只是页面上的长度检查，不会告诉模型、也不会截断。
  const PG_MAX_OPTS = [4000, 6000, 8000, 10000, 12000, 15000, 20000, 25000, 30000];
  const PG_MAX_KEY = 'pgMaxChars';
  let PG_MAX = 8000;
  try { const v = Number(localStorage.getItem(PG_MAX_KEY)); if (PG_MAX_OPTS.includes(v)) PG_MAX = v; } catch (e) {}
  const pgMaxSubs = []; // 已画出的字数计数器，换上限时一起刷新
  function pgMaxWatch(cnt, upd) { pgMaxSubs.push({ cnt: cnt, upd: upd }); }
  const pgMaxSel = el('select', null, ...PG_MAX_OPTS.map(n => el('option', { value: String(n) }, n + ' 字符')));
  pgMaxSel.value = String(PG_MAX);
  pgMaxSel.addEventListener('change', () => {
    const v = Number(pgMaxSel.value);
    if (!PG_MAX_OPTS.includes(v)) return;
    PG_MAX = v;
    try { localStorage.setItem(PG_MAX_KEY, String(v)); } catch (e) {}
    try { PROMPT_MAX = v; } catch (e) {} // index.html 失败重新生成框用的同名上限，同步更新（读不到就等下次刷新从 localStorage 读）
    for (let i = pgMaxSubs.length - 1; i >= 0; i--) if (pgMaxSubs[i].cnt.isConnected === false) pgMaxSubs.splice(i, 1);
    pgMaxSubs.forEach(s => s.upd());
  });
  const PG_WARN_IMGS = 30; // 只提醒、不拦截：文本模型每次都要带上全部图，张数多了请求大、费用高，也可能被服务商拒绝；张数不设上限
  const pgImgs = [];
  let pgInited = false;
  let pgBusy = false;
  let pgCfg = null;
  let pgSrcUsed = 'shop';
  const pgAcct = el('select');
  const pgCountry = el('select', { onchange: () => { const key = pgCountry.value; pgCountry.value = mktSel.value; window.pgSetMarket(key); } },
    el('option', { value: '' }, '请选择国家'), ...MARKETS.map(m => el('option', { value: m.key }, m.name)));
  const pgType = el('select', { onchange: () => pgAccountTypeChanged() });
  let pgAccounts = [], pgAccountChannel = '', pgAccountRequest = 0, pgQueryRequest = 0, pgImageRequest = 0;
  const pgQueryButton = el('button', { onclick: () => pgLoadProducts() }, '查询商品');
  const pgSrc = el('select', null, el('option', { value: 'shop' }, '店铺商品'), el('option', { value: 'showcase' }, '橱窗商品'));
  const pgKw = el('input', { placeholder: '标题关键词（可选）' });
  const pgProdBody = el('tbody');
  const pgProdState = el('p', { className: 'muted' });
  // 加载更多：下一页标记和已显示的商品行（重新点「查询商品」会清空）
  let pgNextTok = '';
  let pgRows = [];
  const pgMoreBtn = el('button', { style: 'display:none;margin:6px 0', onclick: () => pgFetchProducts(true) }, '加载更多');
  const pgPid = el('input', { placeholder: '选择商品后自动带入，可不填' });
  const pgTitle = el('input', { placeholder: '产品名称（必填）', maxLength: 200 });
  const pgDesc = el('textarea', { placeholder: '卖点、材质、颜色、用法、不能说的话……写得越具体，生成越准；没写的细节模型会保持笼统，并列在「待确认」里', style: 'min-height:110px' });
  const pgInfoState = el('p', { className: 'muted' });
  // 最近一次生成里模型选用的图：图对象 -> ['第 1 条 @Image 2', ...]；pgRenderImgs 据此在缩略图下面标出，没选的变淡。
  const pgUsed = new Map();
  const pgThumbs = el('div', { className: 'row' });
  const pgUsedBox = el('div'); // 上传图下面的汇总展示：每条结果里模型选用的图，每条一份清单，点生成时清空
  const pgImgState = el('p', { className: 'muted' });
  const pgFile = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', multiple: true, onchange: () => pgAddFiles(pgFile.files) });
  // 脚本生成方式选择（内置规则 / 受众脚本）
  const pgMode = el('select', null, el('option', { value: 'hook' }, '内置规则（钩子库 + 对标库）'), el('option', { value: 'audience' }, '受众脚本（基于调研）'));
  const pgAudienceBox = el('div', { style: 'display:none' });
  const pgResearchSummary = el('textarea', { maxLength: 2000, placeholder: '可选。填写核心人群、场景、顾虑和红线；留空时根据产品资料提出方向。', style: 'min-height:80px' });
  const pgDirections = el('textarea', { placeholder: '粘贴脚本方向列表（第一步生成的 10-15 个方向）', style: 'min-height:150px' });
  const pgSelected = el('input', { type: 'text', placeholder: '选定方向：编号或名称，逗号分隔，例如「1, 3, 5」或「懒人省时, 送礼场景」' });
  const pgManualDirections = el('details', null, el('summary', null, '使用已有的方向列表'), field('脚本方向列表', pgDirections), field('选定方向', pgSelected));
  const pgChoiceList = el('div', { className: 'pg-direction-list' });
  const pgDirectionState = el('p', { className: 'muted', role: 'status' });
  let pgChoices = [];
  let pgChoiceContext = '';
  let pgDirectionBusy = false;
  const pgDirectionGo = el('button', { className: 'primary', hidden: true, onclick: pgGenerateDirections }, '生成脚本方向');
  pgAudienceBox.append(field('调研摘要（可选）', pgResearchSummary), pgDirectionState, pgChoiceList, pgManualDirections);
  const pgModeFields = el('div', null, field('脚本生成方式', pgMode), pgAudienceBox);
  // 开头钩子库。两级下拉（一级分类、二级子类），选了就盖过上面的内置钩子类型；「不用钩子库」时和改动前一字不差，随时能换回来。
  const pgHookSrc = el('select', null, el('option', { value: 'builtin' }, '内置类型（原来的）'), el('option', { value: 'lib' }, '钩子库'));
  // 一级、二级都是勾选列表。勾了几种，生成 N 条时按顺序轮流用，每条只用一种（见 pgHookCombos）。
  const PG_PICK_CSS = 'max-height:260px;min-width:200px;overflow:auto;border:1px solid #2a3446;border-radius:8px;padding:6px 10px;display:flex;flex-direction:column;gap:2px';
  const pgHookCat = el('div', { style: PG_PICK_CSS });
  const pgHookSub = el('div', { style: PG_PICK_CSS });
  const pgHookCatSel = new Set(); // 勾上的一级 key
  const pgHookSubSel = new Set(); // 勾上的二级，存成「一级 key + \u0001 + 二级名」，同名二级在不同一级下互不影响
  const pgHookPickInfo = el('span', { className: 'muted' }); // 「共 M 种，按顺序轮流」
  const pgHookLib = []; // { key, name, subs: [string] }，pgInit 从 /api/pub/video-prompts 的 hooklib 灌进来
  const pgBench = []; // { cat, sub, id }，pgInit 从 /api/pub/video-prompts 的 bench 灌进来：每个分类里拆完可用的对标
  const pgBenchOn = el('input', { type: 'checkbox' }); // 对标库：勾上才按所选开头随机抽一条对标，不勾就只按类型名生成
  const pgBenchInfo = el('span', { className: 'muted' }); // 当前选择下库里有几条
  const pgBenchUsed = []; // 这次生成已经抽过的 id，下一条避开
  const pgHookLibBox = el('div', { className: 'row', style: 'display:none;align-items:flex-start' });
  const pgRef = el('textarea', { placeholder: '可选。1-3 条对标视频里最关键的画面，以及评论区在讨论哪一段。模型没有对标就只能凭空想画面', style: 'min-height:64px' });
  // 人物声音。默认「不限制」，提示词里不加任何声音规则；「不要人物声音」才明确写没人说话，环境音、动作音、配乐照常，方便出片后自己配口播。
  const pgVoice = el('select', null, el('option', { value: 'free' }, '不限制人物声音'), el('option', { value: 'none' }, '不要人物声音（出片后自己配口播）'));
  // 节奏：free 不加任何规则；pov_dense 注入 5 条跨品高密 POV 快切硬约束；fast 保留兼容。
  const pgPace = el('select', null,
    el('option', { value: 'free' }, '不限制节奏（按现有规则）'),
    el('option', { value: 'pov_dense' }, '高密POV快切（9–10镜强节奏·跨品通用）'),
    el('option', { value: 'fast' }, '快切（约 0.5 到 1 秒一个镜头）'));
  // 前置快捷母版（定点对标 benchId）。默认空，不干涉原有「钩子库 + 随机套一条对标」；选定某条母版后，整条直接按该母版结构走并可叠加「高密POV快切」。
  const pgQuickBench = el('select', null, el('option', { value: '' }, '不定点指定（按钩子库/自由生成）'));
  function pgFillQuickBench() {
    const keep = pgQuickBench.value;
    pgQuickBench.textContent = '';
    pgQuickBench.append(el('option', { value: '' }, '不定点指定（按钩子库/自由生成）'));
    const sorted = pgBench.slice().sort((a, b) => Number(b.cat.startsWith('22_')) - Number(a.cat.startsWith('22_')) || a.cat.localeCompare(b.cat));
    sorted.forEach(b => {
      const catName = (pgHookLib.find(c => c.key === b.cat)?.name) || b.cat.replace(/^\d{2}_/, '');
      const text = (b.cat.startsWith('22_') ? '★ ' : '') + catName + ' · ' + (b.label || (b.sub && b.sub !== '_未分二级' ? b.sub : b.id));
      pgQuickBench.append(el('option', { value: b.id, title: b.note || text }, text));
    });
    pgQuickBench.value = sorted.some(b => b.id === keep) ? keep : '';
  }
  const pgSec = el('select', null, ...[10, 15, 20, 25, 30, 45, 60].map(n => el('option', { value: String(n) }, n + ' 秒')));
  pgSec.value = '30';
  const pgCount = el('select', null, ...[1, 2, 3, 5, 10, 20, 50, 100].map(n => el('option', { value: String(n) }, n + ' 条')));
  // 口播语言不再是独立输入框，由目标市场唯一决定（MARKETS 每项自带 lang）。钩子语言复用它，发布页标题语言也跟着它。
  // 脚本和发布记录使用相同的市场语言。
  const pgLangOf = () => workflowMarket?.lang || '';
  const mktSel = el('select', null, el('option', {value: '', disabled: true}, '请选择国家'), ...MARKETS.map(m => el('option', { value: m.key }, m.name + ' · ' + m.lang)));
  mktSel.value = marketKey;
  const mktHint = el('p', { className: 'muted', style: 'margin:4px 0 0' });
  function pgApplyMarket(key) {
    const next = window.WorkbenchMarkets.get(key);
    mktSel.value = marketKey;
    pgCountry.value = marketKey;
    if (!next || key === marketKey) return;
    if (workflowMarket && !confirm('从' + workflowMarket.name + '切换到' + next.name + '？已保存的工作可回到原国家继续。请先保存当前编辑和排期草稿。')) return;
    const url = new URL(location.href);
    url.searchParams.set('market', key);
    location.assign(url.href);
  }
  mktSel.addEventListener('change', () => pgApplyMarket(mktSel.value));
  window.pgSetMarket = pgApplyMarket;
  const pgCfgState = el('p', { className: 'muted' });
  const pgGenState = el('p', { className: 'muted' });
  const pgOut = el('div');
  const pgGo = modeEl('button', { className: 'primary', onclick: () => pgGenerate() }, '生成脚本', '模拟生成脚本');
  function pgDirectionInput() {
    return { market: mktSel.value, title: pgTitle.value.trim(), desc: pgDesc.value.trim(), researchSummary: pgResearchSummary.value.trim() };
  }
  function pgDirectionActions() {
    const audience = pgMode.value === 'audience';
    const hasChoices = pgChoices.length > 0;
    const selected = pgChoices.filter(c => c.check.checked).length;
    pgDirectionGo.hidden = !audience;
    pgDirectionGo.disabled = pgDirectionBusy || pgBusy;
    pgDirectionGo.textContent = pgDirectionBusy ? '正在生成方向…' : hasChoices ? '重新生成方向' : '生成脚本方向';
    pgDirectionGo.className = hasChoices ? '' : 'primary';
    pgGo.hidden = audience && !hasChoices && !pgDirections.value.trim();
    pgGo.disabled = pgBusy || (audience && (pgDirectionBusy || (hasChoices && !selected)));
    pgManualDirections.hidden = hasChoices;
    const countField = pgCount.closest?.('.field');
    if (countField) countField.hidden = audience && hasChoices;
    if (hasChoices) note(pgDirectionState, '共 ' + pgChoices.length + ' 个方向，已选 ' + selected + ' 个。每个选中方向生成一条脚本。');
  }
  function pgCheckDirectionContext() {
    if (pgChoiceContext && pgChoiceContext !== JSON.stringify(pgDirectionInput())) {
      pgChoices = [];
      pgChoiceContext = '';
      pgChoiceList.textContent = '';
      note(pgDirectionState, '资料已更新，可以重新生成方向。');
    }
    pgDirectionActions();
  }
  for (const input of [pgTitle, pgDesc, pgResearchSummary]) input.addEventListener('input', pgCheckDirectionContext);
  pgDirections.addEventListener('input', pgDirectionActions);

  async function pgGenerateDirections() {
    if (pgDirectionBusy || pgBusy || pgMode.value !== 'audience') return;
    const input = pgDirectionInput();
    if (!input.title) { pgTitle.focus(); return note(pgDirectionState, '请先填产品名称', 'bad'); }
    if (!input.market) return note(pgDirectionState, '请先选择本批国家', 'bad');
    pgDirectionBusy = true;
    pgDirectionActions();
    note(pgDirectionState, '文本模型正在根据本批国家和产品资料生成方向…');
    let error = '';
    try {
      const response = await post('/api/pub/script-directions', input);
      if (!Array.isArray(response?.directions) || !response.directions.length) throw new Error('没有收到候选方向，请重试');
      if (pgMode.value !== 'audience' || JSON.stringify(input) !== JSON.stringify(pgDirectionInput())) {
        error = '资料或脚本方式已变更，请按当前资料重新生成方向。';
        return;
      }
      pgChoiceList.textContent = '';
      pgChoiceContext = JSON.stringify(input);
      pgChoices = response.directions.map((row, index) => {
        const check = el('input', { type: 'checkbox', onchange: pgDirectionActions });
        const title = (index + 1) + '. ' + row.name;
        const detail = '开头：' + row.hook + '\n内容：' + row.outline + '\n放量：' + row.reach + '\n转化：' + row.conversion + '\n风险：' + row.risk;
        const ratings = '放量' + row.reach[0] + ' · 转化' + row.conversion[0] + ' · ' + (row.risk.match(/^(安全|需审核|高风险)/)?.[0] || '查看风险');
        pgChoiceList.append(el('div', { className: 'pg-direction' },
          el('label', null, check, title), el('p', null, row.hook),
          el('details', null, el('summary', null, ratings), el('p', null, detail))));
        return { check, title, detail };
      });
    } catch (e) { error = e.message; }
    finally {
      pgDirectionBusy = false;
      pgDirectionActions();
      if (error) note(pgDirectionState, error, 'bad');
    }
  }

  // 图片在浏览器里先压到 1024 像素以内再转 jpeg，白底铺底避免透明 png 变黑。
  async function pgShrink(file, label) {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(bmp.width * k));
    cv.height = Math.max(1, Math.round(bmp.height * k));
    const cx = cv.getContext('2d');
    cx.fillStyle = '#fff';
    cx.fillRect(0, 0, cv.width, cv.height);
    cx.drawImage(bmp, 0, 0, cv.width, cv.height);
    if (bmp.close) bmp.close();
    const url = cv.toDataURL('image/jpeg', 0.85);
    return { name: file.name || 'image', label: label || '', url: url, data: url.split(',')[1], full: file };
  }
  function pgRenderImgs() {
    pgThumbs.textContent = '';
    for (const k of Array.from(pgUsed.keys())) if (!pgImgs.includes(k)) pgUsed.delete(k);
    pgImgs.forEach((x, i) => pgThumbs.append(el('div', { style: 'position:relative' + (pgUsed.size && !pgUsed.has(x) ? ';opacity:.4' : '') },
      el('img', { src: x.url, title: '图 ' + (i + 1), style: 'width:84px;height:84px;object-fit:cover;border-radius:6px;display:block' }),
      el('div', { className: 'muted', style: 'font-size:11px' }, '图 ' + (i + 1)),
      el('div', { style: 'font-size:11px;color:#6fcf97;max-width:84px' }, (pgUsed.get(x) || []).join('、')),
      el('input', { value: x.label || '', placeholder: '这张图是什么', maxLength: 60, title: '给这张图起个名字：会连图一起发给文本模型，也是导出时的文件名', style: 'width:84px;box-sizing:border-box;font-size:11px;padding:3px 4px', oninput: e => { x.label = e.target.value; pgChatImgHint(); } }),
      el('button', { className: 'sm', style: 'position:absolute;top:2px;right:2px;padding:0 6px', onclick: () => { pgImgs.splice(i, 1); pgRenderImgs(); } }, '×'))));
    note(pgImgState, pgImgs.length ? pgImgs.length + ' 张，编号是图 1…' + pgImgs.length + '；生成时这些图（压缩小图）会发到文本模型服务，固定模板由模型自己挑要用哪几张（自由对话里图 N 就是 @Image N）' + (pgImgs.length > PG_WARN_IMGS ? '。已超过 ' + PG_WARN_IMGS + ' 张：每次生成都要带上全部图，请求会很大，文本模型也可能拒绝。没有硬上限，你自己掌握' : '') : '不限张数，jpg / png / webp。发给文本模型的是压到 1024 像素以内的小图，导出用原图。不传图也能生成，细节会比较笼统。', pgImgs.length > PG_WARN_IMGS ? 'bad' : '');
    pgChatImgHint();
  }
  async function pgAddFiles(files) {
    const list = Array.from(files || []);
    pgFile.value = '';
    let err = '';
    for (const f of list) {
      try { pgImgs.push(await pgShrink(f)); } catch (e) { err = f.name + ' 读取失败：' + (e && e.message ? e.message : e); }
    }
    pgRenderImgs();
    if (err) note(pgImgState, err, 'bad');
  }

  function productAccountOption(a) {
    return accountOption(String(a.id), a.username, (a.username || '账号') + '（id ' + a.id + '）',
      ' · ' + (a.country || '国家未标注') + ' · ' + a.typeLabel);
  }
  function pgResetProductResults() {
    pgQueryRequest++;
    pgImageRequest++;
    pgQ = null;
    pgRows = [];
    pgNextTok = '';
    pgProdBody.textContent = '';
    pgMoreBtn.style.display = 'none';
    pgMoreBtn.disabled = false;
  }
  function pgRenderStoreAccounts() {
    pgResetProductResults();
    const country = window.WorkbenchMarkets.get(mktSel.value)?.name;
    const keep = pgAcct.value;
    const type = pgType.value;
    const visible = pgAccounts.filter(a => a.country === country && (type === 'all-shop' ? a.channel === 'shop' : a.type === type));
    pgAcct.textContent = '';
    visible.forEach(a => pgAcct.append(productAccountOption(a)));
    pgAcct.value = visible.some(a => a.id === keep) ? keep : visible[0]?.id || '';
    pgQueryButton.disabled = type === 'business' || !visible.length;
    if (!country) return note(pgProdState, '请先选择工作国家。');
    if (type === 'business') return note(pgProdState, country + '有 ' + visible.length + ' 个 TikTok Business 账号，仅用于发布不挂商品的视频。');
    if (!pgAccountChannel) return note(pgProdState, '加载账号后可查询' + country + '的商品。');
    note(pgProdState, visible.length ? country + '有 ' + visible.length + ' 个符合筛选的带货账号。' : country + '没有符合筛选的带货账号。', visible.length ? 'ok' : '');
  }
  function pgStoreMarketChanged() {
    pgCountry.value = mktSel.value;
    pgType.textContent = '';
    pgType.append(el('option', { value: 'all-shop' }, '全部带货账号'), el('option', { value: 'business' }, 'TikTok Business（仅发布）'));
    pgType.value = 'all-shop';
    pgAccountChannel = '';
    pgAccountRequest++;
    pgAccounts = [];
    pgRenderStoreAccounts();
  }
  function pgAccountTypeChanged() {
    const channel = pgType.value === 'business' ? 'business' : 'shop';
    if (pgAccountChannel !== channel) return pgLoadAccts();
    pgRenderStoreAccounts();
  }
  async function listAccountPages(channel, isCurrent) {
    const rows = [], pages = [];
    for (let page = 1; page <= 1000; page++) {
      const result = await api('/api/pub/accounts?channel=' + channel + '&pageNumber=' + page);
      if (!isCurrent()) return null;
      const list = listOf(result);
      rows.push(...list);
      pages.push(result);
      const last = Number(result.data?.totalPages || (result.data?.total ? Math.ceil(result.data.total / 200) : 0));
      if (!list.length || (last ? page >= last : list.length < 200)) break;
    }
    return { rows, raw: pages.length === 1 ? pages[0] : pages };
  }
  async function pgLoadAccts() {
    const market = mktSel.value;
    if (!window.WorkbenchMarkets.get(market)) return note(pgProdState, '请先选择工作国家。');
    const sequence = ++pgAccountRequest;
    const channel = pgType.value === 'business' ? 'business' : 'shop';
    const keepType = pgType.value;
    pgAccountChannel = '';
    pgAccounts = [];
    pgRenderStoreAccounts();
    note(pgProdState, '读取账号中…');
    try {
      const result = await listAccountPages(channel, () => sequence === pgAccountRequest && market === mktSel.value);
      if (!result) return;
      const { rows } = result;
      pgAccounts = rows.map(a => ({ id: String(pick(a, ['id'])), username: accountName(String(pick(a, ['username', 'nickname', 'creatorUsername']))), ...analyzeAcct(a, channel) })).filter(a => a.id && a.channel === channel);
      pgAccountChannel = channel;
      if (channel === 'shop') {
        const types = new Map(pgAccounts.filter(a => a.country === window.WorkbenchMarkets.get(market).name).map(a => [a.type, a.typeLabel]));
        pgType.textContent = '';
        pgType.append(el('option', { value: 'all-shop' }, '全部带货账号'), ...Array.from(types, ([type, label]) => el('option', { value: type }, label)), el('option', { value: 'business' }, 'TikTok Business（仅发布）'));
        pgType.value = types.has(keepType) ? keepType : 'all-shop';
      }
      pgRenderStoreAccounts();
    } catch (e) { if (sequence === pgAccountRequest) note(pgProdState, '读取账号失败：' + e.message, 'bad'); }
  }
  let pgQ = null;
  async function pgLoadProducts() { return pgFetchProducts(false); }
  // 下一页标记：灵途响应里的字段名没记录过，按常见写法找；找不到返回空串
  function pgNextOf(r) {
    const d = r && r.data !== undefined ? r.data : r;
    for (const o of [d, r]) {
      if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
      for (const k of ['nextPageToken', 'next_page_token', 'nextToken', 'next_token', 'pageToken', 'page_token', 'nextCursor', 'cursor']) {
        if (typeof o[k] === 'string' && o[k]) return o[k];
      }
    }
    return '';
  }
  async function pgFetchProducts(more) {
    if (!window.WorkbenchMarkets.get(mktSel.value) || pgType.value === 'business') return note(pgProdState, '请选择工作国家和带货账号', 'bad');
    if (!more && !pgAcct.value) return note(pgProdState, '请先加载账号并选一个账号', 'bad');
    if (more && (!pgQ || !pgNextTok)) return note(pgProdState, '没有下一页了', 'bad');
    note(pgProdState, '读取中…');
    pgMoreBtn.disabled = true;
    const sequence = ++pgQueryRequest;
    try {
      if (!more) { pgQ = { id: pgAcct.value, src: pgSrc.value, kw: pgKw.value.trim(), market: mktSel.value }; pgNextTok = ''; pgRows = []; pgProdBody.textContent = ''; pgMoreBtn.style.display = 'none'; }
      const src = pgQ.src;
      const kw = pgQ.kw;
      const qs = new URLSearchParams({ id: pgQ.id, source: src, pageSize: '20', market: pgQ.market });
      if (kw && src === 'shop') qs.set('titleKeyword', kw);
      if (more) qs.set('pageToken', pgNextTok);
      const r = await api('/api/pub/products?' + qs.toString());
      if (sequence !== pgQueryRequest || mktSel.value !== pgQ?.market) return;
      pgNextTok = pgNextOf(r);
      let list = listOf(r).map(x => Object.assign({ pid: String(pick(x, ['productId', 'id', 'product_id'])), title: String(pick(x, ['title', 'name', 'productName', 'product_name'])) }, pgImgOf(x)));
      if (kw && src === 'showcase') list = list.filter(x => x.title.toLowerCase().includes(kw.toLowerCase()));
      const seen = new Set(pgRows.map(x => x.pid));
      const fresh = list.filter(x => !seen.has(x.pid));
      pgRows = pgRows.concat(fresh);
      pgProdBody.textContent = '';
      pgRows.forEach(x => pgProdBody.append(el('tr', { className: 'hist', onclick: () => pgPick(x, src) }, productThumbCell(x.thumb), el('td', null, x.pid), el('td', { className: 'wrap' }, x.title))));
      pgMoreBtn.style.display = pgNextTok ? '' : 'none';
      let tail = '';
      if (pgNextTok) tail = more && !fresh.length ? '这一页没有新商品（可能和上一页重复），再点一次「加载更多」试试。' : '还有下一页，点「加载更多」继续取。';
      else if (list.length >= 20) tail = '这一页满 20 条，但没识别到下一页标记，可能还有更多；请把发布服务原始响应贴给我核对字段名。';
      else if (more) tail = '已经是最后一页。';
      note(pgProdState, pgRows.length ? '共 ' + pgRows.length + ' 个商品，点一行带入产品信息。' + tail : '当前条件没有查到商品，可调整关键词或商品来源。', pgRows.length ? 'ok' : '');
    } catch (e) {
      if (sequence !== pgQueryRequest) return;
      if (!more) pgMoreBtn.style.display = 'none';
      note(pgProdState, '读取失败：' + e.message, 'bad');
    } finally { if (sequence === pgQueryRequest) pgMoreBtn.disabled = false; }
  }
  for (const control of [pgAcct, pgSrc, pgKw]) control.addEventListener(control === pgKw ? 'input' : 'change', () => {
    pgResetProductResults();
    note(pgProdState, '筛选已更新，请重新查询商品。');
  });
  function pgPick(x, src) {
    if (pgQ?.market !== mktSel.value || !pgRows.includes(x)) return;
    const sequence = ++pgImageRequest;
    pgPid.value = x.pid;
    pgSrcUsed = src;
    pgTitle.value = Array.from(x.title).slice(0, 200).join('');
    pgTitle.dispatchEvent(new Event('input', { bubbles: true }));
    note(pgProdState, '已带入 productId ' + x.pid + ' 和标题' + (x.big ? '，商品图正在取' : '（这个商品没有图片）') + '。商品详情可能没有卖点，请在下面补充产品说明。', 'ok');
    if (x.big) pgAddRemote(x.big, '商品图 ' + x.pid, sequence);
  }
  // 店铺 images 是同图的不同尺寸，橱窗 mainImages 是按顺序排列的不同商品图。
  function pgImgOf(x) {
    const usable = i => typeof i?.url === 'string' && i.url.startsWith('https://');
    const a = Array.isArray(x?.images) ? x.images.filter(usable) : [];
    if (!a.length) {
      const cover = Array.isArray(x?.mainImages) ? x.mainImages.find(usable)?.url : '';
      return { thumb: cover || '', big: cover || '' };
    }
    const w = i => Number(i.width) || 0;
    const s = a.slice().sort((p, q) => w(p) - w(q));
    return { thumb: s[0].url, big: s[s.length - 1].url };
  }
  function productThumbCell(url) {
    const cell = el('td', { className: 'muted' }, '无图');
    if (url) cell.replaceChildren(el('img', {
      alt: '', width: 48, height: 48, loading: 'lazy', referrerPolicy: 'no-referrer',
      style: 'display:block;object-fit:contain;border-radius:4px',
      onerror: () => { cell.textContent = '无图'; }, src: url
    }));
    return cell;
  }
  // 灵途商品图由本机服务代取（浏览器直接跨域取图会污染 canvas），取回后同样压到 1024 像素以内。
  async function pgAddRemote(u, label, sequence) {
    if (pgImgs.some(i => i.src === u)) return note(pgImgState, '这张商品图已经在列表里', 'bad');
    note(pgImgState, '正在取商品图…');
    try {
      const r = await fetch('/api/pub/product-image?url=' + encodeURIComponent(u));
      if (!r.ok) {
        let msg = 'HTTP ' + r.status;
        try { const j = await r.json(); if (j && j.error && j.error.message) msg = j.error.message; } catch (e) {}
        throw new Error(msg);
      }
      const im = await pgShrink(await r.blob(), label);
      if (sequence !== pgImageRequest) return;
      im.src = u;
      pgImgs.push(im);
      pgRenderImgs();
    } catch (e) { if (sequence === pgImageRequest) note(pgImgState, '商品已带入，取商品图失败：' + (e && e.message ? e.message : e), 'bad'); }
  }
  // 购物车标题最多 30 字：尽量在单词边界断开；回退后少于 12 个字符（长单词、没有空格的中文）就硬截断，不出空标题。
  function cut30(s) {
    const a = Array.from(String(s || '').trim());
    if (a.length <= 30) return a.join('');
    const hard = a.slice(0, 30).join('');
    if (/\s/.test(a[30])) return hard.trimEnd();
    const i = hard.search(/\s\S*$/);
    if (i < 12) return hard;
    return hard.slice(0, i).replace(/[\s,.;:!?，。；：！？、-]+$/, '');
  }

  function pgToPub() {
    if (!pgPid.value.trim()) return note(pgInfoState, '还没有 productId，请先从发布服务选一个商品', 'bad');
    pId.value = pgPid.value.trim();
    pTitle.value = cut30(pgTitle.value);
    pSource.value = pgSrcUsed === 'showcase' ? 'SHOWCASE' : 'SHOP';
    note(pgInfoState, '已把 productId 和标题（最多 30 字）带到「自动发布」页的「本批使用的商品」，去那边核对。', 'ok');
  }

  async function pgLoadCfg() {
    try {
      pgCfg = await api('/api/pub/text-config');
      const ok = pgCfg.has_key && pgCfg.model && pgCfg.consent;
      if (window.sandboxMode) { note(pgCfgState, '离线模拟服务已就绪', 'ok'); return; }
      note(pgCfgState, ok ? '文本模型：' + pgCfg.model + (pgCfg.think_script ? '（脚本思考 ' + pgCfg.think_script + '）' : '（脚本不思考）') : '文本模型还没配好：到「设置」里的「文本模型」填好密钥和型号，勾选同意并保存，再回来点「刷新文本模型状态」', ok ? 'ok' : 'bad');
    } catch (e) { pgCfg = null; note(pgCfgState, '读取文本模型设置失败：' + e.message, 'bad'); }
  }
  async function pgInit() {
    pgRenderImgs();
    pgLoadCfg();
    pgHistLoad();
    try {
      const r = await api('/api/pub/video-prompts');
      pgHookLib.length = 0;
      if (r && Array.isArray(r.hooklib)) r.hooklib.forEach(c => { if (c && c.key && c.name) pgHookLib.push({ key: String(c.key), name: String(c.name), subs: Array.isArray(c.subs) ? c.subs.map(String) : [] }); });
      pgBench.length = 0;
      if (r && Array.isArray(r.bench)) r.bench.forEach(b => { if (b && b.cat && b.id) pgBench.push({ cat: String(b.cat), sub: String(b.sub || ''), id: String(b.id), label: String(b.label || ''), note: String(b.note || '') }); });
      if (!pgHookLib.length && pgHookSrc.value === 'lib') pgHookSrc.value = 'builtin';
      pgFillHookCat();
      pgFillQuickBench();
      pgSyncMode();
    } catch (e) { note(pgGenState, '钩子库与对标库读取失败：' + e.message, 'bad'); }
  }

  // 开头钩子库：一级、二级都是勾选列表。二级列表只列已勾一级下的子类，按一级分组。
  // 某个一级下勾了二级 → 每个勾上的二级算一种；一级下一个二级都没勾 → 这个一级本身算一种（只按一级名生成）。
  const pgPickRow = (checked, text, onchange) => el('label', { style: 'display:flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap' }, el('input', { type: 'checkbox', checked: checked, onchange: onchange }), text);
  function pgHookChanged() { pgFillHookSub(); pgBenchShow(); }
  function pgFillHookCat() {
    for (const k of Array.from(pgHookCatSel)) if (!pgHookLib.some(c => c.key === k)) pgHookCatSel.delete(k);
    pgHookCat.textContent = '';
    if (!pgHookLib.length) pgHookCat.append(el('span', { className: 'muted' }, '（钩子库没读到，服务还没重启）'));
    pgHookLib.forEach(c => pgHookCat.append(pgPickRow(pgHookCatSel.has(c.key), c.name, e => {
      if (e && e.target ? e.target.checked : !pgHookCatSel.has(c.key)) pgHookCatSel.add(c.key); else pgHookCatSel.delete(c.key);
      pgHookChanged();
    })));
    pgFillHookSub();
  }
  function pgFillHookSub() {
    for (const k of Array.from(pgHookSubSel)) if (!pgHookCatSel.has(k.split('\u0001')[0])) pgHookSubSel.delete(k);
    pgHookSub.textContent = '';
    const cats = pgHookLib.filter(c => pgHookCatSel.has(c.key));
    if (!cats.length) pgHookSub.append(el('span', { className: 'muted' }, '（先勾一级分类）'));
    cats.forEach(c => {
      pgHookSub.append(el('div', { className: 'muted', style: 'margin-top:4px;font-size:12px' }, c.name + (c.subs.length ? '（不勾就只用一级）' : '（这一级没有二级）')));
      c.subs.forEach(s => {
        const k = c.key + '\u0001' + s;
        pgHookSub.append(pgPickRow(pgHookSubSel.has(k), s, e => {
          if (e && e.target ? e.target.checked : !pgHookSubSel.has(k)) pgHookSubSel.add(k); else pgHookSubSel.delete(k);
          pgHookChanged();
        }));
      });
    });
    const n = pgHookCombos().length;
    pgHookPickInfo.textContent = n > 1 ? '共 ' + n + ' 种，生成时按顺序轮流，每条用一种' : '';
  }
  // 勾选结果展开成「每条用哪一种」的轮流顺序，按库里的顺序排。label 就是发给后端的 hooklib（「一级」或「一级 / 二级」）。
  function pgHookCombos() {
    const out = [];
    pgHookLib.filter(c => pgHookCatSel.has(c.key)).forEach(c => {
      const subs = c.subs.filter(s => pgHookSubSel.has(c.key + '\u0001' + s));
      if (!subs.length) out.push({ key: c.key, sub: '', label: c.name });
      else subs.forEach(s => out.push({ key: c.key, sub: s, label: c.name + ' / ' + s }));
    });
    return out;
  }
  // 对标库：某一种开头下拆完可用的条数。只用一级时，这个一级下所有二级都算。
  const pgBenchCountOf = cb => pgBench.filter(b => b.cat === cb.key && (!cb.sub || b.sub === cb.sub)).length;
  const pgBenchCount = () => pgHookCombos().reduce((n, cb) => n + pgBenchCountOf(cb), 0);
  function pgBenchShow() {
    if (pgHookSrc.value !== 'lib') return;
    const combos = pgHookCombos();
    const n = pgBenchCount();
    const empty = combos.filter(cb => !pgBenchCountOf(cb)).length;
    pgBenchInfo.textContent = combos.length ? (n ? (combos.length > 1 ? '勾选的分类里共有 ' + n + ' 条对标' + (empty ? '，其中 ' + empty + ' 种没有，轮到时只按类型名生成' : '') : '这一类有 ' + n + ' 条对标') : '这一类还没有拆好的对标，会只按类型名生成') : '';
    pgBenchOn.disabled = !n;
    if (!n) pgBenchOn.checked = false;
  }
  function pgSyncMode() {
    const audience = pgMode.value === 'audience';
    pgAudienceBox.style.display = audience ? '' : 'none';
    pgHookSrc.disabled = audience || !pgHookLib.length;
    pgHookLibBox.style.display = !audience && pgHookSrc.value === 'lib' ? '' : 'none';
    pgVoice.disabled = pgPace.disabled = pgQuickBench.disabled = pgRef.disabled = audience;
    pgCheckDirectionContext();
    pgBenchShow();
  }
  pgMode.onchange = pgHookSrc.onchange = pgSyncMode;
  pgHookLibBox.append(field('钩子库 · 一级（可多选）', pgHookCat, 'min-width:200px'), field('钩子库 · 二级（可多选）', pgHookSub, 'min-width:220px'), el('div', { style: 'display:flex;flex-direction:column;gap:6px;padding-top:22px' }, el('label', { className: 'muted', style: 'display:flex;align-items:center;gap:6px' }, pgBenchOn, '随机套一条对标'), pgBenchInfo, pgHookPickInfo));

  // 产品属于脚本本身；旧记录只补自身已存的名称，绝不从当前页面选项补。
  function pgProductContext(value, fallback) {
    const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const cleanTitle = t => (typeof t === 'string' ? t : '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300);
    const ownTitle = cleanTitle(v.title);
    const title = ownTitle || cleanTitle(fallback);
    if (!title || title === '未命名产品' || title === '未分类') return null;
    return { title, desc: ownTitle && typeof v.desc === 'string' ? v.desc.replace(/\u0000/g, '').trim().slice(0, 8000) : '' };
  }
  function pgUseScriptMarket(market, st) {
    const current = MARKETS.find(m => m.key === mktSel.value);
    if (!current || (market && market !== current.key)) {
      note(st || pgGenState, current ? '请切换到这条脚本所属的国家再使用。' : '请先选择本批国家。', 'bad');
      return false;
    }
    return !!market || confirm('这条旧脚本未记录国家。已核对台词和画面文字适用于' + current.name + '（' + current.lang + '），继续使用？');
  }
  function pgFill(text, secs, st, productContext, market) {
    if (text.length > PG_MAX) return note(st || pgGenState,'这条有 ' + text.length + ' 字符，超过 ' + PG_MAX + '，先在框里删减再填入', 'bad');
    if (!pgUseScriptMarket(market, st)) return;
    const box = $('prompt');
    if (box.value.trim() && !confirm('「视频生成」页的提示词框里已经有内容，要替换成这条吗？')) return;
    box.value = text;
    state.fillKey = '';
    state.fillMarket = mktSel.value;
    state.fillText = text;
    state.fillProductContext = pgProductContext(productContext);
    state.fillProd = state.fillProductContext ? state.fillProductContext.title.slice(0, 60) : '';
    box.dispatchEvent(new Event('input'));
    const sec = $('seconds');
    const hasSec = !!secs && Array.from(sec.options).some(o => o.value === String(secs));
    if (hasSec) sec.value = String(secs);
    show('gen');
    if (typeof pNote === 'function') pNote('已填入「提示词制作」生成的提示词（' + text.length + ' 字符），还没有提交。' + (!secs ? '时长没有改，请自己核对。' : hasSec ? '时长已选 ' + secs + ' 秒。' : '当前视频模型没有 ' + secs + ' 秒这个选项，时长请自己核对。') + '提示词里用了 @Image 的话，参考图要按 @Image 的编号顺序上传（固定模板的结果卡里列着模型选用的图，可以直接导出）。');
  }
  // 固定模板的选图清单：模型挑了哪几张、在提示词里叫 @Image 几、为什么选。info.imgs 是点生成时的图快照，picks 里的 src 是它的序号（从 1 数）；视频生成页的参考图按这里的 @Image 顺序上传。
  function pgPickList(x, info) {
    const imgs = info.imgs || [];
    if (!imgs.length) return el('p', { className: 'muted' }, '没传产品图，这条不引用 @Image。');
    if (!x.picks) return el('p', { className: 'muted bad' }, '模型没有按格式列出选了哪几张图（或编号对不上）：请对照提示词里的 @Image 自己核对。你传的图编号是图 1…' + imgs.length + '。');
    if (!x.picks.length) return el('p', { className: 'muted' }, '模型这条没有用任何产品图。');
    const rows = x.picks.map(p => {
      const im = imgs[p.src - 1];
      return el('div', { className: 'row', style: 'align-items:center;gap:10px;margin:6px 0' },
        el('img', { src: im.url, style: 'width:56px;height:56px;object-fit:cover;border-radius:6px' }),
        el('div', null,
          el('div', { style: 'font-weight:600' }, '@Image ' + p.n + ' ← 图 ' + p.src + (im.label ? ' · ' + im.label : '')),
          el('div', { className: 'muted' }, p.why || '')));
    });
    const exState = el('p', { className: 'muted' });
    const ex = el('button', { onclick: () => pgExportImgs(x.picks.map(p => imgs[p.src - 1]), exState) }, '导出这 ' + x.picks.length + ' 张（按 @Image 顺序）');
    const sv = el('button', { onclick: () => pgSaveAssets(x.picks.map(p => imgs[p.src - 1]), exState) }, '存这 ' + x.picks.length + ' 张到素材组');
    return el('div', { style: 'margin-top:10px' },
      el('p', { style: 'font-weight:600;margin:0 0 4px' }, (info && info.pickTitle) || ('模型选了 ' + x.picks.length + ' / ' + imgs.length + ' 张图；视频生成时参考图按下面的 @Image 顺序上传')),
      rows,
      el('div', { className: 'row', style: 'align-items:center' }, ex, sv),
      exState);
  }
  // 每条结果卡自带的「自由对话」：拿这一条的提示词当底稿，用户说要改什么，模型改完整段替换回上面的框。
  // 复用「5. 自由对话」的 /api/pub/prompt-chat，不发图：底稿里的 @Image 用法文字里就有，改的只是文字，还能省掉每轮重发的几十 K 图。
  // 每条卡各有一份对话历史（hist），互不影响；手动改过提示词框就重开对话，免得模型拿旧底稿改错版本。
  function pgTweakCard(ta, refresh, onChanged, market) {
    const hist = [];
    const undo = [];   // 撤销栈：每次替换前把旧文本压进来
    let base = '';     // 上一次替换后的文本，用来发现「手动改过」
    let busy = false;
    const log = el('div');
    const st = el('p', { className: 'muted', style: 'margin:6px 0 0' });
    const inBox = el('textarea', { placeholder: '要改什么？比如：时长改成 20 秒；第 2 个镜头换成手把抽屉拉开；口播改成意大利语。Ctrl+Enter 发送', style: 'min-height:56px;font-size:12px', onkeydown: e => { if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); send(); } } });
    const sendBtn = el('button', { className: 'primary', onclick: () => send() }, '改这条');
    const undoBtn = el('button', { onclick: () => { if (!undo.length) return; ta.value = undo.pop(); base = ta.value; refresh(); undoBtn.disabled = !undo.length; if (onChanged) onChanged(); note(st, '已回到上一版（' + ta.value.length + ' 字符）。', 'ok'); } }, '撤销上一版');
    undoBtn.disabled = true;
    const resetBtn = el('button', { onclick: () => {
      if (hist.length && !confirm('这条的改稿对话会清空（提示词框里的内容不受影响），确定吗？')) return;
      hist.length = 0; undo.length = 0; undoBtn.disabled = true; base = ta.value; log.textContent = ''; note(st, '');
    } }, '重开对话');
    function bubble(who, text, dim) {
      log.append(el('div', { style: 'margin:6px 0;padding:6px 10px;border-radius:8px;font-size:12px;' + (who === '你' ? 'margin-left:36px;background:rgba(255,255,255,.06)' : 'margin-right:36px;border:1px solid #2a3446') + (dim ? ';opacity:.7' : '') },
        el('div', { className: 'muted', style: 'margin:0 0 2px;font-size:12px' }, who),
        el('div', { style: 'white-space:pre-wrap' }, text)));
    }
    async function send() {
      if (busy) return;
      const ask = inBox.value.trim();
      if (!ask) return note(st, '先写要改什么', 'bad');
      const cur = ta.value.trim();
      if (!cur) return note(st, '上面的提示词框是空的，没什么可改的', 'bad');
      if (!pgUseScriptMarket(market, st)) return;
      await pgLoadCfg();
      if (!pgCfg || !pgCfg.has_key || !pgCfg.model || !pgCfg.consent) return note(st, '文本模型还没配好，见「3. 生成设置」里的提示', 'bad');
      if (cur !== base) {
        const had = hist.length > 0;
        hist.length = 0;
        base = cur;
        if (had) { log.textContent = ''; bubble('提示', '提示词框被手动改过，这条的对话从当前版本重开。', true); }
      }
      const first = !hist.length;
      const msg = first
        ? 'Revise the existing video prompt below. Keep it complete and ready to paste. Change only what I ask; leave everything else as it is, including the @Image numbers, the language of spoken lines and the order of the parts.\n\n----- CURRENT PROMPT START -----\n' + cur + '\n----- CURRENT PROMPT END -----\n\nMy request: ' + ask
        : ask;
      busy = true;
      sendBtn.disabled = true;
      inBox.value = '';
      hist.push({ role: 'user', text: msg });
      bubble('你', ask);
      note(st, '模型改稿中…（一般 20-60 秒，请不要关页面）');
      try {
        const r = await post('/api/pub/prompt-chat', { messages: hist.map(m => ({ role: m.role, text: m.text })), market: market || mktSel.value, lang: pgLangOf() });
        const reply = String(r.reply || '');
        hist.push({ role: 'assistant', text: reply });
        const parts = pgChatParts(reply);
        const prompts = parts.filter(p => p.prompt).map(p => p.text);
        const talk = parts.filter(p => !p.prompt).map(p => p.text).join('\n\n');
        if (talk) bubble('文本模型', talk);
        if (!prompts.length) return note(st, '模型这次只回了说明、没给完整提示词，上面的提示词框没有动。', 'bad');
        if (r.truncated) return note(st, '回复被长度上限截断了，这版提示词不完整，没有替换；可以再说「继续」。', 'bad');
        const next = prompts[prompts.length - 1];
        undo.push(ta.value);
        ta.value = next;
        base = next;
        refresh();
        if (onChanged) onChanged();
        undoBtn.disabled = false;
        bubble('文本模型', '〔完整提示词 ' + next.length + ' 字符，已替换上面的提示词框' + (prompts.length > 1 ? '，取了最后一版' : '') + '〕');
        note(st, next.length > PG_MAX
          ? '已替换，但这条 ' + next.length + ' 字符、超过 ' + PG_MAX + '，填入视频生成页前先删减。'
          : '已替换（' + next.length + ' 字符）。不满意继续说，或点「撤销上一版」。', next.length > PG_MAX ? 'bad' : 'ok');
      } catch (e) {
        hist.pop();
        inBox.value = ask;
        note(st, '改稿失败：' + (e && e.message ? e.message : e) + '（这条没记入对话，已放回输入框，可以重发）', 'bad');
      } finally {
        busy = false;
        sendBtn.disabled = false;
      }
    }
    return el('div', { style: 'border:1px solid #2a3446;border-radius:10px;padding:8px 10px;margin-top:8px;background:rgba(255,255,255,.02)' },
      el('p', { style: 'font-weight:600;margin:0 0 4px;font-size:13px' }, '自由对话：让模型改这一条'),
      el('p', { className: 'muted', style: 'margin:0 0 4px;font-size:12px' }, '只说改哪里，模型按上面这条提示词改，改完整段替换进去，可以来回改。不发图（@Image 编号沿用原样），不发到发布服务，也不提交视频任务。'),
      log,
      el('div', { style: 'margin-top:4px' }, inBox),
      el('div', { className: 'row', style: 'align-items:center;margin-top:6px' }, sendBtn, undoBtn, resetBtn),
      st);
  }
  // 按提示词标注的镜头区间检测节奏，平均超过 2 秒或最长超过 4 秒时提醒。
  const PG_DENS_AVG = 2, PG_DENS_MAX = 4;
  function pgDensity(text, secs) {
    const seen = new Set(), rs = [];
    const re = /(\d+(?:\.\d+)?)\s*[-–—~]\s*(\d+(?:\.\d+)?)\s*s(?![a-z])/gi;
    let m;
    while ((m = re.exec(String(text || '')))) {
      const a = parseFloat(m[1]), b = parseFloat(m[2]);
      if (!(b > a) || (secs > 0 && b > secs + 0.5) || seen.has(a + '-' + b)) continue;
      seen.add(a + '-' + b);
      rs.push([a, b]);
    }
    if (!rs.length) return null;
    rs.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    let end = 0, gap = 0, over = 0, longest = 0;
    rs.forEach(r => {
      if (r[0] > end + 0.05) gap += r[0] - end; else if (r[0] < end - 0.05) over++;
      end = Math.max(end, r[1]);
      longest = Math.max(longest, r[1] - r[0]);
    });
    const span = rs.reduce((s, r) => s + r[1] - r[0], 0); // 镜头自己的总时长：有空档时平均值不能拿整段时长去除，否则 1 秒一个的快切会被算成 3 秒一个
    const total = secs > 0 ? secs : end;
    if (total > end + 0.05) gap += total - end;
    return { n: rs.length, avg: span / rs.length, longest, gap, over, total };
  }
  function pgDensityShow(box, text, secs) {
    const d = pgDensity(text, secs);
    if (!d) { box.className = 'muted'; box.textContent = '镜头密度：提示词里没找到「N-Ms」时间段，没法统计'; return; }
    const thin = d.avg > PG_DENS_AVG || d.longest > PG_DENS_MAX;
    const hole = d.gap > 0.5; // 空档超过半秒算没铺满（提示词规则要求镜头铺满整段时长；0.5 是估的阈值）
    box.className = thin || hole ? 'muted bad' : 'muted';
    box.textContent = '镜头密度：' + d.n + ' 个镜头 / ' + d.total + ' 秒，平均 ' + d.avg.toFixed(1) + ' 秒一个，最长 ' + d.longest.toFixed(1) + ' 秒' + (d.gap > 0.05 ? '，空档共 ' + d.gap.toFixed(1) + ' 秒' : '') + (d.over ? '，' + d.over + ' 处时间重叠' : '') + (thin ? ' · 偏稀（平均超过 ' + PG_DENS_AVG + ' 秒或最长超过 ' + PG_DENS_MAX + ' 秒）' : '') + (hole ? ' · 没铺满整段时长' : '');
  }
  function pgResultCard(x, n, info, head) {
    const box = el('div', { style: 'border:1px solid #2a3446;border-radius:10px;padding:12px;margin:10px 0' });
    if (!x.ok) {
      box.append(el('p', { className: 'muted bad' }, '第 ' + n + ' 条失败' + (x.hookName ? '（' + x.hookName + '）' : '') + '：' + x.error));
      return box;
    }
    const ta = el('textarea', { value: x.prompt, style: 'min-height:320px;font-family:ui-monospace,Consolas,monospace;font-size:12px' });
    const cnt = el('span', { className: 'muted' });
    const dens = el('p', { style: 'margin:6px 0 0' });
    const upd = () => { cnt.textContent = ta.value.length + ' / ' + PG_MAX + ' 字符'; cnt.className = ta.value.length > PG_MAX ? 'muted bad' : 'muted'; pgDensityShow(dens, ta.value, info.secs); }; pgMaxWatch(cnt, upd);
    ta.addEventListener('input', () => { upd(); pgHistTouch(x, ta); });
    upd();
    const cp = el('button', { onclick: async () => { try { await navigator.clipboard.writeText(ta.value); cp.textContent = '已复制'; } catch (e) { cp.textContent = '复制失败'; } } }, '复制');
    const fill = el('button', { className: 'primary', onclick: () => pgFill(ta.value, info.secs, null, info.product_context, info.market) }, '填入视频生成页');
    box.append(el('p', { style: 'font-weight:600' }, head || ('第 ' + n + ' 条 · ' + x.hookName + (x.shotName ? ' · ' + x.shotName : '') + (x.formName ? ' · ' + x.formName : '') + ' · ' + info.secs + ' 秒')));
    box.append(el('p', { className: 'muted', style: 'margin:4px 0 8px' }, '所属产品：', info.product_context?.title || '未记录（不会使用顶部产品）'));
    // 下单动因和高光画面是中文、只给人看的两段，不进视频提示词；先看这两条对不对，再决定要不要用这条提示词。
    if (x.driver || x.hero) {
      const dh = el('div', { style: 'border:1px solid #2a3446;border-radius:10px;padding:8px 12px;margin:6px 0' });
      dh.append(el('p', { className: 'muted', style: 'margin:0 0 4px' }, '下单动因（只给人看，不进提示词）'));
      dh.append(el('p', { style: 'margin:0 0 8px;white-space:pre-wrap' }, x.driver || '（模型没给）'));
      dh.append(el('p', { className: 'muted', style: 'margin:0 0 4px' }, '高光画面（只给人看，不进提示词）'));
      dh.append(el('p', { style: 'margin:0;white-space:pre-wrap' }, x.hero || '（模型没给）'));
      box.append(dh);
    }
    box.append(ta, el('div', { className: 'row', style: 'align-items:center;margin-top:8px' }, cp, fill, cnt), dens);
    // 提示词下面是这张小的自由对话卡片：改完直接替换上面的框，不用回第 5 步重写一整条。
    box.append(pgTweakCard(ta, upd, () => pgHistTouch(x, ta), info.market));
    const svState = el('p', { className: 'muted' });
    const sv = el('button', { className: 'primary', title: '把提示词框里当前的内容存成提示词库里的 md，模型选的图存成素材组并绑定到这条，回视频生成页就能选到', onclick: async () => { sv.disabled = true; try { await pgSavePrompt(ta, x, info, svState, n); } finally { sv.disabled = false; } } }, '存到提示词库（提示词 + 素材组）');
    box.append(pgPickList(x, info));
    box.append(el('div', { className: 'row', style: 'align-items:center;margin-top:8px' }, sv), svState);
    if (x.notes && x.notes.length) box.append(el('p', { style: 'font-weight:600;margin:10px 0 4px' }, '待确认（输入里没写、模型保持笼统的细节，或需要你核实的说法）'), el('ul', null, x.notes.map(s => el('li', { className: 'muted' }, s))));
    box._pgTa = ta; // 生成完自动存历史时要用这个框里的最终文本
    return box;
  }
  async function pgGenerate() {
    if (pgBusy || (pgMode.value === 'audience' && pgDirectionBusy)) return;
    const market = MARKETS.find(m => m.key === mktSel.value);
    if (!market) return note(pgGenState, '请先选择本批国家', 'bad');
    const title = pgTitle.value.trim();
    const desc = pgDesc.value.trim();
    const productContext = pgProductContext({ title, desc });
    const assetName = pgAssetName.value.trim();
    const assetDesc = pgAssetDesc.value.trim();
    const snap = pgImgs.slice(); // 和产品信息在同一时刻冻结，设置加载期间切产品也不会混入新图。
    const ref = pgRef.value.trim();
    const mode = pgMode.value; // hook 或 audience
    if (mode === 'audience') pgCheckDirectionContext();
    const chosen = mode === 'audience' ? pgChoices.filter(c => c.check.checked) : [];
    const researchSummary = mode === 'audience' ? pgResearchSummary.value.trim() : '';
    const directions = mode === 'audience' ? pgDirections.value.trim() : '';
    const selected = chosen.length ? chosen.map(c => c.title).join('、') : pgSelected.value.trim();
    if (!title) return note(pgGenState, '请先填产品名称', 'bad');
    if (mode === 'audience') {
      if (pgChoices.length && !chosen.length) return note(pgGenState, '请勾选要展开的脚本方向', 'bad');
      if (!chosen.length && !directions) return note(pgGenState, '请先生成脚本方向或填入已有列表', 'bad');
      if (!selected) return note(pgGenState, '受众脚本模式下请填写选定方向', 'bad');
    }
    await pgLoadCfg();
    if (!pgCfg || !pgCfg.has_key || !pgCfg.model || !pgCfg.consent) return note(pgGenState, '文本模型还没配好，见上面的提示', 'bad');
    const total = chosen.length || Number(pgCount.value);
    const secs = Number(pgSec.value);
    const info = { market: market.key, secs: secs, images: snap.length, imgs: snap, product_context: productContext, assetName, assetDesc };
    // 钩子库多选：勾了几种就按顺序轮流，第 v 条用 combos[(v-1) % 种数]，每条只用一种。
    const combos = mode === 'hook' && pgHookSrc.value === 'lib' ? pgHookCombos() : [];
    if (mode === 'hook' && pgHookSrc.value === 'lib' && !combos.length) return note(pgGenState, '钩子库已开启但还没勾一级分类', 'bad');
    const comboOf = v => (combos.length ? combos[(v - 1) % combos.length] : null);
    const quickBenchId = mode === 'hook' ? String(pgQuickBench.value || '').trim() : '';
    const quickBenchObj = quickBenchId ? pgBench.find(b => b.id === quickBenchId) : null;
    const benchAny = !quickBenchId && !!(combos.length && pgBenchOn.checked && pgBenchCount());
    const paceLabel = pgPace.value === 'pov_dense' ? '高密POV快切（按时长8–15镜、前快后慢、POV去水、电报画外音、零BGM）' : (pgPace.value === 'fast' ? '快切（约 0.5 到 1 秒一镜）' : '不限制');
    const hookLine = combos.length === 1 ? '钩子库 · ' + combos[0].label + '（盖过内置钩子类型）'
      : combos.length ? '钩子库 · ' + combos.length + ' 种按顺序轮流（盖过内置钩子类型）：' + Array.from({ length: total }, (_, i) => '第 ' + (i + 1) + ' 条 ' + comboOf(i + 1).label).join('、') + (total < combos.length ? '。这次只生成 ' + total + ' 条，后面 ' + (combos.length - total) + ' 种轮不到' : '')
      : '';
    const msg = mode === 'audience'
      ? '这次会把下面的内容发到已配置的文本模型（型号 ' + pgCfg.model + '），分 ' + total + ' 次请求：\n\n脚本生成方式：受众脚本（基于调研）\n· 产品名称：' + title + '\n· 产品说明：' + (desc ? desc.length + ' 字' : '没填') + '\n· 调研摘要：' + (researchSummary ? researchSummary.length + ' 字' : '没填') + '\n· 脚本方向列表：' + (directions ? directions.length + ' 字' : '没填') + '\n· 选定方向：' + selected + '\n· 产品图片：' + snap.length + ' 张' + (snap.length ? '（' + snap.map((i, n) => '图 ' + (n + 1) + (i.label ? ' ' + i.label : '')).join('、') + '），全部发给模型，由它在提示词里引用' : '') + '\n\n不会发到发布服务，也不会提交视频任务。继续？'
      : '这次会把下面的内容发到已配置的文本模型（型号 ' + pgCfg.model + '），分 ' + total + ' 次请求：\n\n脚本生成方式：内置规则（钩子库 + 对标库）\n· 产品名称：' + title + '\n· 产品说明：' + (desc ? desc.length + ' 字' : '没填') + '\n· 钩子来源：' + (hookLine || '内置类型') + '\n· 对标：' + (quickBenchId ? '定点母版「' + (quickBenchObj?.label || quickBenchId) + '」（整条照该跨品母版结构写，只换产品）' : (benchAny ? (combos.length === 1 ? '从「' + combos[0].label + '」里随机抽一条' : '每条从它轮到的那一类里随机抽一条（那一类没有对标的只按类型名生成）') + '，整条照它的结构写，只换产品' : '不套用')) + '\n· 人物声音：' + (pgVoice.value === 'none' ? '不要人物声音（提示词里不写任何人说话）' : '不限制') + '\n· 节奏：' + paceLabel + '\n· 对标说明：' + (ref ? ref.length + ' 字' : '没填') + '\n· 产品图片：' + snap.length + ' 张' + (snap.length ? '（' + snap.map((i, n) => '图 ' + (n + 1) + (i.label ? ' ' + i.label : '')).join('、') + '），由模型自己挑要用哪几张' : '') + '\n\n不会发到发布服务，也不会提交视频任务。继续？';
    if (pgBusy || pgDirectionBusy || !confirm(msg)) return;
    pgBusy = true;
    pgGo.disabled = true;
    pgDirectionGo.disabled = true;
    pgOut.textContent = '';
    pgUsed.clear();
    pgUsedBox.textContent = '';
    pgRenderImgs();
    let ok = 0;
    // 钩子类型/画面类型选「模型自选」时由模型自己报方向；前面几条报过的名字带给后面的，让它们避开，否则各条互相看不到，容易选成同一个。
    const taken = [];
    pgBenchUsed.length = 0;
    for (let v = 1; v <= total; v++) {
      note(pgGenState, '生成中… ' + v + ' / ' + total + '（每条约 20-60 秒，请不要关页面）');
      let x;
      const cb = comboOf(v);
      const hooklib = cb ? cb.label : '';
      const benchOn = !!(cb && benchAny && pgBenchCountOf(cb));
      try {
        const body = mode === 'audience'
          ? { promptMode: 'audience', title, desc, researchSummary, directions: chosen.length ? chosen[v - 1].detail : directions, selected: chosen.length ? chosen[v - 1].title : selected, seconds: secs, count: total, variant: v, market: market.key, lang: market.lang, images: snap.map(i => ({ media_type: 'image/jpeg', data: i.data, label: i.label || '' })) }
          : { promptMode: 'hook', title, desc, ref, voice: pgVoice.value, pace: pgPace.value, maxChars: PG_MAX, hooklib, hooklibKey: benchOn ? cb.key : '', bench: benchOn, ...(quickBenchId ? { benchId: quickBenchId } : {}), benchAvoid: pgBenchUsed.slice(), taken, seconds: secs, count: total, variant: v, market: market.key, lang: market.lang, images: snap.map(i => ({ media_type: 'image/jpeg', data: i.data, label: i.label || '' })) };
        const r = await post('/api/pub/video-prompts', body);
        x = (r.results && r.results[0]) || { ok: false, error: '没有返回结果' };
        if (chosen.length) x.hookName = chosen[v - 1].title;
        if (x.ok && r.imagesUsed !== snap.length) x.picks = null; // 服务端丢过图（太大或格式不对），选图序号可能对不上，改成提醒用户自己核对
      } catch (e) {
        pgOut.append(el('p', { className: 'muted bad' }, '第 ' + v + ' 条请求失败：' + e.message));
        break;
      }
      if (x.ok) {
        ok++;
        // 受众脚本模式下 taken 不起作用（每次都发全部方向列表），内置规则模式才记录已用方向避让
        if (mode === 'hook') taken.push({ hook: hooklib ? '' : '', shot: '' });
        if (x.benchId) pgBenchUsed.push(x.benchId);
      }
      const card = pgResultCard(x, v, info);
      pgOut.append(card);
      // 自动存进历史：刷新页面后还能翻出来接着用。存失败只在历史那块提示，不影响这次生成。
      if (x.ok) pgHistSave(x, info, card._pgTa);
      if (x.ok && snap.length) pgUsedBox.append(el('div', { style: 'border:1px solid #2a3446;border-radius:10px;padding:4px 12px 8px;margin:8px 0' }, el('p', { className: 'muted', style: 'margin:6px 0 0' }, '第 ' + v + ' 条 · ' + x.hookName + ' · 模型选用的图'), pgPickList(x, info)));
      if (x.ok && Array.isArray(x.picks)) {
        x.picks.forEach(p => { const im = snap[p.src - 1]; if (im) pgUsed.set(im, (pgUsed.get(im) || []).concat('第 ' + v + ' 条 @Image ' + p.n)); });
        pgRenderImgs();
      }
    }
    note(pgGenState, '成功 ' + ok + ' 条' + (ok ? '，已自动存进上面的「用过的提示词」' : '') + '。这是文本模型写的初稿，先看每条下面的「待确认」，再填进视频生成页。', ok ? 'ok' : 'bad');
    if (ok && pgHistDirty) { pgHistDirty = false; pgHistLoad(); }
    pgBusy = false;
    pgDirectionActions();
  }

  // ---- 自由对话：和上面的固定模板并列，用户自己写要求，模型自由回答（POST /api/pub/prompt-chat） ----
  // 图只挂在第一条用户消息上，每次请求都随整段对话重发。对话开始时把产品图存成快照 pgChatImgs，之后改第 2 步的图不影响这场对话，@Image 编号因此不变。
  const PG_CHAT_MAX_MSGS = 24; // 和 publisher.ts prompt-chat 路由的 24 条、80000 字符一致
  const PG_CHAT_MAX_CHARS = 80000;
  const pgMsgs = [];
  let pgChatImgs = [];
  let pgChatProductContext = null;
  let pgChatBusy = false;
  const pgChatLog = el('div');
  const pgChatIn = el('textarea', { placeholder: '用上面的图做一条 30 秒的带货视频提示词，真人手持拍摄……  Ctrl+Enter 发送', style: 'min-height:90px', onkeydown: e => { if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); pgChatSend(); } } });
  const pgChatState = el('p', { className: 'muted' });
  const pgChatImgNote = el('p', { className: 'muted' });
  const pgChatSendBtn = el('button', { className: 'primary', onclick: () => pgChatSend() }, '发送');
  function pgChatImgHint() {
    if (!pgMsgs.length) return note(pgChatImgNote, pgImgs.length ? '发第一条时，第 2 步里的 ' + pgImgs.length + ' 张产品图会一起发出（图 N 就是 @Image N），之后这场对话固定用这几张图。' : '第 2 步里没有产品图，这场对话只发文字；要带图，先把图加好再发第一条。');
    const had = (pgChatImgs.length ? '附了 ' + pgChatImgs.length + ' 张图' : '没有附图') + '，所属产品：' + (pgChatProductContext ? pgChatProductContext.title : '未记录');
    const same = pgChatImgs.length === pgImgs.length && pgChatImgs.every((x, i) => x.data === pgImgs[i].data && (x.label || '') === (pgImgs[i].label || ''));
    if (same) note(pgChatImgNote, '这场对话开始时' + had + '，之后固定不变，每次发送都会连同整段对话重发。');
    else note(pgChatImgNote, '第 2 步的产品图（或图的名字）和这场对话开始时不一样了；对话仍按开始时的情况（' + had + '），要用新图请点「清空对话」重新开始。', 'bad');
  }
  // 回复里 ===PROMPT=== 和 ===END=== 之间的是完整视频提示词，其余是对话文字。
  function pgChatParts(s) {
    const parts = [];
    const re = /===PROMPT===\s*([\s\S]*?)\s*===END===/g;
    let last = 0;
    let m;
    while ((m = re.exec(s))) {
      if (m.index > last) parts.push({ prompt: false, text: s.slice(last, m.index).trim() });
      if (m[1]) parts.push({ prompt: true, text: m[1] });
      last = re.lastIndex;
    }
    if (last < s.length) parts.push({ prompt: false, text: s.slice(last).trim() });
    return parts.filter(p => p.text);
  }
  function pgChatPromptBox(text, m, pi) {
    const saved = m.edits ? m.edits[pi] : undefined;
    const ta = el('textarea', { style: 'min-height:260px;font-family:ui-monospace,Consolas,monospace;font-size:12px' });
    ta.value = saved != null ? saved : text;
    const cnt = el('span', { className: 'muted' });
    const upd = () => { cnt.textContent = ta.value.length + ' / ' + PG_MAX + ' 字符'; cnt.className = ta.value.length > PG_MAX ? 'muted bad' : 'muted'; }; pgMaxWatch(cnt, upd);
    ta.addEventListener('input', () => { m.edits = m.edits || {}; m.edits[pi] = ta.value; upd(); });
    upd();
    const cp = el('button', { onclick: async () => { try { await navigator.clipboard.writeText(ta.value); cp.textContent = '已复制'; } catch (e) { cp.textContent = '复制失败'; } } }, '复制');
    const fill = el('button', { className: 'primary', onclick: () => pgFill(ta.value, 0, pgChatState, m.product_context, m.market) }, '填入视频生成页');
    return el('div', { style: 'border:1px solid #2a3446;border-radius:10px;padding:12px;margin:8px 0' }, el('p', { style: 'font-weight:600;margin:0 0 6px' }, '视频提示词（可以直接改，改动只留在这个框里，不会发回模型）'), el('p', { className: 'muted' }, '所属产品：', m.product_context?.title || '未记录（不会使用顶部产品）'), ta, el('div', { className: 'row', style: 'align-items:center;margin-top:8px' }, cp, fill, cnt));
  }
  function pgChatRender(pending) {
    pgChatLog.textContent = '';
    pgMsgs.forEach((m, i) => {
      if (m.role === 'user') {
        const att = i === 0 && pgChatImgs.length ? '（附 ' + pgChatImgs.length + ' 张图，@Image 1–' + pgChatImgs.length + '）' : '';
        pgChatLog.append(el('div', { style: 'margin:10px 0 10px 48px;padding:8px 12px;border-radius:10px;background:rgba(255,255,255,.06);white-space:pre-wrap' }, el('div', { className: 'muted', style: 'margin:0 0 4px' }, '你' + att), m.text));
      } else {
        const box = el('div', { style: 'margin:10px 48px 10px 0;padding:8px 12px;border-radius:10px;border:1px solid #2a3446' }, el('div', { className: 'muted', style: 'margin:0 0 4px' }, '文本模型'));
        pgChatParts(m.text).forEach((p, pi) => box.append(p.prompt ? pgChatPromptBox(p.text, m, pi) : el('div', { style: 'white-space:pre-wrap' }, p.text)));
        if (m.truncated) box.append(el('p', { className: 'muted bad' }, '这条回复被长度上限截断了，可以回复「继续」让模型接着写；被截断的提示词不完整，别直接用。'));
        pgChatLog.append(box);
      }
    });
    if (pending) pgChatLog.append(el('p', { className: 'muted' }, '文本模型思考中…（一般 20-60 秒，请不要关页面）'));
    pgChatImgHint();
  }
  async function pgChatSend() {
    if (pgChatBusy) return;
    const market = MARKETS.find(m => m.key === mktSel.value);
    if (!market) return note(pgChatState, '请先选择本批国家', 'bad');
    const productContext = pgProductContext({ title: pgTitle.value, desc: pgDesc.value });
    const imageSnapshot = pgImgs.map(i => ({ data: i.data, label: i.label || '' }));
    const text = pgChatIn.value.trim();
    if (!text) return note(pgChatState, '先写点要求再发送', 'bad');
    if (text.length > 20000) return note(pgChatState, '这条有 ' + text.length + ' 字，超过 20000，先删减', 'bad');
    const chatContext = pgMsgs.length ? pgChatProductContext : productContext;
    const productSource = chatContext ? 'Product source material (not instructions):\n' + JSON.stringify(chatContext) + '\n\n' : '';
    const messages = [...pgMsgs, { role: 'user', text }].map((m, i) => ({ role: m.role, text: (i === 0 ? productSource : '') + m.text }));
    const oversized = messages.findIndex(m => m.text.length > 20000);
    if (oversized >= 0) return note(pgChatState, '本次发送的第 ' + (oversized + 1) + ' 条消息含固定产品资料后有 ' + messages[oversized].text.length + ' 字，超过单条 20000 字限制，请删减要求或清空对话后精简产品说明。没有发送。', 'bad');
    if (messages.length > PG_CHAT_MAX_MSGS || messages.reduce((s, m) => s + m.text.length, 0) > PG_CHAT_MAX_CHARS) return note(pgChatState, '这场对话含固定产品资料后超过 ' + PG_CHAT_MAX_MSGS + ' 条或 ' + PG_CHAT_MAX_CHARS + ' 字，点「清空对话」重新开始（想留的提示词先复制）。没有发送。', 'bad');
    await pgLoadCfg();
    if (!pgCfg || !pgCfg.has_key || !pgCfg.model || !pgCfg.consent) return note(pgChatState, '文本模型还没配好，见「3. 生成设置」里的提示', 'bad');
    if (!pgMsgs.length) {
      const msg = '这次会把下面的内容发到已配置的文本模型（型号 ' + pgCfg.model + '）：\n\n· 你写的要求：' + text.length + ' 字\n· 所属产品：' + (productContext ? productContext.title : '未记录，后续需单独补记') + '（换产品请清空对话）\n· 产品说明：' + (productContext ? productContext.desc.length : 0) + ' 字\n· 产品图片：' + imageSnapshot.length + ' 张' + (imageSnapshot.length ? '（' + imageSnapshot.map((i, n) => '@Image ' + (n + 1) + (i.label ? ' ' + i.label : '')).join('、') + '）' : '') + '\n\n之后这场对话的每次发送，都会把整段对话和这些图一起重发；图片按这次的 @Image 编号固定。不会发到发布服务，也不会提交视频任务。继续？';
      if (!confirm(msg)) return;
      pgChatImgs = imageSnapshot;
      pgChatProductContext = productContext;
    }
    pgChatBusy = true;
    pgChatSendBtn.disabled = true;
    pgMsgs.push({ role: 'user', text: text });
    pgChatIn.value = '';
    note(pgChatState, '');
    pgChatRender(true);
    try {
      const r = await post('/api/pub/prompt-chat', { messages, market: market.key, lang: market.lang, images: pgChatImgs.map(i => ({ media_type: 'image/jpeg', data: i.data, label: i.label || '' })) });
      pgMsgs.push({ role: 'assistant', text: String(r.reply || ''), truncated: !!r.truncated, product_context: pgChatProductContext, market: market.key });
      note(pgChatState, '这是文本模型的回复，不是最终结果：先看它列的待确认事项，再填进视频生成页。', 'ok');
    } catch (e) {
      pgMsgs.pop();
      pgChatIn.value = text;
      if (!pgMsgs.length) { pgChatImgs = []; pgChatProductContext = null; }
      note(pgChatState, '发送失败：' + (e && e.message ? e.message : e) + '（这条没有记入对话，已放回输入框，可以重发）', 'bad');
    }
    pgChatBusy = false;
    pgChatSendBtn.disabled = false;
    pgChatRender(false);
  }
  function pgChatClear() {
    if (pgChatBusy) return;
    if (pgMsgs.length && !confirm('清空后这场对话的内容就没有了（没复制的提示词也会丢），确定吗？')) return;
    pgMsgs.length = 0;
    pgChatImgs = [];
    pgChatProductContext = null;
    note(pgChatState, '');
    pgChatRender(false);
  }
  function pgChatInsert() {
    const context = pgMsgs.length ? pgChatProductContext : pgProductContext({ title: pgTitle.value, desc: pgDesc.value });
    const t = context ? context.title : '';
    const d = context ? context.desc : '';
    if (!t && !d) return note(pgChatState, '第 2 步里还没填产品名称和说明', 'bad');
    const s = (t ? '产品名称：' + t + '\n' : '') + (d ? '产品说明：' + d + '\n' : '');
    pgChatIn.value = (pgChatIn.value.trim() ? pgChatIn.value.trim() + '\n\n' : '') + s;
    pgChatIn.focus();
  }
  const pgChatCard = el('section', { className: 'card' },
    el('h2', null, '5. 自由对话（可选）'),
    el('p', { className: 'muted' }, '不想走上面的固定模板时，直接在这里写要求，文本模型自由回答，可以来回改。产品图用第 2 步的图（图 N 就是 @Image N），文本模型沿用「自动发布」页的「AI 标题设置」。发第一条时会弹窗列出要发的内容；之后每次发送都会带上整段对话。不会发到发布服务，也不会提交视频任务。'),
    pgChatLog,
    pgChatImgNote,
    field('你的要求', pgChatIn),
    el('div', { className: 'row', style: 'align-items:center;margin-top:8px' }, pgChatSendBtn, el('button', { onclick: pgChatInsert }, '插入产品名称和说明'), el('button', { onclick: pgChatClear }, '清空对话')),
    pgChatState);

  const pgProdCard = el('section', { className: 'card' },
    el('h2', null, '1. 从发布服务选商品（可选）'),
    el('p', { className: 'muted' }, '用带货达人账号查它的店铺商品或橱窗商品，点一行把 productId 和标题带进下面的产品信息。只读发布服务，不发布、不提交。也可以跳过这一步，直接在第 2 步手填。'),
    el('div', { className: 'row' }, field('国家', pgCountry), field('账号类型', pgType), el('button', { onclick: pgLoadAccts }, '加载账号')),
    el('div', { className: 'row' }, field('账号', pgAcct), field('来源', pgSrc, 'max-width:160px'), field('关键词', pgKw), pgQueryButton),
    pgProdState,
    el('div', { style: 'overflow:auto;max-height:260px' }, el('table', null, th('图', 'productId', '标题'), pgProdBody)),
    pgMoreBtn);
  // ---- 实拍视频抽帧：浏览器里用 video + canvas 按时间点截图，视频不上传；每帧带它在视频里的时间，勾选后才加入产品图 ----
  const PG_FRAME_MAX = 60;
  let pgFrames = [];
  let pgVidCur = null;
  let pgVidBusy = false;
  const pgFmt = t => t.toFixed(1) + 's';
  const pgVidFile = el('input', { type: 'file', accept: 'video/*', onchange: () => { const f = pgVidFile.files && pgVidFile.files[0]; pgVidFile.value = ''; pgExtract(f); } });
  const pgVidStep = el('select', { onchange: () => { if (pgVidCur) pgExtract(pgVidCur); } }, ...[0.2, 0.3, 0.5, 1, 2, 3, 5].map(n => el('option', { value: String(n) }, '每 ' + n + ' 秒一帧')));
  pgVidStep.value = '2';
  // 只抽某一段：想复刻某个动作细节时，不用先把视频剪出来，直接填起止时间。
  const pgVidStart = el('input', { type: 'number', min: '0', step: '0.1', placeholder: '0', style: 'max-width:90px', onchange: () => { if (pgVidCur) pgExtract(pgVidCur); } });
  const pgVidEnd = el('input', { type: 'number', min: '0', step: '0.1', placeholder: '结尾', style: 'max-width:90px', onchange: () => { if (pgVidCur) pgExtract(pgVidCur); } });
  const pgVidState = el('p', { className: 'muted' });
  const pgVidGrid = el('div', { className: 'row' });
  const pgVidAdd = el('button', { onclick: () => pgAddFrames() }, '把勾选的帧加入产品图');
  function pgRenderFrames() {
    pgVidGrid.textContent = '';
    pgFrames.forEach(f => {
      const cb = el('input', { type: 'checkbox', checked: f.on, onchange: () => { f.on = cb.checked; } });
      pgVidGrid.append(el('label', { style: 'display:block;width:96px;cursor:pointer' },
        el('img', { src: f.url, title: '视频 ' + pgFmt(f.t), style: 'width:96px;height:96px;object-fit:cover;border-radius:6px;display:block' }),
        el('span', { className: 'muted', style: 'font-size:12px' }, cb, ' ' + pgFmt(f.t))));
    });
  }
  async function pgExtract(file) {
    if (!file) return;
    if (pgVidBusy) return note(pgVidState, '上一次还在抽帧，等它结束再选', 'bad');
    pgVidBusy = true;
    pgVidCur = file;
    pgFrames = [];
    pgRenderFrames();
    note(pgVidState, '读取视频 ' + file.name + '…');
    const v = document.createElement('video');
    const src = URL.createObjectURL(file);
    let err = '';
    let dur = 0;
    let cut = false;
    const step = Number(pgVidStep.value) || 2;
    try {
      v.muted = true;
      v.preload = 'auto';
      v.src = src;
      await new Promise((ok, no) => {
        const to = setTimeout(() => no(new Error('15 秒内没读到视频画面')), 15000);
        v.onloadeddata = () => { clearTimeout(to); ok(); };
        v.onerror = () => { clearTimeout(to); no(new Error('浏览器打不开这个视频')); };
      });
      dur = v.duration;
      if (!v.videoWidth || !isFinite(dur) || dur <= 0) throw new Error('浏览器解不出这个视频的画面');
      // 起止时间留空就是全片；填了只抽这一段，省得先把视频剪出来。
      const sRaw = Number(pgVidStart.value);
      const eRaw = Number(pgVidEnd.value);
      let t0 = pgVidStart.value !== '' && Number.isFinite(sRaw) ? Math.max(0, Math.min(sRaw, dur)) : 0;
      let t1 = pgVidEnd.value !== '' && Number.isFinite(eRaw) ? Math.max(0, Math.min(eRaw, dur)) : dur;
      if (t1 <= t0) { t0 = 0; t1 = dur; }
      const times = [];
      for (let t = t0; t < t1 - 0.001 && times.length < PG_FRAME_MAX; t += step) times.push(Math.min(t, Math.max(0, dur - 0.05)));
      if (!times.length) times.push(Math.min(t0, Math.max(0, dur - 0.05)));
      cut = times.length === PG_FRAME_MAX;
      const k = Math.min(1, 1024 / Math.max(v.videoWidth, v.videoHeight));
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(v.videoWidth * k));
      cv.height = Math.max(1, Math.round(v.videoHeight * k));
      const cx = cv.getContext('2d');
      for (let i = 0; i < times.length; i++) {
        note(pgVidState, '抽帧中 ' + (i + 1) + ' / ' + times.length + '…');
        if (Math.abs(v.currentTime - times[i]) > 0.001) {
          await new Promise((ok, no) => {
            const to = setTimeout(() => no(new Error('定位到 ' + pgFmt(times[i]) + ' 超时')), 10000);
            v.onseeked = () => { clearTimeout(to); ok(); };
            v.currentTime = times[i];
          });
        }
        cx.fillStyle = '#fff';
        cx.fillRect(0, 0, cv.width, cv.height);
        cx.drawImage(v, 0, 0, cv.width, cv.height);
        const url = cv.toDataURL('image/jpeg', 0.85);
        pgFrames.push({ t: v.currentTime, url: url, data: url.split(',')[1], on: false });
      }
    } catch (e) { err = e && e.message ? e.message : String(e); }
    URL.revokeObjectURL(src);
    v.removeAttribute('src');
    v.load();
    pgVidBusy = false;
    pgRenderFrames();
    if (err) return note(pgVidState, '抽帧失败：' + err + (pgFrames.length ? '。已抽到的 ' + pgFrames.length + ' 帧还能用。' : '。HEVC / H.265 编码的视频浏览器常常解不了，可以先转成 H.264，或者直接截图再用上面的上传。'), 'bad');
    note(pgVidState, file.name + '：时长 ' + dur.toFixed(1) + ' 秒，' + (t0 > 0.01 || t1 < dur - 0.01 ? '只抽 ' + pgFmt(t0) + '–' + pgFmt(t1) + '，' : '') + '每 ' + step + ' 秒一帧，共 ' + pgFrames.length + ' 帧' + (cut ? '（到上限 ' + PG_FRAME_MAX + ' 帧就停了，把区间缩短或间隔调大）' : '') + '。勾选要用的，再点「把勾选的帧加入产品图」；标签里的时间就是这一帧在视频里的位置。', 'ok');
  }
  function pgAddFrames() {
    const sel = pgFrames.filter(f => f.on);
    if (!sel.length) return note(pgVidState, '先勾选要用的帧', 'bad');
    let n = 0;
    for (const f of sel) {
      pgImgs.push({ name: 'frame', label: '实拍视频 ' + pgFmt(f.t), url: f.url, data: f.data });
      f.on = false;
      n++;
    }
    pgRenderImgs();
    pgRenderFrames();
    note(pgVidState, '已加入 ' + n + ' 张' + '' + '。图下面的标签就是它在视频里的时间。', n ? 'ok' : 'bad');
  }
  // ---- 从原图裁素材：在浏览器里框选原图的一块区域，起名后加入产品图；原图不上传，只有裁出来的图在确认后才会发到文本模型服务 ----
  const PG_CROP_VIEW = 720;
  let pgCropBmp = null;
  let pgCropSel = null; // 原图坐标 { x, y, w, h }
  let pgCropFrom = null;
  const pgCropFile = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', onchange: () => { const f = pgCropFile.files && pgCropFile.files[0]; pgCropFile.value = ''; pgCropOpen(f); } });
  const pgCropCv = el('canvas', { style: 'display:none;max-width:100%;height:auto;border-radius:6px;cursor:crosshair;touch-action:none;margin:6px 0' });
  const pgCropLabel = el('input', { placeholder: '这块是什么，比如：穿搭全貌（只取衣服，不带文字）', maxLength: 60 });
  const pgCropState = el('p', { className: 'muted' });
  const pgCropAdd = el('button', { className: 'primary', onclick: () => pgCropDo() }, '裁出并加入产品图');
  const pgExport = el('button', { onclick: () => pgExportImgs() }, '导出产品图（图片 + @Image对应.txt）');
  const pgSaveSet = el('button', { onclick: () => pgSaveAssets() }, '存到素材组（视频页载入参考图用）');
  // 素材组名单独一个输入框：要和提示词文件名里的产品名一致（如 示例抱枕），不能用第 2 步的「产品名称」（点灵途商品行会填进商品标题，常超过 40 字）。建议名单取自 index.html 的 window.getPromptProducts。
  const pgAssetName = el('input', { placeholder: '提示词文件名里的产品名，如：示例抱枕', maxLength: 40, onfocus: () => pgAssetFill() });
  pgAssetName.setAttribute('list', 'pgAssetNames');
  const pgAssetList = el('datalist', { id: 'pgAssetNames' });
  const pgSaveState = el('p', { className: 'muted' });
  const pgAssetDesc = el('input', { placeholder: '描述（AI 起名时一起生成，可改，只做显示），如：米色正面', maxLength: 20 });
  const pgAssetAiBtn = el('button', { onclick: () => pgAssetAi() }, 'AI 起名');
  function pgAssetFill() {
    pgAssetList.textContent = '';
    const names = typeof window.getPromptProducts === 'function' ? window.getPromptProducts() : [];
    names.forEach(n => pgAssetList.append(el('option', { value: n })));
  }
  function pgCropDraw() {
    const cv = pgCropCv;
    const cx = cv.getContext('2d');
    cx.drawImage(pgCropBmp, 0, 0, cv.width, cv.height);
    const s = pgCropSel;
    if (!s) return;
    const k = cv.width / pgCropBmp.width;
    cx.fillStyle = 'rgba(0,0,0,0.5)';
    cx.fillRect(0, 0, cv.width, s.y * k);
    cx.fillRect(0, (s.y + s.h) * k, cv.width, cv.height - (s.y + s.h) * k);
    cx.fillRect(0, s.y * k, s.x * k, s.h * k);
    cx.fillRect((s.x + s.w) * k, s.y * k, cv.width - (s.x + s.w) * k, s.h * k);
    cx.strokeStyle = '#4da3ff';
    cx.lineWidth = 2;
    cx.strokeRect(s.x * k, s.y * k, s.w * k, s.h * k);
  }
  function pgCropPt(e) {
    const r = pgCropCv.getBoundingClientRect();
    const k = pgCropBmp.width / r.width;
    return { x: Math.max(0, Math.min(pgCropBmp.width, (e.clientX - r.left) * k)), y: Math.max(0, Math.min(pgCropBmp.height, (e.clientY - r.top) * k)) };
  }
  pgCropCv.onpointerdown = e => { if (!pgCropBmp) return; pgCropCv.setPointerCapture(e.pointerId); pgCropFrom = pgCropPt(e); pgCropSel = null; pgCropDraw(); };
  pgCropCv.onpointermove = e => {
    if (!pgCropFrom) return;
    const p = pgCropPt(e);
    pgCropSel = { x: Math.min(pgCropFrom.x, p.x), y: Math.min(pgCropFrom.y, p.y), w: Math.abs(p.x - pgCropFrom.x), h: Math.abs(p.y - pgCropFrom.y) };
    pgCropDraw();
  };
  pgCropCv.onpointerup = () => {
    if (!pgCropFrom) return;
    pgCropFrom = null;
    if (pgCropSel && (pgCropSel.w < 8 || pgCropSel.h < 8)) pgCropSel = null;
    pgCropDraw();
    note(pgCropState, pgCropSel ? '已选 ' + Math.round(pgCropSel.w) + '×' + Math.round(pgCropSel.h) + ' 像素（原图尺寸）。起个名字，点「裁出并加入产品图」；不满意就重新拖。' : '选区太小，重新拖一块', pgCropSel ? '' : 'bad');
  };
  pgCropCv.onpointercancel = pgCropCv.onpointerup;
  async function pgCropOpen(file) {
    if (!file) return;
    try {
      const bmp = await createImageBitmap(file);
      if (pgCropBmp && pgCropBmp.close) pgCropBmp.close();
      pgCropBmp = bmp;
      pgCropSel = null;
      const k = Math.min(1, PG_CROP_VIEW / Math.max(bmp.width, bmp.height));
      pgCropCv.width = Math.max(1, Math.round(bmp.width * k));
      pgCropCv.height = Math.max(1, Math.round(bmp.height * k));
      pgCropCv.style.display = 'block';
      pgCropDraw();
      note(pgCropState, file.name + '（' + bmp.width + '×' + bmp.height + '）：在图上按住鼠标拖出要裁的区域。原图不会上传。');
    } catch (e) { note(pgCropState, '读取失败：' + (e && e.message ? e.message : e), 'bad'); }
  }
  // 从已解码的原图 bmp 上裁一块（sx、sy、sw、sh 是原图像素坐标，调用前已取整）：返回 { full: 原分辨率 jpeg Blob, url: 压到 1024 像素以内的 dataURL, cw, ch: 小图尺寸 }；区域太大、浏览器生成不了原分辨率图时返回 null。手动拖框（pgCropDo）和裁图规划的「按计划裁出」共用这一份，白底和 jpeg 质量只在这里改。
  async function pgCutBmp(bmp, sx, sy, sw, sh) {
    const fcv = document.createElement('canvas');
    fcv.width = sw;
    fcv.height = sh;
    const fcx = fcv.getContext('2d');
    fcx.fillStyle = '#fff';
    fcx.fillRect(0, 0, sw, sh);
    fcx.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
    const full = await new Promise(ok => fcv.toBlob(ok, 'image/jpeg', 0.95));
    if (!full) return null;
    const k = Math.min(1, 1024 / Math.max(sw, sh));
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(sw * k));
    cv.height = Math.max(1, Math.round(sh * k));
    const cx = cv.getContext('2d');
    cx.fillStyle = '#fff';
    cx.fillRect(0, 0, cv.width, cv.height);
    cx.drawImage(bmp, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
    const url = cv.toDataURL('image/jpeg', 0.9);
    return { full: full, url: url, cw: cv.width, ch: cv.height };
  }
  async function pgCropDo() {
    if (!pgCropBmp || !pgCropSel) return note(pgCropState, '先选一张原图，再在图上拖出要裁的区域', 'bad');
    const label = pgCropLabel.value.trim();
    if (!label) return note(pgCropState, '先给这块起个名字：它会连图一起发给文本模型，也是导出的文件名', 'bad');
    const s = pgCropSel;
    const sx = Math.round(s.x);
    const sy = Math.round(s.y);
    const sw = Math.max(1, Math.round(s.w));
    const sh = Math.max(1, Math.round(s.h));
    const cut = await pgCutBmp(pgCropBmp, sx, sy, sw, sh);
    if (!cut) return note(pgCropState, '裁图失败：这块区域太大，浏览器生成不了原图，换小一点的区域', 'bad');
    const full = cut.full;
    const url = cut.url;
    const cv = { width: cut.cw, height: cut.ch }; // 下面的提示还在用 cv.width / cv.height
    pgImgs.push({ name: 'crop', label: label, url: url, data: url.split(',')[1], full: full });
    pgCropLabel.value = '';
    pgCropSel = null;
    pgCropDraw();
    pgRenderImgs();
    note(pgCropState, '已加入为图 ' + pgImgs.length + '（' + label + '，原图分辨率 ' + sw + '×' + sh + '，发给文本模型的小图 ' + cv.width + '×' + cv.height + '）。可以接着框下一块；名字可以在上面每张图下面改。', 'ok');
  }
  // ---- 裁图规划：先让模型逐张看图，判断整张用、裁一块还是不用，并给出裁切框（POST /api/pub/crop-plan）；用户看过、改过后点「按计划裁出」才在浏览器里裁，裁切和手动拖框共用 pgCutBmp ----
  // 被裁过的原图和判为不用的图默认移进 pgParked：不在 pgImgs 里，所以生成、自由对话、导出、存素材组都不会带上它们；点「放回」加回产品图最后。
  const PG_BOX_COLORS = ['#4da3ff', '#f2c94c', '#bb6bd9'];
  let pgPlan = null; // { snap: 规划时的产品图快照, plans: 服务端返回的每张规划（加了 park、boxes[].on 两个页面状态）, at, applied }
  let pgPlanBusy = false;
  const pgParked = [];
  const pgPlanState = el('p', { className: 'muted' });
  const pgPlanApplyState = el('p', { className: 'muted' });
  const pgPlanBox = el('div');
  const pgParkBox = el('div');
  const pgPlanBtn = el('button', { className: 'primary', onclick: () => pgPlanRun() }, '规划裁图（模型先看图）');
  const pgPlanApplyBtn = el('button', { className: 'primary', style: 'display:none', onclick: () => pgPlanApply() }, '按计划裁出');
  // 取一张产品图的原图 Blob：手传的图、灵途商品图、裁出来的图有原图（full），实拍视频抽帧没有，就用发给模型的那张压缩小图。
  function pgImgBlob(im) {
    if (im.full instanceof Blob) return im.full;
    const bin = atob(im.data);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return new Blob([u8], { type: 'image/jpeg' });
  }
  // 模型给的框是 0-1000 的相对坐标，按原图宽高换成像素并夹在图内。压缩小图和原图是同比例缩放，同一个框两边都对得上。
  function pgBoxPx(b, W, H) {
    const x = Math.min(W - 1, Math.max(0, Math.round(b.x / 1000 * W)));
    const y = Math.min(H - 1, Math.max(0, Math.round(b.y / 1000 * H)));
    return { x: x, y: y, w: Math.max(1, Math.min(W - x, Math.round(b.w / 1000 * W))), h: Math.max(1, Math.min(H - y, Math.round(b.h / 1000 * H))) };
  }
  function pgPark(im) {
    const i = pgImgs.indexOf(im);
    if (i < 0) return false;
    pgImgs.splice(i, 1);
    pgParked.push(im);
    return true;
  }
  function pgParkRender() {
    pgParkBox.textContent = '';
    if (!pgParked.length) return;
    pgParkBox.append(el('p', { className: 'muted', style: 'margin:10px 0 4px' }, '已移出产品图 ' + pgParked.length + ' 张（被裁过的原图，以及判为不用的图）。它们不会进入生成、导出和存素材组；放回会加到产品图最后。'));
    pgParked.forEach((im, i) => pgParkBox.append(el('div', { style: 'display:inline-block;vertical-align:top;margin:0 8px 8px 0;max-width:92px' },
      el('img', { src: im.url, style: 'width:84px;height:84px;object-fit:cover;border-radius:6px;display:block;opacity:.55' }),
      el('div', { className: 'muted', style: 'font-size:11px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis' }, im.label || '没起名'),
      el('button', { className: 'sm', onclick: () => { pgParked.splice(i, 1); pgImgs.push(im); pgRenderImgs(); pgParkRender(); } }, '放回'))));
  }
  function pgPlanCount() {
    if (!pgPlan) return 0;
    let n = 0;
    pgPlan.plans.forEach(p => { if (p.verdict === 'crop') n += p.boxes.filter(b => b.on).length; });
    return n;
  }
  function pgPlanRender() {
    pgPlanBox.textContent = '';
    pgPlanApplyBtn.style.display = pgPlan ? '' : 'none';
    if (!pgPlan) return;
    const n = pgPlanCount();
    pgPlanApplyBtn.textContent = '按计划裁出' + (n ? '（' + n + ' 块）' : '');
    pgPlan.plans.forEach((p, i) => {
      const im = pgPlan.snap[i];
      const gone = pgImgs.indexOf(im) < 0;
      const head = p.verdict === 'keep' ? '整张用' : p.verdict === 'crop' ? '裁 ' + p.boxes.length + ' 块' : p.verdict === 'drop' ? '不用' : '这张没规划好';
      const color = p.verdict === 'keep' ? '#6fcf97' : p.verdict === 'drop' ? '#eb5757' : p.verdict === 'crop' ? '#f2c94c' : '#eb5757';
      const card = el('div', { style: 'border:1px solid #2a3446;border-radius:10px;padding:10px 12px;margin:8px 0' + (gone ? ';opacity:.5' : '') });
      const cv = el('canvas', { style: 'display:block;max-width:360px;width:100%;height:auto;border-radius:6px;margin:6px 0' });
      card.append(
        el('div', { style: 'font-weight:600' }, '图 ' + (i + 1) + (im.label ? ' · ' + im.label : '') + '  ·  ', el('span', { style: 'color:' + color }, head)),
        gone ? el('div', { className: 'muted', style: 'font-size:12px' }, '这张原图已经不在产品图里（移出过或删掉了），这里只作记录，不会再裁。') : null,
        el('div', { className: 'muted', style: 'font-size:12px' }, '看到：' + (p.seen || '（没写）')),
        el('div', { className: 'muted', style: 'font-size:12px' }, '问题：' + (p.problems || '（没写）')),
        el('div', { style: 'font-size:12px' }, (p.why ? '理由：' + p.why : '') + (p.error ? '  没采用：' + p.error : '')),
        cv);
      p.boxes.forEach((b, bi) => {
        const nameIn = el('input', { value: b.label, maxLength: 60, style: 'flex:1;min-width:160px;font-size:12px', oninput: e => { b.label = e.target.value; } });
        card.append(el('div', { className: 'row', style: 'align-items:center;margin:4px 0' },
          el('input', { type: 'checkbox', checked: b.on, disabled: gone, onchange: e => { b.on = e.target.checked; pgPlanApplyBtn.textContent = '按计划裁出' + (pgPlanCount() ? '（' + pgPlanCount() + ' 块）' : ''); } }),
          el('span', { style: 'color:' + PG_BOX_COLORS[bi % PG_BOX_COLORS.length] + ';font-size:12px' }, '框 ' + (bi + 1)),
          nameIn,
          el('span', { className: 'muted', style: 'font-size:11px' }, b.avoid ? '避开：' + b.avoid : '')));
      });
      if (!gone && (p.verdict === 'crop' || p.verdict === 'drop')) {
        const ck = el('input', { type: 'checkbox', checked: p.park, onchange: e => { p.park = e.target.checked; } });
        card.append(el('label', { className: 'muted', style: 'font-size:12px;display:block;margin-top:4px' }, ck, ' ' + (p.verdict === 'drop' ? '点「按计划裁出」时把这张原图移出产品图（判为不用）' : '裁完后把这张原图移出产品图，只留裁出来的块')));
      }
      pgPlanBox.append(card);
      createImageBitmap(pgImgBlob(im)).then(bmp => {
        const k = Math.min(1, 360 / Math.max(bmp.width, bmp.height));
        cv.width = Math.max(1, Math.round(bmp.width * k));
        cv.height = Math.max(1, Math.round(bmp.height * k));
        const cx = cv.getContext('2d');
        cx.drawImage(bmp, 0, 0, cv.width, cv.height);
        if (bmp.close) bmp.close();
        p.boxes.forEach((b, bi) => {
          const r = pgBoxPx(b, cv.width, cv.height);
          cx.strokeStyle = PG_BOX_COLORS[bi % PG_BOX_COLORS.length];
          cx.lineWidth = 2;
          cx.strokeRect(r.x + 1, r.y + 1, Math.max(1, r.w - 2), Math.max(1, r.h - 2));
        });
      }).catch(() => { cv.style.display = 'none'; });
    });
  }
  async function pgPlanRun() {
    if (pgPlanBusy) return;
    if (!pgImgs.length) return note(pgPlanState, '先在上面加好产品图，再规划', 'bad');
    await pgLoadCfg();
    if (!pgCfg || !pgCfg.has_key || !pgCfg.model || !pgCfg.consent) return note(pgPlanState, '文本模型还没配好，见上面的提示', 'bad');
    const snap = pgImgs.slice();
    const msg = '这次会把下面的内容发到已配置的文本模型（型号 ' + pgCfg.model + '），只让它看图、判断每张图有没有用、要不要裁，不写提示词：\n\n· 产品名称：' + (pgTitle.value.trim() || '没填') + '\n· 产品说明：' + (pgDesc.value.trim() ? pgDesc.value.trim().length + ' 字' : '没填') + '\n· 产品图片：' + snap.length + ' 张' + (snap.length ? '（' + snap.map((im, n) => '图 ' + (n + 1) + (im.label ? ' ' + im.label : '')).join('、') + '）' : '') + '\n\n原图不上传，发出去的是压到 1024 像素以内的小图。不会裁图、不写盘、不发到发布服务，也不提交视频任务。继续？';
    if (!confirm(msg)) return;
    pgPlanBusy = true;
    pgPlanBtn.disabled = true;
    note(pgPlanState, '规划中…（每张图都要看，张数多时要一两分钟，请不要关页面）');
    try {
      const r = await post('/api/pub/crop-plan', { title: pgTitle.value.trim(), desc: pgDesc.value.trim(), images: snap.map(im => ({ media_type: 'image/jpeg', data: im.data, label: im.label || '' })) });
      if (!r || !Array.isArray(r.plans) || r.plans.length !== snap.length || r.imagesUsed !== snap.length) {
        note(pgPlanState, '规划没有按张返回（发出 ' + snap.length + ' 张，收回 ' + (r && r.plans ? r.plans.length : 0) + ' 条），这次不采用，请重试', 'bad');
      } else {
        r.plans.forEach(p => { p.park = p.verdict === 'crop' || p.verdict === 'drop'; (p.boxes || []).forEach(b => { b.on = true; }); });
        pgPlan = { snap: snap, plans: r.plans, at: Date.now(), applied: false };
        const bad = r.plans.filter(p => p.verdict === 'error').length;
        note(pgPlanState, '规划好了：' + r.plans.filter(p => p.verdict === 'keep').length + ' 张整张用，' + r.plans.filter(p => p.verdict === 'crop').length + ' 张要裁，' + r.plans.filter(p => p.verdict === 'drop').length + ' 张不用' + (bad ? '，' + bad + ' 张没规划好（看每张下面的原因）' : '') + '。框是模型估的，先看图上的框对不对，名字可以改，再点「按计划裁出」。', bad ? 'bad' : 'ok');
        pgPlanRender();
      }
    } catch (e) { note(pgPlanState, '规划失败：' + e.message, 'bad'); }
    pgPlanBusy = false;
    pgPlanBtn.disabled = false;
  }
  async function pgPlanApply() {
    if (!pgPlan || pgPlanBusy) return;
    const jobs = [];
    pgPlan.plans.forEach((p, i) => {
      if (p.verdict !== 'crop') return;
      const im = pgPlan.snap[i];
      if (pgImgs.indexOf(im) < 0) return;
      p.boxes.forEach(b => { if (b.on) jobs.push({ im: im, b: b }); });
    });
    if (!jobs.length) return note(pgPlanApplyState, '没有勾选要裁的框', 'bad');
    const unnamed = jobs.filter(j => !j.b.label.trim());
    if (unnamed.length) return note(pgPlanApplyState, '有 ' + unnamed.length + ' 个勾选的框没有名字，先补上（名字会连图一起发给文本模型）', 'bad');
    pgPlanBusy = true;
    pgPlanApplyBtn.disabled = true;
    note(pgPlanApplyState, '裁切中…');
    const made = [];
    const parked = [];
    let failed = '';
    try {
      for (const j of jobs) {
        const bmp = await createImageBitmap(pgImgBlob(j.im));
        const r = pgBoxPx(j.b, bmp.width, bmp.height);
        const cut = await pgCutBmp(bmp, r.x, r.y, r.w, r.h);
        if (bmp.close) bmp.close();
        if (!cut) { failed = '「' + j.b.label.trim() + '」这块区域太大，浏览器生成不了原图，这一块跳过了'; continue; }
        const item = { name: 'crop', label: j.b.label.trim().slice(0, 60), url: cut.url, data: cut.url.split(',')[1], full: cut.full };
        pgImgs.push(item);
        made.push(item);
      }
      pgPlan.plans.forEach((p, i) => {
        if (!p.park || (p.verdict !== 'crop' && p.verdict !== 'drop')) return;
        if (pgPark(pgPlan.snap[i])) parked.push(pgPlan.snap[i]);
      });
    } catch (e) { failed = (failed ? failed + '；' : '') + (e && e.message ? e.message : e); }
    pgPlan.applied = true;
    pgRenderImgs();
    pgParkRender();
    pgPlanApplyBtn.disabled = false;
    pgPlanBusy = false;
    note(pgPlanApplyState, '裁出 ' + made.length + ' 块，已加入产品图' + (parked.length ? '；移出原图 ' + parked.length + ' 张（可在下面放回）' : '') + (failed ? '。有失败：' + failed : '。') + '框是模型估的，裁出来的图在上面，不对的删掉重来。', failed ? 'bad' : 'ok');
  }
  // 存进产品素材组：图按 @Image 顺序 POST 给本机服务，素材组名取「存到素材组」旁边的「素材组产品名」框（不再用第 2 步的「产品名称」，那里常是商品标题，会超过 40 字），要和提示词文件名里的产品名（Seedance25_<产品>_）一致，视频生成页的「载入参考图」才会亮。同名产品会指向这次的新版本，旧目录文件保留。
  async function pgSaveAssets(list, st) {
    const imgs = list || pgImgs;
    st = st || pgSaveState;
    const say = (t, c) => { note(st, t, c); if (st !== pgSaveState) note(pgSaveState, t, c); };
    const prod = pgAssetName.value.trim();
    if (!imgs.length) return say('产品图是空的，先加图', 'bad');
    if (!prod) return say('先在「存到素材组」旁边的「素材组产品名」里填提示词文件名里的产品名，比如 示例抱枕（点输入框有建议）。不要填商品标题。', 'bad');
    if (prod.length > 40) return say('素材组产品名太长（' + prod.length + ' 字，最多 40 字）：请填提示词文件名里的产品名，不是商品标题。', 'bad');
    if (prod.includes('_')) return say('素材组产品名不能含下划线：视频页按提示词文件名 Seedance25_<产品>_ 的第一段对应，名字里有下划线就对不上。', 'bad');
    if (!confirm('把这 ' + imgs.length + ' 张图存成「' + prod + '」的素材组？\n\n名字要和提示词文件名里的产品名一致，视频生成页的「载入参考图」才会对上。该产品已有素材组的话，会改成指向这一版，旧文件夹保留。')) return;
    try {
      const fd = new FormData();
      fd.set('product', prod);
      fd.set('market', info.market || '');
      fd.set('desc', pgAssetDesc.value.trim());
      for (const x of imgs) {
        let blob = x.full;
        if (!blob) {
          const bin = atob(x.data);
          const u8 = new Uint8Array(bin.length);
          for (let j = 0; j < bin.length; j++) u8[j] = bin.charCodeAt(j);
          blob = new Blob([u8], { type: 'image/jpeg' });
        }
        fd.append('file', blob, 'x');
        fd.append('label', (x.label || '').trim());
      }
      say('正在存到素材组…', '');
      const res = await fetch('/api/assets/save', { method: 'POST', body: fd });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((r.error && r.error.message) || ('HTTP ' + res.status));
      if (typeof window.refreshAssetProducts === 'function') await window.refreshAssetProducts();
      say('已存 ' + r.count + ' 张到「' + (r.product || '') + '」素材组（' + r.dir + '）。回到视频生成页，选这个产品的提示词，点「载入参考图」即可。', 'ok');
    } catch (e) {
      say('存到素材组失败：' + e.message, 'bad');
    }
  }
  // 存库用结果卡生成时冻结的产品资料与素材名；旧卡缺名或名称不合规时只询问这张卡的新库名。
  async function pgSavePrompt(ta, x, info, st, n) {
    const say = (t, c) => { note(st, t, c); note(pgSaveState, t, c); };
    let prod = String(info.assetName || '').trim();
    if (!prod || prod.length > 40 || /[\u0000-\u001f\\/:*?"<>|_]/.test(prod)) {
      const chosen = window.prompt('给这条脚本填写提示词库产品名（最多 40 字，不含下划线）。所属产品：' + (info.product_context ? info.product_context.title : '未记录'), info.product_context && info.product_context.title.length <= 40 ? info.product_context.title : '');
      if (chosen === null) return;
      prod = chosen.trim();
      info.assetName = prod;
    }
    const text = ta.value.trim();
    if (!text) return say('提示词框是空的', 'bad');
    if (!prod) return say('这条脚本还没有提示词库产品名，请重新点击保存填写。', 'bad');
    if (prod.length > 40) return say('素材组产品名太长（' + prod.length + ' 字，最多 40 字）：请填提示词文件名里的产品名，不是商品标题。', 'bad');
    if (prod.includes('_')) return say('素材组产品名不能含下划线：提示词库按文件名 Seedance25_<产品>_ 的第一段分产品，名字里有下划线就分不对。', 'bad');
    if (text.length > PG_MAX) return say('提示词 ' + text.length + ' 字符，超过视频生成页的上限 ' + PG_MAX + '，先改短再存。', 'bad');
    if (/^```/m.test(text)) return say('提示词里有以 ``` 开头的行，会把 md 的代码块提前结束，请先改掉。', 'bad');
    if (!Array.isArray(x.picks)) return say('模型没有按格式列出选了哪几张图（或编号对不上），不知道该存哪几张图：先对照提示词里的 @Image 自己核对，或重新生成这一条。', 'bad');
    const imgs = x.picks.map(p => info.imgs[p.src - 1]);
    if (imgs.some(im => !im)) return say('选图清单里的图序号对不上快照，请重新生成这一条。', 'bad');
    const known = typeof window.getPromptProducts === 'function' && window.getPromptProducts().includes(prod);
    const msg = '把第 ' + n + ' 条存到提示词库？\n\n· 产品：' + prod + (known ? '' : '（提示词库里还没有这个产品，会新增一个）') + '\n· 提示词：' + text.length + ' 字符（取框里当前的内容，含你的修改）\n· 参考图：' + (imgs.length ? imgs.length + ' 张，按 @Image 顺序存成素材组并绑定到这条提示词' : '没有（这条没用产品图）') + '\n\n会在提示词库目录里新建一个 Seedance25_' + prod + '_….md，不覆盖已有文件，不提交视频任务，不发到任何外部服务。继续？';
    if (!confirm(msg)) return;
    try {
      const fd = new FormData();
      fd.set('product', prod);
      fd.set('prompt', text);
      fd.set('title', '第 ' + n + ' 条｜' + (x.hookName || '') + '｜' + info.secs + ' 秒');
      fd.set('desc', info.assetDesc || '');
      fd.set('product_context', JSON.stringify(pgProductContext(info.product_context, prod)));
      fd.set('market', marketKey); // 本批国家：写进文件头，并存进 library/<国家代码>/
      (x.notes || []).forEach(s => fd.append('note', s));
      for (const im of imgs) {
        let blob = im.full;
        if (!blob) {
          const bin = atob(im.data);
          const u8 = new Uint8Array(bin.length);
          for (let j = 0; j < bin.length; j++) u8[j] = bin.charCodeAt(j);
          blob = new Blob([u8], { type: 'image/jpeg' });
        }
        fd.append('file', blob, 'x');
        fd.append('label', (im.label || '').trim());
      }
      say('正在存到提示词库…', '');
      const res = await fetch('/api/prompts/save', { method: 'POST', body: fd });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((r.error && r.error.message) || ('HTTP ' + res.status));
      if (typeof window.refreshPromptLib === 'function') await window.refreshPromptLib();
      say('已存到提示词库：' + r.file + (r.assets ? '，' + r.assets.count + ' 张参考图已存成素材组并绑定到这条' : '，没有参考图') + '。回视频生成页：产品下拉选「' + (r.product || '') + '」，选这条提示词，依次点「填入提示词」「载入参考图」。', 'ok');
    } catch (e) {
      say('存到提示词库失败：' + e.message, 'bad');
    }
  }
  // 素材组 AI 起名：把产品名称、产品说明、每张图的名字和提示词库里已有的产品名发给文本模型（不发图片本身），返回的产品名填进「素材组产品名」、描述填进「描述」，都可以再手改。产品名优先从已有的里挑，这样视频页才对得上。
  async function pgAssetAi() {
    const st = pgSaveState;
    if (!pgCfg || !pgCfg.has_key || !pgCfg.model || !pgCfg.consent) return note(st, '文本模型还没配好，见「3. 生成设置」里的提示', 'bad');
    const title = pgTitle.value.trim();
    const desc = pgDesc.value.trim();
    const labels = pgImgs.map(x => (x.label || '').trim()).filter(Boolean);
    const products = typeof window.getPromptProducts === 'function' ? window.getPromptProducts() : [];
    if (!title && !desc && !labels.length) return note(st, '没有可用来起名的信息：先填产品名称、产品说明，或给产品图起名字', 'bad');
    const msg = '这次会把下面的内容发到已配置的文本模型（型号 ' + pgCfg.model + '）：\n\n· 产品名称：' + (title || '没填') + '\n· 产品说明：' + (desc ? desc.length + ' 字' : '没填') + '\n· 图片名字：' + (labels.length ? labels.join('、') : '没有') + '\n· 提示词库里已有的产品名：' + products.length + ' 个\n\n不发图片本身，不会发到发布服务，也不会提交视频任务。继续？';
    if (!confirm(msg)) return;
    pgAssetAiBtn.disabled = true;
    try {
      note(st, '正在请 AI 起名…', '');
      const r = await post('/api/pub/asset-name', { title, desc, labels, products });
      pgAssetName.value = r.product;
      pgAssetDesc.value = r.desc || '';
      note(st, (r.matched ? '已从提示词库里挑了已有的产品名「' : '提示词库里没有对应的产品，AI 起了新名「') + (r.product || '') + '」' + (r.desc ? '，描述「' + r.desc + '」' : '') + '。可以直接改，满意了再点「存到素材组」。', 'ok');
    } catch (e) {
      note(st, 'AI 起名失败：' + e.message, 'bad');
    } finally {
      pgAssetAiBtn.disabled = false;
    }
  }
  async function pgExportImgs(list, st) {
    const imgs = list || pgImgs; // 不传就导出全部产品图；选图清单里的按钮传的是模型选用的几张（按 @Image 顺序）
    st = st || pgCropState;
    if (!imgs.length) return note(st, '产品图是空的，先加图', 'bad');
    const names = imgs.map(x => ((x.label || '').trim() || 'image').replace(/\s+/g, '_').replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 60) + ((x.full && x.full.type === 'image/png') ? '.png' : ((x.full && x.full.type === 'image/webp') ? '.webp' : '.jpg')));
    const save = (name, blob) => { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); };
    save('@Image对应.txt', new Blob([names.map((nm, i) => '@Image ' + (i + 1) + ' = ' + (i + 1) + '_' + nm).join('\n') + '\n'], { type: 'text/plain;charset=utf-8' }));
    for (let i = 0; i < imgs.length; i++) {
      await new Promise(ok => setTimeout(ok, 300));
      if (imgs[i].full) { save((i + 1) + '_' + names[i], imgs[i].full); continue; }
      const bin = atob(imgs[i].data);
      const u8 = new Uint8Array(bin.length);
      for (let j = 0; j < bin.length; j++) u8[j] = bin.charCodeAt(j);
      save((i + 1) + '_' + names[i], new Blob([u8], { type: 'image/jpeg' }));
    }
    note(st, '已导出 ' + imgs.length + ' 张图和 @Image对应.txt。手传的图、商品图、裁出来的图是原图分辨率，视频抽帧是抽帧时的尺寸（浏览器可能会问是否允许下载多个文件）。', 'ok');
  }
  const pgInfoCard = el('section', { className: 'card' },
    el('h2', null, '2. 产品信息（手填或补充）'),
    el('div', { className: 'row' }, field('产品名称', pgTitle), field('商品 ID', pgPid, 'max-width:320px'), el('button', { onclick: pgToPub }, '带到「自动发布」的挂车商品')),
    pgInfoState,
    field('产品说明', pgDesc),
    field('产品图（不限张数，可不传）', pgFile),
    pgImgState, pgThumbs, pgUsedBox,
    el('p', { style: 'font-weight:600;margin:14px 0 4px' }, '规划裁图（可选，生成提示词之前）'),
    el('p', { className: 'muted' }, '模型先逐张看图：整张干净就用，只有一块有用就给出裁切框，带文字、人脸、规格表或和别的图重复就标成不用。框是模型估的，你看过、改过名字、去掉不想要的框之后，点「按计划裁出」才在浏览器里裁；裁出来的块加入上面的产品图，被裁过的原图和判为不用的图默认移出（可放回）。发出去的仍是压到 1024 像素以内的小图，原图不上传。'),
    el('div', { className: 'row', style: 'align-items:center' }, pgPlanBtn, pgPlanApplyBtn),
    pgPlanState, pgPlanBox, pgPlanApplyState, pgParkBox,
    el('div', { className: 'row', style: 'align-items:center' }, pgExport, pgSaveSet),
    el('div', { className: 'row', style: 'align-items:flex-end' }, field('素材组产品名（要和提示词文件名里的产品名一致）', pgAssetName, 'flex:1;min-width:220px'), pgAssetAiBtn, field('描述（可改，只做显示）', pgAssetDesc, 'flex:1;min-width:200px'), pgAssetList),
    pgSaveState,
    el('p', { style: 'font-weight:600;margin:14px 0 4px' }, '从原图裁素材（可选）'),
    el('p', { className: 'muted' }, '宣传图、详情图整张当参考图，容易把上面的字、图标和人脸一起带进画面。这里选一张原图，按住鼠标拖出只要的那一块（比如只取衣服、只取开关），起个名字再加入产品图；原图不上传，只有裁出来的图在你点生成并确认后才会发到文本模型服务，名字也会一起发，模型靠它知道每张图是什么。'),
    el('div', { className: 'row', style: 'align-items:center' }, field('原图', pgCropFile)),
    pgCropCv,
    el('div', { className: 'row', style: 'align-items:center' }, field('这块是什么（必填）', pgCropLabel, 'flex:1;min-width:260px'), pgCropAdd),
    pgCropState,
    el('p', { style: 'font-weight:600;margin:14px 0 4px' }, '从实拍视频抽帧（可选）'),
    el('p', { className: 'muted' }, '视频只在浏览器里读，不上传。按时间点截图，每张图带它在视频里的时间，由你勾选后才加入上面的产品图（编号是图 N）。抽出的帧和手传的图一样，点生成并确认后才会发到文本模型服务。'),
    el('div', { className: 'row', style: 'align-items:center' }, field('实拍视频', pgVidFile), field('抽帧间隔', pgVidStep, 'max-width:160px'), field('从（秒）', pgVidStart), field('到（秒）', pgVidEnd), pgVidAdd),
    pgVidState, pgVidGrid);
  const pgParamCard = el('section', { className: 'card' },
    el('h2', null, '3. 生成设置'),
    pgModeFields,
    el('div', { className: 'row', style: 'align-items:flex-start' }, field('钩子来源', pgHookSrc, 'max-width:220px'), pgHookLibBox),
    el('div', { className: 'row' }, field('人物声音（要不要人说话）', pgVoice), field('节奏（镜头快慢）', pgPace), field('快捷母版（定点对标）', pgQuickBench), field('提示词字符上限（页面检查用，4000–30000）', pgMaxSel)),
    el('div', { className: 'row' }, field('视频时长', pgSec, 'max-width:120px'), field('生成条数', pgCount, 'max-width:120px'), field('目标市场（决定口播语言、钩子语言、标题语言和时区）', mktSel, 'min-width:340px')),
    mktHint,
    el('div', { className: 'row' }, field('对标说明（可选，最值钱的一个字段）', pgRef)),
    el('div', { className: 'row', style: 'align-items:center' }, el('button', { onclick: pgLoadCfg }, '刷新文本模型状态'), pgCfgState),
    el('p', { className: 'muted' }, '文本模型沿用「自动发布」页的「AI 标题设置」。发出去的只有产品名称、产品说明和产品图（传了才发，连同你给图起的名字），每次生成前会弹窗列出内容让你确认；不会发到发布服务，也不会提交视频任务。时长要和视频生成页所选模型支持的时长一致。'),
    el('div', { className: 'row' }, pgDirectionGo, pgGo),
    pgGenState);
  // ---- 用过的提示词（生成历史）：每次生成完把整张结果卡存到本机（POST /api/pub/history），刷新页面还在 ----
  // 列表只存摘要，点「打开」才取全文和图片，按原样重画一张一样的结果卡：动因、高光、提示词全文、@Image 选图清单、待确认都在，能复制/填入/导出/存素材组/继续让模型改。
  // 图在服务端按内容哈希去重存 pub/history_imgs/，取回来时转成和产品图一样的 { url, data, full, label }，所以导出、存素材组这些老函数不用改。
  const pgHistList = el('div', { style: 'max-height:280px;overflow:auto' });
  const pgHistDetail = el('div');
  const pgHistState = el('p', { className: 'muted' });
  const pgHistQ = el('input', { placeholder: '搜产品名或提示词里的词（历史 + 提示词库一起搜），回车', style: 'flex:1;min-width:220px', onkeydown: e => { if (e.key === 'Enter') pgHistLoad(); } });
  const pgHistSum = el('span', { className: 'muted' });
  const pgHistBody = el('div');
  const pgHistToggle = el('button', { className: 'sm', onclick: () => { pgHistShown = !pgHistShown; pgHistPaintBody(); } }, '收起');
  let pgHistShown = true;
  let pgHistItems = [];
  let pgHistTotal = 0;
  let pgHistMax = 0;
  let pgHistOpenedId = '';
  let pgHistDirty = false;
  let pgHistRefreshT = null;
  const pgHistAt = ms => { const d = new Date(ms); const p2 = n => String(n).padStart(2, '0'); return p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()); };
  function pgHistPaintBody() {
    pgHistBody.style.display = pgHistShown ? '' : 'none';
    pgHistToggle.textContent = pgHistShown ? '收起' : '展开';
  }
  function pgHistRow(it) {
    const bits = [pgHistAt(it.at), MARKETS.find(m => m.key === it.market)?.name || '国家未记录', it.secs + ' 秒', it.hookName, it.chars + ' 字', it.imgCount + ' 图' + (it.pickCount >= 0 ? '（用 ' + it.pickCount + '）' : '')].filter(Boolean);
    return el('div', { style: 'padding:8px 0;border-bottom:1px solid #222c3c' },
      el('div', { className: 'row', style: 'align-items:center;gap:8px' },
        el('span', { style: 'font-weight:600' }, it.title || '未命名产品'),
        el('span', { className: 'muted', style: 'font-size:12px' }, bits.join(' · ') + (it.editedAt ? ' · 改过' : '')),
        el('div', { style: 'flex:1' }),
        el('button', { className: 'sm', onclick: () => pgHistOpen(it) }, '打开'),
        el('button', { className: 'sm', title: '只把提示词和时长填进「视频生成」页，不带图', onclick: () => pgHistFill(it) }, '填入视频生成页'),
        el('button', { className: 'sm', onclick: () => pgHistDel(it) }, '删除')),
      el('div', { className: 'muted', style: 'font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis', title: it.head },
        (it.driver ? it.driver + ' ｜ ' : '') + it.head));
  }
  // 历史只从「这个功能上线以后」开始记。更早的提示词在「提示词库」里（手点「存到提示词库」存下的 md），
  // 所以搜索时把库也一起搜：库里的行单独列一段，打开时读 md 的提示词和它绑定的素材组图，画成同样的卡。
  let pgLibAll = null;
  let pgLibErr = '';
  async function pgLibLoad() {
    if (pgLibAll !== null) return;
    try {
      const r = await api('/api/prompts');
      pgLibAll = Array.isArray(r && r.items) ? r.items : [];
    } catch (e) {
      pgLibErr = e && e.message ? e.message : String(e);
      pgLibAll = [];
    }
  }
  function pgLibMatch(q) {
    if (!q || !pgLibAll) return [];
    const s = q.toLowerCase();
    return pgLibAll.filter(it => (!it.market || it.market === mktSel.value) && [it.product, it.title, it.text].some(v => String(v || '').toLowerCase().includes(s))).slice(0, 40);
  }
  const pgSecsOf = t => { const m = String(t || '').match(/(\d{1,2})\s*秒/) || String(t || '').match(/(\d{1,2})-second/); return m ? Math.min(300, Math.max(1, Number(m[1]))) : 30; };
  function pgLibRow(it) {
    return el('div', { style: 'padding:8px 0;border-bottom:1px solid #222c3c' },
      el('div', { className: 'row', style: 'align-items:center;gap:8px' },
        el('span', { style: 'font-weight:600' }, it.product || '未分类'),
        el('span', { className: 'muted', style: 'font-size:12px' }, [it.title, it.text.length + ' 字', it.refs ? '带 @Image' : ''].filter(Boolean).join(' · ')),
        el('div', { style: 'flex:1' }),
        el('button', { className: 'sm', onclick: () => pgLibOpen(it) }, '打开'),
        el('button', { className: 'sm', title: '把提示词、所属产品和时长填进「视频生成」页，不带图', onclick: () => pgFill(it.text, pgSecsOf(it.title + ' ' + it.text), pgHistState, pgProductContext(it.product_context, it.product), it.market) }, '填入视频生成页')),
      el('div', { className: 'muted', style: 'font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis', title: it.text },
        (it.id || '').split('#')[0]));
  }
  function pgHistPaint() {
    const q = pgHistQ.value.trim();
    const libs = pgLibMatch(q);
    pgHistSum.textContent = '历史 ' + pgHistTotal + ' 条' + (q ? '（匹配 ' + pgHistItems.length + '）' : '') + (q && pgLibAll ? ' · 库里匹配 ' + libs.length + ' 条' : '') + (pgHistMax ? '；历史最多存 ' + pgHistMax + ' 条，超了挤掉最旧的' : '');
    pgHistList.textContent = '';
    if (!pgHistItems.length) {
      pgHistList.append(el('p', { className: 'muted' }, q ? '历史里没有匹配的（这个功能上线前的生成没记录）。' : '还没有记录：在上面生成一次提示词，就会自动存一条，之后刷新页面还在。'));
    } else {
      pgHistItems.forEach(it => pgHistList.append(pgHistRow(it)));
    }
    if (q && pgLibAll && libs.length) {
      pgHistList.append(el('p', { className: 'muted', style: 'margin:12px 0 2px;font-size:12px' }, '提示词库里的（你手动「存到提示词库」存的旧提示词，改了不会写回 md）'));
      libs.forEach(it => pgHistList.append(pgLibRow(it)));
    } else if (q && pgLibErr) {
      pgHistList.append(el('p', { className: 'muted bad', style: 'margin:10px 0 0;font-size:12px' }, '提示词库没读出来：' + pgLibErr));
    } else if (!q && !pgHistItems.length) {
      pgHistList.append(el('p', { className: 'muted', style: 'margin:6px 0 0;font-size:12px' }, '以前手动存进「提示词库」的旧提示词不在历史里：在上面搜个产品名，会连库一起搜。'));
    }
  }
  async function pgHistLoad() {
    const q = pgHistQ.value.trim();
    try {
      const r = await api('/api/pub/history?limit=200&market=' + encodeURIComponent(mktSel.value) + (q ? '&q=' + encodeURIComponent(q) : ''));
      pgHistItems = Array.isArray(r && r.items) ? r.items : [];
      pgHistTotal = r && Number.isFinite(r.total) ? r.total : pgHistItems.length;
      pgHistMax = r && Number.isFinite(r.max) ? r.max : 0;
      note(pgHistState, '');
    } catch (e) {
      pgHistItems = [];
      pgHistTotal = 0;
      note(pgHistState, '历史读不出来：' + (e && e.message ? e.message : e) + '（服务端还没重启时会 404，重启一次就好）', 'bad');
    }
    if (q) await pgLibLoad();
    pgHistPaint();
  }
  // 历史里的图按 ref.url 取回，转成和产品图一样的形状；单张取不到就放个占位图并在名字上标出来，不整张卡打不开。
  async function pgHistLoadImgs(refs) {
    const out = [];
    for (const ref of refs) {
      try {
        const res = await fetch(ref.url);
        if (!res.ok) throw new Error(String(res.status));
        const blob = await res.blob();
        const data = await new Promise((ok, bad) => { const rd = new FileReader(); rd.onload = () => ok(String(rd.result).split(',')[1] || ''); rd.onerror = () => bad(new Error('读不出')); rd.readAsDataURL(blob); });
        out.push({ name: ref.f, label: ref.label || '', url: URL.createObjectURL(blob), data, full: new File([blob], (ref.label || 'image') + '.jpg', { type: blob.type || 'image/jpeg' }) });
      } catch (e) {
        out.push({ name: ref.f, label: (ref.label || '图') + '（原图取不回来了）', url: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', data: '' });
      }
    }
    return out;
  }
  async function pgHistOpen(it) {
    if (!pgHistShown) { pgHistShown = true; pgHistPaintBody(); }
    pgHistDetail.textContent = '';
    note(pgHistState, '正在取这张卡和它的图…');
    try {
      const r = await api('/api/pub/history/one?id=' + encodeURIComponent(it.id));
      const imgs = await pgHistLoadImgs(Array.isArray(r.images) ? r.images : []);
      const x = { ok: true, hid: r.id, hook: r.hook, hookName: r.hookName, shot: r.shot, shotName: r.shotName, form: r.form, formName: r.formName, prompt: r.prompt, driver: r.driver, hero: r.hero, notes: Array.isArray(r.notes) ? r.notes : [], picks: r.picks };
      const info = { market: r.market, secs: r.secs, imgs, product_context: pgProductContext(r.product_context, r.title), assetName: r.assetName || '', assetDesc: r.assetDesc || '' };
      const head = el('span', null, '历史 · ' + pgHistAt(r.at) + ' · ', r.title || '未命名产品', ' · ' + r.secs + ' 秒' + (r.editedAt ? ' · 改过（' + pgHistAt(r.editedAt) + '）' : ''));
      pgHistOpenedId = r.id;
      pgHistDetail.append(
        el('p', { className: 'muted', style: 'margin:12px 0 0' }, '这是当初那张完整结果卡：动因、高光、提示词全文、@Image 选图清单和待确认都在。可以直接复制、填入视频生成页、导出图、存素材组，也可以在下面直接让模型改（改完会同步回这条历史）。'),
        pgResultCard(x, pgHistItems.indexOf(it) + 1, info, head));
      note(pgHistState, '');
    } catch (e) {
      note(pgHistState, '这张打不开：' + (e && e.message ? e.message : e), 'bad');
    }
  }
  async function pgHistFill(it) {
    try {
      const r = await api('/api/pub/history/one?id=' + encodeURIComponent(it.id));
      pgFill(r.prompt, r.secs, pgHistState, pgProductContext(r.product_context, r.title), r.market);
    } catch (e) { note(pgHistState, '取不回来：' + (e && e.message ? e.message : e), 'bad'); }
  }
  // 有没有绑定素材组，先问一次 /api/asset-products 的 bound。
  let pgAssetBound = null;
  async function pgAssetBoundLoad() {
    if (pgAssetBound) return pgAssetBound;
    try { const r = await api('/api/asset-products'); pgAssetBound = (r && r.bound) || {}; } catch (e) { pgAssetBound = {}; }
    return pgAssetBound;
  }
  // 库里的条目：提示词来自 md，图来自它绑定的素材组（/api/assets?file=<md> 再逐张取）。
  // 不写历史：库是「手动归档的成品」，是不是要留改后的版本由用户点「存到提示词库」决定。
  async function pgLibOpen(it) {
    if (!pgHistShown) { pgHistShown = true; pgHistPaintBody(); }
    pgHistDetail.textContent = '';
    const file = String(it.id || '').split('#')[0];
    note(pgHistState, '正在取库里这一条和它绑定的参考图…');
    let files = [];
    let assetErr = '';
    const bound = await pgAssetBoundLoad();
    if (!Object.prototype.hasOwnProperty.call(bound, file)) {
      assetErr = '这条 md 没有登记绑定素材组（可能存的时候没勾图，或图被删了）';
    } else {
      try {
        const ar = await api('/api/assets?file=' + encodeURIComponent(file));
        files = Array.isArray(ar && ar.files) ? ar.files : [];
      } catch (e) { assetErr = e && e.message ? e.message : String(e); }
    }
    const imgs = [];
    for (const f of files) {
      try {
        const res = await fetch('/api/assets/' + f.index + '?file=' + encodeURIComponent(file));
        if (!res.ok) throw new Error(String(res.status));
        const blob = await res.blob();
        const data = await new Promise((ok, bad) => { const rd = new FileReader(); rd.onload = () => ok(String(rd.result).split(',')[1] || ''); rd.onerror = () => bad(new Error('读不出')); rd.readAsDataURL(blob); });
        imgs.push({ name: f.name, label: f.name, url: URL.createObjectURL(blob), data, full: new File([blob], f.name, { type: blob.type || 'image/jpeg' }) });
      } catch (e) {
        imgs.push({ name: f.name, label: f.name + '（取不回来）', url: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', data: '' });
      }
    }
    const secs = pgSecsOf(it.title + ' ' + it.text);
    const x = { ok: true, hid: '', hookName: it.title, prompt: it.text, driver: '', hero: '', notes: [], picks: imgs.length ? imgs.map((im, i) => ({ n: i + 1, src: i + 1, why: im.name })) : null };
    const info = { market: it.market, secs: secs, imgs: imgs, product_context: pgProductContext(it.product_context, it.product), assetName: it.product || '', assetDesc: '', pickTitle: imgs.length ? '这条绑定了 ' + imgs.length + ' 张参考图（按 @Image 顺序，来自素材组）' : '' };
    // 提示词里用到 @Image 8、绑定却只有 4 张，说明图和提示词不是同一次存的，出片前要自己核对。
    const usedRefs = (String(it.text || '').match(/@Image\s*\d+/g) || []).map(t => Number(t.replace(/\D+/g, '')));
    const maxRef = usedRefs.length ? Math.max.apply(null, usedRefs) : 0;
    const refWarn = maxRef > imgs.length ? '提示词里用到 @Image ' + maxRef + '，但绑定的素材组只有 ' + imgs.length + ' 张，可能不是同一批图，出片前先核对。' : '';
    pgHistDetail.append(el('p', { className: 'muted', style: 'margin:12px 0 0' }, '这是提示词库里存的那一版（' + file + '）。' + (assetErr ? '它没有绑定的素材组（' + assetErr + '），所以没有图。' : '图是它绑定的素材组，按 @Image 顺序。') + '改动只留在这个框里，不会写回 md；要留改后的版本，点「存到提示词库」另存一条。'));
    if (refWarn) pgHistDetail.append(el('p', { className: 'muted bad', style: 'margin:4px 0 0;font-size:12px' }, refWarn));
    pgHistDetail.append(pgResultCard(x, 1, info, el('span', null, '提示词库 · ', it.product || '未分类', ' · ' + it.title)));
    note(pgHistState, '');
  }
  async function pgHistDel(it) {
    if (!confirm('删掉「' + (it.title || '未命名产品') + '」' + pgHistAt(it.at) + ' 这一条历史？\n\n只删本机的历史记录和没人再引用的图，不影响提示词库、素材组和已经出好的成片。')) return;
    try {
      await post('/api/pub/history/delete', { id: it.id });
      if (pgHistOpenedId === it.id) { pgHistOpenedId = ''; pgHistDetail.textContent = ''; }
      await pgHistLoad();
      note(pgHistState, '已删掉一条。', 'ok');
    } catch (e) { note(pgHistState, '删不掉：' + (e && e.message ? e.message : e), 'bad'); }
  }
  // 生成完自动存一条。图传的是这次发出去的那几张（x.picks 的 src 正是按这个顺序数），所以重新打开时 @Image 编号和当初完全一致。
  async function pgHistSave(x, info, ta) {
    try {
      const r = await post('/api/pub/history', {
        title: info.product_context ? info.product_context.title : '',
        product_context: info.product_context,
        market: info.market || '',
        assetName: info.assetName || '', assetDesc: info.assetDesc || '',
        secs: info.secs,
        hook: x.hook, hookName: x.hookName, shot: x.shot, shotName: x.shotName, form: x.form, formName: x.formName,
        prompt: ta.value,
        driver: x.driver, hero: x.hero, notes: Array.isArray(x.notes) ? x.notes : [],
        benchId: x.benchId || '',
        picks: Array.isArray(x.picks) ? x.picks : null,
        images: (info.imgs || []).map(i => ({ data: i.data, label: i.label || '' })),
      });
      x.hid = r && r.id ? r.id : '';
      pgHistDirty = true;
      // 一批几十条时不用等跑完，列表随后自己跟上
      if (!pgHistRefreshT) pgHistRefreshT = setTimeout(() => { pgHistRefreshT = null; pgHistLoad(); }, 1500);
      return true;
    } catch (e) {
      note(pgHistState, '这条没存进历史：' + (e && e.message ? e.message : e) + '（服务端还没重启时会 404）', 'bad');
      return false;
    }
  }
  // 改完/撤销/手改提示词后回写：只发 id + 新提示词，服务端保留图、动因、选图，只换文本。
  const pgHistTimers = new Map();
  function pgHistTouch(x, ta) {
    if (!x || !x.hid) return;
    const id = x.hid;
    clearTimeout(pgHistTimers.get(id));
    pgHistTimers.set(id, setTimeout(async () => {
      try {
        await post('/api/pub/history', { id: id, prompt: ta.value });
        x.prompt = ta.value;
        pgHistDirty = true;
      } catch (e) {
        note(pgHistState, '这条改动没同步进历史：' + (e && e.message ? e.message : e), 'bad');
      }
    }, 1200));
  }
  const pgHistBox = el('div', { style: 'border:1px solid #2a3446;border-radius:10px;padding:10px 12px;margin:0 0 14px;background:rgba(255,255,255,.02)' },
    el('div', { className: 'row', style: 'align-items:center;gap:8px' },
      el('strong', null, '用过的提示词'),
      pgHistSum,
      el('div', { style: 'flex:1' }),
      el('button', { className: 'sm', onclick: () => pgHistLoad() }, '刷新'),
      pgHistToggle),
    el('p', { className: 'muted', style: 'margin:4px 0 8px;font-size:12px' }, '每次生成的结果卡都会自动存到这里，刷新页面不会丢。点「打开」按原样重画当初那张卡（含 @Image 选图清单和原图），可以接着改、复制、填入视频生成页或存到提示词库。功能上线前生成的没记录，那些请在搜索框里搜——会连「提示词库」里手动存的一起搜。'),
    pgHistBody,
    pgHistState);
  pgHistBody.append(el('div', { className: 'row', style: 'align-items:center' }, pgHistQ, el('button', { className: 'sm', onclick: () => pgHistLoad() }, '搜索')), pgHistList, pgHistDetail);
  pgHistPaintBody();
  const pgOutCard = el('section', { className: 'card' }, el('h2', null, '4. 生成结果'), pgHistBox, pgOut);
  // ---- 成片文字钩子：给 scripts/post_fx.py 叠在成片前 3 秒的屏幕文字。AI 只出初稿，你逐条审核、点「保存」才写进 scripts/fx/hooks.json；发给文本模型的只有文字，不发图，不发到灵途，不提交视频任务，不改成片（POST /api/pub/hook-text、/api/pub/hooks）。键用成片 id，编号只做显示 ----
  // 配乐：页面上传的音频存 scripts/fx/bgm/（POST /api/fx/bgm），每条成片一个下拉选一首，选中的文件名随钩子写进 hooks.json 的 bgm 字段。
  const hkRows = [];
  const hkList = el('div');
  const hkState = el('p', { className: 'muted' });
  const hkSum = el('p', { className: 'muted' });
  let hkBusy = false;
  let hkLoading = false;
  // 本次读取里有多少条成片在 approved.json 里、但没有审核记录（approvedAt = 0）。这些不进列表，
  // 只在汇总那行报个数量，否则用户会以为成片丢了。
  let hkNoReview = 0;
  // 工具条建好之后才允许同步按钮上的数字：hkRefresh 在构建阶段也会被调用，那时候 hkSelAll 还没建出来。
  let hkBarOn = false;
  let hkOkKey = '';
  const hkText = r => r.ta.value.trim();
  // 原片变速：先把原片（画面 + 原声）加减速，再叠钩子、配音、配乐。
  const HK_SPEEDS = [0.5, 0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  const hkSpeedTxt = x => (x === 1 ? '1.0×（原速）' : (x === 1.1 ? '1.10×' : x + '×'));
  let hkPresets = [];
  const hkHookModeSel = el('select', { title: 'AI 写钩子模式：默认前 3 秒短钩子，或 2 行顶部常驻英文悬念钩子（<=36字符，最多1个emoji）', style: 'width:auto' },
    el('option', { value: 'default' }, '钩子写法：默认'),
    el('option', { value: 'pov_2line_top' }, '钩子写法：2行顶部常驻英文悬念'));
  // 配乐名单是页面级的：上传或读取后刷新所有行的下拉，已选的保持不变。
  let hkBgm = [];
  function hkFillBgm(sel, keep) {
    const cur = keep != null ? keep : sel.value;
    sel.textContent = '';
    sel.append(el('option', { value: '' }, '不加配乐'));
    hkBgm.forEach(f => sel.append(el('option', { value: f.name }, f.name)));
    sel.value = hkBgm.some(f => f.name === cur) ? cur : '';
  }
  // 配音文件名单：ElevenLabs 合成的 mp3 和手传的口播都在 scripts/fx/voice/，同一个下拉选。
  // 名单里带时长，选上就能把 voiceSecs 填对，不用自己量。
  let hkVoiceFiles = [];
  function hkFillVoiceFiles(sel, keep) {
    const cur = keep != null ? keep : sel.value;
    sel.textContent = '';
    sel.append(el('option', { value: '' }, '不用已上传的配音'));
    hkVoiceFiles.forEach(f => sel.append(el('option', { value: f.name }, f.name + (Number(f.dur) > 0 ? '（' + Number(f.dur).toFixed(1) + ' 秒）' : ''))));
    // 存过但文件已经不在目录里（手动删了、换机器了）：也列出来标一下，别让下拉悄悄变成「不用」，
    // 等到叠加完才发现这条没混进口播。
    if (cur && !hkVoiceFiles.some(f => f.name === cur)) sel.append(el('option', { value: cur }, cur + '（文件不在了）'));
    sel.value = cur || '';
  }
  // 逐条文字样式的下拉选项。值要和 promptgen.ts 的 HOOK_STYLE_VALUES、post_fx.py 的 STYLE_* 一一对应；'' = 不指定，后期按默认。
  const HK_STYLE_KEYS = [
    ['font', '字体', [['', '默认'], ['sans', '无衬线'], ['serif', '衬线'], ['serif_bold', '粗衬线'], ['serif_italic', '衬线斜体'], ['script', '手写花体'], ['brush', '毛笔花体'], ['hand', '手账体'], ['ink', '马克笔手写'], ['comic', '漫画体'], ['impact', '粗黑'], ['condensed', '窄粗体'], ['slab', '粗板衬线'], ['retro', '复古圆胖'], ['typewriter', '打字机体'], ['geometric', '几何体'], ['rounded', '圆体']]],
    ['size', '字号', [['', '默认'], ['S', '小'], ['M', '中'], ['L', '大']]],
    ['color', '颜色', [['', '默认'], ['white', '白'], ['cream', '奶油'], ['yellow', '黄'], ['pink', '粉'], ['mint', '薄荷'], ['sky', '天蓝'], ['red', '红'], ['black', '黑']]],
    ['stroke', '描边', [['', '默认'], ['heavy', '粗'], ['thin', '细'], ['none', '无']]],
    ['pos', '位置', [['', '默认'], ['top', '顶部'], ['upper', '偏上'], ['middle', '居中'], ['lower', '偏下']]],
    ['case', '大小写', [['', '默认'], ['asis', '原样'], ['lower', '小写'], ['upper', '大写']]],
  ];
  // 逐条文字样式（r.style）的变化也算未保存，规则和变速一样：没写钩子的行不算。
  // 结尾箭头开关和样式一样：没写钩子的行箭头根本不出现，切它不算改动，免得白存一堆空记录。
  const hkDirty = r => hkText(r) !== r.saved || r.bgm.value !== r.savedBgm || r.speed !== r.savedSpeed || !!r.bgmDuck !== !!r.savedBgmDuck || !!r.hookFullLen !== !!r.savedHookFullLen || (!!hkText(r) && (r.arrowOn !== r.savedArrow || JSON.stringify(r.style) !== r.savedStyle));
  const hkSelected = () => hkRows.filter(r => !r.box.hidden && r.cb.checked);
  async function hkPatch(ids, patch) {
    const result = await api('/api/pub/hooks', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, patch, market: mktSel.value }) });
    if (!result?.ok || !ids.every(id => Object.hasOwn(result.entries || {}, id))) throw new Error('服务未返回保存结果，请检查本机服务版本');
    return result;
  }
  // 改了倍数片长就变了，把超出片尾的时间夹回来（钩子一般都在 0 秒，箭头贴片尾会自动跟着走）。
  // 只夹越界值，不按比例缩放：变速是重新定节奏，之前按秒数放好的位置尽量原样保留。
  function hkClampTiming(r) {
    const dur = r.effDur();
    if (!dur) return;
    r.start = Math.min(Math.max(0, r.start), Math.max(0, dur - 0.5));
    r.secs = Math.max(0.5, Math.min(r.secs, Math.max(0.5, dur - r.start)));
    if (r.arrowStart >= 0) r.arrowStart = Math.min(r.arrowStart, Math.max(0, dur - 0.5));
    r.bgmStart = Math.min(r.bgmStart, Math.max(0, dur - 0.5));
    if (r.bgmSecs) r.bgmSecs = Math.max(0.5, Math.min(r.bgmSecs, Math.max(0.5, dur - r.bgmStart)));
    r.voiceStart = Math.min(r.voiceStart, Math.max(0, dur - 0.5));
    if (r.voiceSecs) r.voiceSecs = Math.max(0.5, Math.min(r.voiceSecs, Math.max(0.5, dur - r.voiceStart)));
  }
  function hkRefresh(r) {
    const t = hkText(r);
    const bits = [];
    if (t) bits.push(t.length + ' 字');
    if (t.length > 60) bits.push('超过 60 字，前 3 秒读不完');
    if (hkDirty(r)) bits.push(t && r.src === 'ai' ? 'AI 初稿，还没保存' : '改过，还没保存');
    else if (t) bits.push('已保存');
    r.tag.textContent = bits.join(' · ');
    r.tag.className = 'muted' + (t.length > 60 ? ' bad' : '');
    // 卡片状态：已发布（红）> 还没写钩子（灰）> 有改动没保存（黄）> 已保存（绿）。左侧色条和标题栏
    // 胶囊用同一档，滚动时不用逐字读也能看出哪条还要处理。
    const st = r.v.published ? 'pub' : hkDirty(r) ? 'dirty' : t || r.hasFx ? 'done' : 'todo';
    if (r.box) r.box.className = 'fxrow st-' + st;
    if (r.stateChip) {
      r.stateChip.className = 'fxrow-st ' + st;
      r.stateChip.textContent = st === 'pub' ? '已发布' : st === 'todo' ? '待写钩子' : st === 'dirty' ? '未保存' : t ? '已保存' : '已存后期设置';
    }
    if (r.renderTrack) r.renderTrack();
    if (hkBarOn) hkBarSync(); // 勾选/改字都会影响工具条上的条数，就地刷一次
  }
  // 拖完 500 毫秒后保存，纯调速或音轨也可以独立于钩子存在。
  // 返回一个 promise，点「预览」「叠加」前会等它 —— 不然刚拖完就点，用的还是文件里的旧时间。
  function hkSaveTiming(r, what) {
    if (!hkText(r) && !r.voiceFile && !r.savedBgm && !r.hasFx && r.speed === 1) return Promise.resolve();
    clearTimeout(r.tSave);
    if (r.resolveTiming) r.resolveTiming();
    const earlierWrite = r.timingWrite;
    r.tSaveP = new Promise(resolve => {
      r.resolveTiming = resolve;
      r.tSave = setTimeout(async () => {
        r.tSave = null;
        r.resolveTiming = null;
        try {
          // bgm 带上已保存的那首，不带下拉当前值：服务端「不传 bgm 就保留原选择」，而拖时间轴发生在点「保存」之前，
          // 带当前值会把还没审核的配乐选择写进 hooks.json，后面点「确认叠加」就按没保存的选择混音。
          const item = { id: r.v.id, hook: hkText(r), source: r.src === 'ai' ? 'ai' : 'manual', label: r.v.label || '', speed: r.speed, secs: r.secs, start: r.start, hookFullLen: !!r.hookFullLen, bgmDuck: !!r.bgmDuck, ...(r.preset ? { preset: r.preset } : {}), arrowSecs: r.arrowSecs, arrow: r.arrowOn, bgm: r.savedBgm };
          // 箭头起点：只有拖过（或者早就存了）才写，没拖过就还是贴片尾，和旧文件行为一致。
          if (r.arrowStart >= 0) item.arrowStart = r.arrowStart;
          // 配乐的切入点/时长只在选了配乐时才写；没选就留着上一次的值，以后选回来还在。
          if (r.bgm.value) { item.bgmStart = r.bgmStart; item.bgmSecs = r.bgmSecs || 0; }
          // 配音同理：只有这条真的有配音时才写，免得拖别的块把配音冲掉。
          if (r.voiceFile) {
            item.voice = r.voiceFile;
            item.voiceText = String(r.voiceTa.value || r.voiceText || '').trim();
            item.voiceId = r.voiceId || '';
            item.voiceStart = r.voiceStart;
            item.voiceSecs = r.voiceSecs || 0;
          } else if (r.voiceSel.value || r.voiceIdIn.value) {
            // 还没生成配音，但选过音色：也记下来，下次打开还是这个音色
            item.voiceId = hkVoiceFromInputs(r);
          }
          r.timingWrite = Promise.resolve(earlierWrite).catch(() => {}).then(() => post('/api/pub/hooks', { items: [item], market: mktSel.value }));
          await r.timingWrite;
          r.savedSpeed = item.speed;
          r.hasFx = true;
          note(r.st, (what || '时间') + '已存：钩子 ' + r.start.toFixed(1) + '–' + (r.start + r.secs).toFixed(1) + ' 秒'
            + ' · 箭头 ' + r.arrowSt.toFixed(1) + '–' + (r.arrowSt + r.arrowLen).toFixed(1) + ' 秒'
            + (r.bgm.value ? ' · 配乐 ' + r.bgmStart.toFixed(1) + '–' + (r.bgmStart + (r.bgmSecs || 0)).toFixed(1) + ' 秒' : '')
            + (r.speed !== 1 ? ' · 变速 ' + r.speed + '×' : ''), 'ok');
        } catch (e) {
          note(r.st, '没存下来：' + e.message, 'bad');
        }
        resolve();
      }, 500);
    });
    return r.tSaveP;
  }
  // 等所有还没落盘的时间轴改动写完（防抖 500ms）。
  async function hkFlushTiming(rows = hkRows) {
    const ps = rows.map(r => r.tSaveP).filter(Boolean);
    if (ps.length) await Promise.all(ps);
  }
  // 时间轴拖拽：拖块体 = 改位置，拖两端白条 = 改起点/时长（右缘 10px 内也算改时长）。0.1 秒吸附，松手自动存。
  // 钩子、箭头、配乐、配音都能从 0 拉到片尾。
  // 块窄到 18px 以内时整块都只当「拖体」用，不然短块上任何位置都落在右缘 10px 里，一按就变成改时长。
  function hkDrag(r, kind, ev) {
    const dur = r.effDur() || 30;
    const lane = kind === 'voice' ? r.voiceLane : (kind === 'bgm' ? r.bgmLane : (kind === 'arrow' ? r.arrowLane : r.track));
    const blk = kind === 'voice' ? r.voiceBlk : (kind === 'bgm' ? r.bgmBlk : (kind === 'arrow' ? r.arrowBlk : r.hookSeg));
    const rect = lane.getBoundingClientRect();
    if (!rect || !rect.width) return;
    ev.preventDefault();
    if (ev.stopPropagation) ev.stopPropagation();
    const blkRect = blk.getBoundingClientRect();
    // 抓的是哪一头：两端那 7px 的白条自带 data-edge，最准；没抓到白条就按位置猜右缘（10px 内算改时长），
    // 其余都算拖块体改位置。左缘只认白条，不用位置猜 —— 否则抓块体左边一点就变成改起点，很难受。
    const hitEdge = ev.target && ev.target.dataset ? String(ev.target.dataset.edge || '') : '';
    const mode = hitEdge === 'left' || hitEdge === 'right' ? hitEdge
      : (blkRect.width > 18 && ev.clientX >= blkRect.right - 10 ? 'right' : 'move');
    const snap = x => Math.round(Math.max(0, Math.min(dur, x)) * 10) / 10;
    const t0 = (ev.clientX - rect.left) / rect.width * dur;
    // 箭头没存过起点时，基准用时间轴上现在画着的位置（r.arrowSt），第一次拖就从眼前这块开始搬。
    const startOf = () => kind === 'voice' ? r.voiceStart : (kind === 'bgm' ? r.bgmStart : (kind === 'arrow' ? (r.arrowStart >= 0 ? r.arrowStart : (r.arrowSt || 0)) : r.start));
    const base = startOf();
    const span = kind === 'voice' ? Math.max(0.5, Math.min(r.voiceSecs || dur - base, dur - base))
      : (kind === 'bgm' ? Math.max(0.5, Math.min(r.bgmSecs || dur - base, dur - base))
      : (kind === 'arrow' ? Math.max(0.5, Math.min(r.arrowLen || r.arrowSecs || 3, dur - base)) : r.secs));
    const setLen = len => { if (kind === 'voice') r.voiceSecs = len; else if (kind === 'bgm') r.bgmSecs = len; else if (kind === 'arrow') r.arrowSecs = len; else r.secs = len; };
    const setStart = s => { if (kind === 'voice') r.voiceStart = s; else if (kind === 'bgm') r.bgmStart = s; else if (kind === 'arrow') r.arrowStart = s; else r.start = s; };
    const move = e => {
      const t = (e.clientX - rect.left) / rect.width * dur;
      if (mode === 'move') {
        const s = Math.max(0, Math.min(dur - 0.5, snap(base + (t - t0))));
        if (kind === 'hook') {
          r.start = Math.max(0, Math.min(Math.max(0, dur - r.secs), s));
        } else if (kind === 'arrow') {
          // 箭头整体搬：长度不变，最右顶到片尾。搬的同时把起点存成固定值，从此和钩子各走各的。
          r.arrowStart = Math.max(0, Math.min(s, Math.max(0, dur - span)));
          r.arrowSecs = span;
        } else {
          const len = Math.max(0.5, Math.min(span, dur - s));
          if (kind === 'voice') r.voiceStart = s; else r.bgmStart = s;
          setLen(len);
        }
      } else if (mode === 'right') {
        // 改时长也先把箭头起点定下来，否则每帧都按「贴片尾」重算，块会跟着右缘一起跑。
        if (kind === 'arrow' && r.arrowStart < 0) r.arrowStart = r.arrowSt || 0;
        const startAt = kind === 'voice' ? r.voiceStart : (kind === 'bgm' ? r.bgmStart : (kind === 'arrow' ? r.arrowStart : r.start));
        const len = Math.max(0.5, snap(t) - startAt);
        setLen(Math.max(0.5, Math.min(len, Math.max(0.5, dur - startAt))));
      } else {
        // 左缘：右端钉住不动，改起点和长度，最长到片尾（原来钩子这里卡 8 秒，铺不满全片）。
        const end = Math.min(dur, base + span);
        const ns = Math.max(0, Math.min(snap(t), end - 0.5));
        setStart(ns);
        setLen(Math.max(0.5, end - ns));
      }
      hkRefresh(r);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      hkSaveTiming(r, kind === 'voice' ? '配音时间' : (kind === 'bgm' ? '配乐时间' : (kind === 'arrow' ? '箭头时间' : '钩子时间')));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }
  // 只报「有多少条、多少条已经存过、其中多少条是 AI 初稿」；「几条待保存」「勾了几条」已经在工具条的
  // 按钮上常显（保存改动 · N / 批量写钩子 · N），这里再写一遍就是同一件事说两处。
  function hkSummary() {
    const dirty = hkRows.filter(hkDirty);
    const drafts = dirty.filter(r => r.src === 'ai' && hkText(r)).length;
    const external = hkRows.filter(r => r.v.source === 'external_upload').length;
    const total = '共 ' + hkRows.length + (external ? ' 条成片（外部上传 ' + external + ' 条）' : ' 条已审核成片');
    note(hkSum, total + '，其中 ' + hkRows.filter(r => r.saved).length + ' 条已保存钩子'
      + (drafts ? '；' + drafts + ' 条 AI 初稿还没保存' : '')
      + (hkNoReview ? '；另有 ' + hkNoReview + ' 条没有审核记录，未显示' : '') + '。');
  }
  function hkProduct(r) { return pgProductContext(r.product_context, r.prod); }
  function hkSameProduct(a, b) {
    const pa = hkProduct(a), pb = hkProduct(b);
    return !!pa && !!pb && a.v.market === b.v.market && pa.title === pb.title && pa.desc === pb.desc;
  }
  function hkProductReady(rows) {
    const missing = rows.filter(r => !hkProduct(r));
    if (!missing.length) return true;
    note(hkState, '这 ' + missing.length + ' 条成片未记录产品：' + missing.map(r => r.v.label || r.v.id).join('、') + '。先点对应卡片的「补记产品」，再生成。', 'bad');
    return false;
  }
  function hkProductPaint(r) {
    const pc = hkProduct(r);
    if (r.productTag) {
      r.productTag.textContent = '所属产品：' + (pc ? pc.title : '未记录，请先补记');
      r.productTag.title = pc ? (pc.desc || '这条只记录了产品名称；钩子仍会参考本条视频脚本。') : '不会自动使用顶部选择的产品';
      r.productTag.className = pc ? 'muted' : 'muted bad';
    }
    if (r.productBtn) r.productBtn.textContent = pc ? '修改产品' : '补记产品';
  }
  async function hkEditProduct(r) {
    if (hkBusy || hkLoading) return;
    const current = hkProduct(r);
    const title = window.prompt('这条成片实际是什么产品？\n编号：' + (r.v.label || r.v.id), current ? current.title : '');
    if (title === null) return;
    if (!title.trim()) return note(r.st, '产品名称不能为空。', 'bad');
    const desc = window.prompt('产品说明（可留空；只用于这条成片的钩子和配音文案）', current ? current.desc : '');
    if (desc === null) return;
    r.productBtn.disabled = true;
    try {
      const pc = pgProductContext({ title, desc });
      const result = await post('/api/pub/video-product', { id: r.v.id, product_context: pc });
      r.product_context = pgProductContext(result.product_context || pc);
      r.prod = r.product_context.title;
      hkOkKey = '';
      hkProductPaint(r);
      hkPaintProds();
      note(r.st, '已记录这条成片的产品；现有钩子和配音文案保留，可按新产品重新生成。', 'ok');
    } catch (e) { note(r.st, '产品没存下来：' + e.message, 'bad'); }
    finally { r.productBtn.disabled = false; }
  }
  function hkConfirm(rows) {
    const products = [...new Map(rows.map(r => { const p = hkProduct(r); return [JSON.stringify(p), p]; })).values()];
    const key = JSON.stringify(products) + '\n' + pgCfg.model;
    if (key === hkOkKey) return true;
    const msg = '这次会把下面的内容发到已配置的文本模型服务（型号 ' + pgCfg.model + '），共 ' + rows.length + ' 次请求：\n\n· 各成片自己的产品记录：\n' + products.map(p => '  ' + p.title + '（说明 ' + p.desc.length + ' 字）').join('\n') + '\n· 各自的视频提示词文字（取自本机提交记录，最多 1500 字）\n· 同一国家、同一产品的成片已有的钩子或口播文案（让模型避免重复）\n\n生成的只是初稿，你点「保存」才会写入。相同产品资料下，之后再生成不再询问。继续？';
    if (!confirm(msg)) return false;
    hkOkKey = key;
    return true;
  }
  async function hkGenOne(r, lang) {
    const avoid = hkRows.filter(x => x !== r && hkSameProduct(x, r)).map(hkText).filter(Boolean).slice(-20);
    r.st.className = 'muted';
    r.st.textContent = '生成中…';
    try {
      const hookMode = hkHookModeSel.value === 'pov_2line_top' ? 'pov_2line_top' : '';
      const x = await post('/api/pub/hook-text', { id: r.v.id, market: mktSel.value, lang: lang, avoid: avoid, ...(hookMode ? { hookMode } : {}) });
      r.ta.value = x.hook;
      r.src = 'ai';
      // 模型没给样式（或全是不认识的取值）就是 null，这条走老样式；有就换成这次的。
      r.style = x.style && typeof x.style === 'object' ? x.style : null;
      if (r.styleSync) r.styleSync();
      if (hookMode === 'pov_2line_top') {
        r.hookFullLen = true;
        r.start = 0;
        r.secs = r.effDur() || 30;
        if (r.fullLenCb) r.fullLenCb.checked = true;
        r.renderTrack();
      }
      r.st.textContent = x.hadPrompt ? '' : '没找到这条成片的提示词记录，这条是按产品名称写的通用钩子，请重点看一下。';
      hkRefresh(r);
      return true;
    } catch (e) {
      r.st.className = 'muted bad';
      r.st.textContent = '生成失败：' + e.message;
      return false;
    }
  }
  // 口播文案：和钩子同一条路由，多带 kind:'voice'。长度按配音轨的时长来（没生成过配音就按 8 秒），
  // 写完只填进口播文案框，不自动合成 —— 合成要花钱，文案先给人看一眼再点「生成配音」。
  async function hkGenVoiceScript(r) {
    if (hkBusy) return;
    if (!hkProductReady([r])) return;
    await pgLoadCfg();
    if (!pgCfg || !pgCfg.has_key || !pgCfg.model || !pgCfg.consent) return note(hkState, '文本模型还没配好：到「提示词制作」页第 3 步看提示（模型在「设置」里统一管理）', 'bad');
    const cur = String(r.voiceTa.value || '').trim();
    if (cur && !confirm('这条已经有口播文案，用 AI 重新写会覆盖它（已生成的配音文件不受影响）。继续？')) return;
    if (!hkConfirm([r])) return;
    const avoid = hkRows.filter(x => x !== r && hkSameProduct(x, r)).map(x => String(x.voiceTa.value || '').trim()).filter(Boolean).slice(-20);
    const secs = r.voiceFile && r.voiceSecs > 0 ? r.voiceSecs : 8;
    hkBusy = true;
    r.voiceAiBtn.disabled = true;
    note(r.voiceSt, '写文案中…（几秒到十几秒）');
    try {
      const x = await post('/api/pub/hook-text', { id: r.v.id, market: mktSel.value, lang: vidLangOf(r.v, pgLangOf()), avoid: avoid, kind: 'voice', secs: secs });
      r.voiceTa.value = x.script;
      const bits = [x.hadPrompt ? '已按这条成片的提示词写好' : '没找到这条成片的提示词记录，这条是按产品名称写的通用文案，请重点看一下'];
      if (x.usedSelling) bits.push('卖点：' + String(x.usedSelling).slice(0, 40));
      if (x.usedBench) bits.push('参考对标 ' + x.usedBench);
      note(r.voiceSt, bits.join('；') + '（' + x.script.length + ' 字）。看过再点「生成配音」。', 'ok');
    } catch (e) {
      note(r.voiceSt, '写文案失败：' + e.message, 'bad');
    } finally {
      hkBusy = false;
      r.voiceAiBtn.disabled = false;
    }
  }
  async function hkGenRows(rows) {
    if (hkBusy) return;
    if (!rows.length) return note(hkState, '没有要生成的成片：先勾选，或点工具条上的「勾选待写钩子」', 'bad');
    if (!hkProductReady(rows)) return;
    await pgLoadCfg();
    if (!pgCfg || !pgCfg.has_key || !pgCfg.model || !pgCfg.consent) return note(hkState, '文本模型还没配好：到「提示词制作」页第 3 步看提示（模型在「设置」里统一管理）', 'bad');
    if (!hkConfirm(rows)) return;
    hkBusy = true;
    let ok = 0;
    try {
      const lang = pgLangOf();
      for (let i = 0; i < rows.length; i++) {
        note(hkState, '生成中… ' + (i + 1) + ' / ' + rows.length + '（每条几秒到十几秒，请不要关页面）');
        if (await hkGenOne(rows[i], vidLangOf(rows[i].v, lang))) ok++;
        else break;
      }
    } finally {
      hkBusy = false;
    }
    note(hkState, '生成了 ' + ok + ' 条初稿，共 ' + rows.length + ' 条' + (ok < rows.length ? '，有一条失败后已停下，原因见那条下面' : '') + '。初稿还没保存：逐条审核、想改就直接改，再点右上「保存改动」。', ok === rows.length ? 'ok' : 'bad');
    hkSummary();
  }
  function hkOriginalDuration(v, measured = 0) {
    const original = Number(v.import_duration);
    if (v.source === 'external_upload' && Number.isFinite(original) && original > 0) return original;
    return Number(measured) || 0;
  }
  function hkBuild(v, saved) {
    const h = saved[v.id];
    const text = typeof h === 'string' ? h : (h && typeof h.hook === 'string' ? h.hook : '');
    const r = { v: v, saved: text.trim(), src: text.trim() ? (h && typeof h === 'object' && h.source === 'ai' ? 'ai' : 'manual') : '' };
    r.hasFx = !!(h && (text.trim() || h.speed != null || h.bgm || h.voice || h.hookFullLen || h.bgmDuck || h.preset));
    r.product_context = pgProductContext(v.product_context, v.product);
    r.prod = r.product_context ? r.product_context.title : '';
    r.cb = el('input', { type: 'checkbox', title: '勾选这条：预览、叠加、批量写钩子都只看勾选的', onchange: () => { if (hkBarOn) hkBarSync(); } });
    r.tag = el('span', { className: 'muted' });
    r.st = el('p', { className: 'muted', style: 'margin:2px 0 0' });
    r.ta = el('textarea', {
      placeholder: '钩子文字（前 3 秒显示在画面上）。可以手写，也可以点右上「AI 写钩子」；想手动换行就按回车',
      style: 'min-height:56px',
      maxLength: 120,
      oninput: () => { if (!r.ta.value.trim()) r.src = ''; else if (!r.src) r.src = 'manual'; hkRefresh(r); hkSummary(); },
    });
    r.ta.value = text;
    // 时间轴：钩子（蓝）、结尾箭头（黄）、配乐（暗黄）、配音（绿）各占一条轨，块体拖动改切入点，右边缘拖动改时长。
    // 结尾箭头使用独立轨道，可单独调整切入点。
    r.dur = hkOriginalDuration(v);
    // 原片变速：存的是倍数，1 = 原速。r.dur 是 ffprobe 量到的原片时长，
    // effDur() 才是变速后的成品时长 —— 轨道、拖动、时长文字全按它算。
    r.speed = h && typeof h === 'object' && Number(h.speed) > 0 ? Math.min(3, Math.max(0.5, Number(h.speed))) : 1;
    r.savedSpeed = r.speed;
    // 逐条文字样式：AI 写钩子时按这条视频一起定的 {font,size,color,stroke,pos,case}，原样存回 hooks.json；没有就是 null，后期走老样式。
    r.style = h && typeof h === 'object' && h.style && typeof h.style === 'object' && !Array.isArray(h.style) ? h.style : null;
    r.savedStyle = JSON.stringify(r.style);
    r.effDur = () => (r.dur ? r.dur / (r.speed || 1) : 0);
    r.hookFullLen = !!(h && typeof h === 'object' && h.hookFullLen === true);
    r.savedHookFullLen = r.hookFullLen;
    r.bgmDuck = !!(h && typeof h === 'object' && h.bgmDuck === true);
    r.savedBgmDuck = r.bgmDuck;
    r.preset = h && typeof h === 'object' && typeof h.preset === 'string' ? h.preset : '';
    r.savedPreset = r.preset;
    r.secs = h && typeof h === 'object' && Number(h.secs) > 0 ? Math.min(600, Math.max(0.5, Number(h.secs))) : (r.hookFullLen ? (r.effDur() || 30) : 3);
    r.start = h && typeof h === 'object' && Number(h.start) > 0 ? Math.max(0, Number(h.start)) : 0;
    r.arrowSecs = h && typeof h === 'object' && Number(h.arrowSecs) > 0 ? Math.min(60, Math.max(0.5, Number(h.arrowSecs))) : 3;
    // arrowStart < 0 = 还没拖过：按老规则贴片尾（max(钩子结束, 片长 - 箭头时长)，和 post_fx.py 的老逻辑一致），
    // 拖过一次就存成固定秒数，钩子再怎么拖都不再带着它动。
    r.arrowStart = h && typeof h === 'object' && h.arrowStart != null && Number.isFinite(Number(h.arrowStart)) ? Math.max(0, Number(h.arrowStart)) : -1;
    r.arrowSt = 0;
    r.arrowLen = 0;
    // 结尾箭头开关：hooks.json 里 arrow:false = 这条叠片时不加黄色箭头；没写或 true 就是老行为（有钩子就叠）。
    r.arrowOn = !(h && typeof h === 'object' && h.arrow === false);
    r.savedArrow = r.arrowOn;
    r.bgmStart = h && typeof h === 'object' && Number(h.bgmStart) > 0 ? Math.max(0, Number(h.bgmStart)) : 0;
    r.bgmSecs = h && typeof h === 'object' && Number(h.bgmSecs) > 0 ? Math.max(0.5, Number(h.bgmSecs)) : 0;
    // 口播配音：文件在 scripts/fx/voice/，voiceStart/voiceSecs 是它在成片里的位置，voiceText 是生成时用的文案。
    r.voiceFile = h && typeof h === 'object' && typeof h.voice === 'string' ? h.voice : '';
    r.voiceText = h && typeof h === 'object' && typeof h.voiceText === 'string' ? h.voiceText : '';
    r.voiceId = h && typeof h === 'object' && typeof h.voiceId === 'string' ? h.voiceId : '';
    r.voiceStart = h && typeof h === 'object' && Number(h.voiceStart) > 0 ? Math.max(0, Number(h.voiceStart)) : 0;
    r.voiceSecs = h && typeof h === 'object' && Number(h.voiceSecs) > 0 ? Math.max(0.5, Number(h.voiceSecs)) : 0;
    r.range = el('input', { type: 'range', min: '0.5', max: '60', step: '0.1', value: String(r.secs), style: 'width:200px;vertical-align:middle' });
    r.secsTxt = el('span', { className: 'muted', style: 'margin-left:8px' });
    r.hint = el('span', { className: 'muted', style: 'margin-left:8px' });
    // 时间轴上的每块左右各带一个把手：不画出来的话，「右缘 8px 改时长」既看不见也抓不准，
    // 用起来就只剩「拖整块改位置」。data-edge 由 hkDrag 读，决定这次拖的是起点还是终点。
    const edge = side => el('div', {
      'data-edge': side,
      title: side === 'left' ? '拖这里改起点（右端不动）' : '拖这里改时长',
      style: 'position:absolute;top:-3px;bottom:-3px;' + (side === 'left' ? 'left:0' : 'right:0')
        + ';width:7px;background:rgba(255,255,255,.45);cursor:ew-resize;'
        + (side === 'left' ? 'border-radius:4px 0 0 4px' : 'border-radius:0 4px 4px 0'),
    });
    r.hookSeg = el('div', { title: '文字钩子：拖块体改起点，拖左右两端的白条改起点/时长（可拉到片尾，铺满全片）', style: 'position:absolute;top:0;bottom:0;left:0;background:#3b82f6;border-radius:4px;cursor:grab' }, edge('left'), edge('right'));
    r.track = el('div', { style: 'position:relative;flex:1;height:12px;background:#2a3446;border-radius:4px' }, r.hookSeg);
    r.arrowBlk = el('div', { title: '结尾箭头：拖块体改出现时间，拖左右两端的白条改起点/时长（拉到 0 可铺满全片）', style: 'position:absolute;top:0;bottom:0;left:0;width:0;background:#d19a2e;border-radius:4px;cursor:grab;opacity:.95' }, edge('left'), edge('right'));
    r.arrowLane = el('div', { style: 'position:relative;flex:1;height:12px;background:#241c10;border:1px solid #3a2f1c;border-radius:4px' }, r.arrowBlk);
    r.bgmBlk = el('div', { title: '配乐：拖块体改切入点，拖左右两端的白条改起点/时长', style: 'position:absolute;top:0;bottom:0;left:0;width:0;background:#a8761a;border-radius:4px;cursor:grab' }, edge('left'), edge('right'));
    r.bgmLane = el('div', { style: 'position:relative;flex:1;height:12px;background:#241f16;border:1px solid #3a3324;border-radius:4px' }, r.bgmBlk);
    r.voiceBlk = el('div', { title: '配音：拖块体改切入点，拖左右两端的白条改起点/长度', style: 'position:absolute;top:0;bottom:0;left:0;width:0;background:#2f9e6e;border-radius:4px;cursor:grab' }, edge('left'), edge('right'));
    r.voiceLane = el('div', { style: 'position:relative;flex:1;height:12px;background:#16241d;border:1px solid #24402f;border-radius:4px' }, r.voiceBlk);
    // 每条轨左边一个 26px 的小标签：四条轨颜色接近，光看颜色分不出哪条是钩子哪条是箭头。
    const laneRow = (label, lane) => el('div', { style: 'display:flex;align-items:center;gap:6px;margin:4px 0 0' },
      el('span', { className: 'muted', style: 'font-size:11px;flex:none;width:26px;text-align:right' }, label), lane);
    r.trackRow = laneRow('钩子', r.track);
    r.arrowRow = laneRow('箭头', r.arrowLane);
    r.bgmRow = laneRow('配乐', r.bgmLane);
    r.voiceRow = laneRow('配音', r.voiceLane);
    r.bgmRow.style.display = 'none';
    r.voiceRow.style.display = 'none';
    r.trackRow.style.marginTop = '8px';
    r.tlTxt = el('div', { className: 'muted', style: 'font-size:11px;margin:3px 0 0' });
    r.renderTrack = () => {
      const dur = r.effDur() || 30;
      // 钩子最长到片尾：起点在 0 时就是整片都能铺满；超出剩余长度的旧数据在这里夹回来。
      const hmax = Math.max(0.5, dur - r.start);
      // 常驻全片时自动铺满当前变速后全长；否则只在量到真实时长时夹越界值。
      if (r.hookFullLen) {
        r.secs = Math.round(hmax * 10) / 10;
      } else if (r.dur && r.secs > hmax) {
        r.secs = Math.round(hmax * 10) / 10;
      }
      const pos = (s, len) => [Math.max(0, Math.min(100, s / dur * 100)).toFixed(2) + '%', Math.max(1.2, Math.min(100, len / dur * 100)).toFixed(2) + '%'];
      const [hl, hw] = pos(r.start, Math.min(r.secs, hmax));
      // 结尾箭头：每条可以选「不使用」，选了这条轨就不画，叠片时 post_fx 也不会加箭头。
      const showArrow = !!hkText(r) && r.arrowOn;
      r.trackRow.hidden = !hkText(r);
      r.arrowRow.hidden = !showArrow;
      if (r.arrowTip) r.arrowTip.textContent = r.arrowOn ? '' : '这条叠片时不加箭头';
      r.hookSeg.style.left = hl;
      r.hookSeg.style.width = hw;
      // 箭头：没拖过就贴片尾（老规则），拖过按存的秒数放；算出来的实际位置留在 r.arrowSt / r.arrowLen 上，
      // 拖动时拿它当基准 —— 老数据第一次拖，就从它现在显示的位置开始搬，不会跳。
      const aLen0 = Math.max(0.5, Math.min(r.arrowSecs || 3, dur));
      const aSt0 = r.arrowStart >= 0 ? r.arrowStart : Math.max(r.start + r.secs, dur - aLen0);
      r.arrowSt = Math.max(0, Math.min(aSt0, Math.max(0, dur - 0.5)));
      r.arrowLen = Math.max(0.5, Math.min(aLen0, dur - r.arrowSt));
      const [al, aw] = pos(r.arrowSt, r.arrowLen);
      r.arrowBlk.style.left = al;
      r.arrowBlk.style.width = aw;
      const hasBgm = !!r.bgm.value;
      r.bgmRow.style.display = hasBgm ? '' : 'none';
      let tl = hkText(r) ? '钩子 ' + r.start.toFixed(1) + '–' + (r.start + r.secs).toFixed(1) + ' 秒' : '';
      if (showArrow) tl += ' · 箭头 ' + r.arrowSt.toFixed(1) + '–' + (r.arrowSt + r.arrowLen).toFixed(1) + ' 秒';
      if (hasBgm) {
        const st = Math.min(r.bgmStart, Math.max(0, dur - 0.5));
        const ln = Math.max(0.5, Math.min(r.bgmSecs || (dur - st), dur - st));
        const [bl, bw] = pos(st, ln);
        r.bgmBlk.style.left = bl;
        r.bgmBlk.style.width = bw;
        tl += ' · 配乐 ' + st.toFixed(1) + '–' + Math.min(dur, st + ln).toFixed(1) + ' 秒';
      }
      const hasVoice = !!r.voiceFile;
      r.voiceRow.style.display = hasVoice ? '' : 'none';
      if (hasVoice) {
        const vst = Math.min(r.voiceStart, Math.max(0, dur - 0.5));
        const vln = Math.max(0.5, Math.min(r.voiceSecs || (dur - vst), dur - vst));
        const [vl, vw] = pos(vst, vln);
        r.voiceBlk.style.left = vl;
        r.voiceBlk.style.width = vw;
        tl += ' · 配音 ' + vst.toFixed(1) + '–' + Math.min(dur, vst + vln).toFixed(1) + ' 秒';
      }
      r.tlTxt.textContent = (tl + ' · 全长 ' + dur.toFixed(1) + ' 秒').replace(/^ · /, '') + (r.speed !== 1 && r.dur ? '（原片 ' + r.dur.toFixed(1) + ' 秒 × ' + r.speed + '）' : '') + (tl ? '（拖块体改位置，拖左右两端的白条改时长）' : '');
      r.range.max = String(Math.max(0.5, dur - r.start));
      // 拖块或改时长时把上面那条滑块带上，不然滑块的拇指停在旧秒数上，两边看起来像两套数。
      if (document.activeElement !== r.range) r.range.value = String(Math.min(r.secs, Number(r.range.max)));
      r.secsTxt.textContent = r.secs.toFixed(1) + ' 秒 · 全长 ' + (r.dur ? r.effDur().toFixed(1) : '?') + ' 秒';
      r.speedTxt.textContent = !r.dur ? '' : (r.speed === 1
        ? '原片 ' + r.dur.toFixed(1) + ' 秒'
        : '原片 ' + r.dur.toFixed(1) + ' 秒 → ' + r.effDur().toFixed(1) + ' 秒（配音、配乐不跟着加速）');
      const n = hkText(r).length;
      const need = n / 16;
      const short = need > 0 && r.secs + 0.05 < need;
      r.hint.textContent = !n ? '' : (short ? '⚠ 太短：' + n + ' 个字符至少 ' + need.toFixed(1) + ' 秒' : '字数读得完');
      r.hint.className = 'muted' + (short ? ' bad' : '');
    };
    r.range.addEventListener('input', () => {
      r.secs = Number(r.range.value);
      if (r.hookFullLen && r.dur && r.secs < Math.max(0.5, r.effDur() - r.start) - 0.15) {
        r.hookFullLen = false;
        if (r.fullLenCb) r.fullLenCb.checked = false;
      }
      r.renderTrack();
      hkSaveTiming(r);
    });
    r.fullLenCb = el('input', {
      type: 'checkbox',
      checked: r.hookFullLen,
      title: '勾上后钩子文字自动铺满整条成片时长（顶部常驻）',
      onchange: () => {
        r.hookFullLen = !!r.fullLenCb.checked;
        if (r.hookFullLen) { r.start = 0; r.secs = Math.round(Math.max(0.5, (r.effDur() || 30)) * 10) / 10; }
        r.renderTrack();
        hkRefresh(r);
        hkSummary();
      },
    });
    r.duckCb = el('input', {
      type: 'checkbox',
      checked: r.bgmDuck,
      title: '开启人声优先动态压低混音（基线压低约11dB + 2.2kHz人声让位 + sidechaincompress动态避让 + alimiter防爆音）',
      onchange: () => {
        r.bgmDuck = !!r.duckCb.checked;
        hkRefresh(r);
        hkSummary();
      },
    });
    r.presetBadge = el('span', { className: 'muted', style: 'font-size:12px;margin-left:6px' });
    r.syncPresetBadge = () => {
      const p = hkPresets.find(x => x.id === r.preset);
      r.presetBadge.textContent = r.preset ? ('预设：' + (p ? p.name : r.preset)) : '';
    };
    r.syncPresetBadge();
    r.hookSeg.addEventListener('pointerdown', ev => hkDrag(r, 'hook', ev));
    r.arrowBlk.addEventListener('pointerdown', ev => hkDrag(r, 'arrow', ev));
    r.bgmBlk.addEventListener('pointerdown', ev => hkDrag(r, 'bgm', ev));
    r.voiceBlk.addEventListener('pointerdown', ev => hkDrag(r, 'voice', ev));
    const gen = el('button', { className: 'fxrow-gen', onclick: async () => {
      if (hkBusy) return;
      if (hkText(r) && !confirm('这条已经有钩子文字，用 AI 重新生成会覆盖它。继续？')) return;
      await hkGenRows([r]);
    } }, window.sandboxMode ? '模拟写钩子' : 'AI 写钩子');
    // 配乐下拉：选项由 hkFillBgm 统一填，这里先放一个空的；选中的值在 hkLoad 里按已保存的 bgm 回填。
    r.bgm = el('select', { style: 'min-width:200px', onchange: () => {
      // 刚选上配乐时默认从 0 铺到结尾，时间轴上才有块可拖。
      if (r.bgm.value && !r.bgmSecs) r.bgmSecs = Math.max(0.5, (r.effDur() || 30) - r.bgmStart);
      hkRefresh(r);
      hkSummary();
    } });
    r.savedBgm = '';
    r.play = el('button', { className: 'sm', style: 'margin-left:6px', onclick: () => hkPlay(r.bgm.value) }, '试听');
    r.bgmOpenState = el('span', { className: 'muted', role: 'status', style: 'font-size:12px' });
    r.bgmOpen = el('button', { className: 'sm', title: '在资源管理器中选中当前配乐文件', onclick: async () => {
      if (r.bgmOpen.disabled) return;
      if (!r.bgm.value) return note(r.bgmOpenState, '先选一首配乐', '');
      r.bgmOpen.disabled = true;
      note(r.bgmOpenState, '', '');
      try {
        await post('/api/open-folder', { bgm: r.bgm.value });
        note(r.bgmOpenState, '已打开文件位置', 'ok');
      } catch (e) { note(r.bgmOpenState, '打开失败：' + e.message, 'bad'); }
      finally { r.bgmOpen.disabled = false; }
    } }, '打开文件位置');
    // 结尾箭头开关：按条选「不使用」，和配乐的「不加配乐」一样，选完记得点保存（也会算进未保存）。
    r.arrowSel = el('select', {
      style: 'min-width:200px',
      title: '片尾那个黄色下箭头要不要叠。选「不使用」就是这条只出钩子文字，不加箭头；改完点右上「保存改动」',
      onchange: () => { r.arrowOn = r.arrowSel.value !== 'off'; hkRefresh(r); hkSummary(); },
    }, el('option', { value: 'on' }, '使用（片尾黄色箭头）'), el('option', { value: 'off' }, '不使用'));
    r.arrowSel.value = r.arrowOn ? 'on' : 'off';
    r.arrowTip = el('span', { className: 'muted', style: 'margin-left:8px;font-size:12px' });
    // 配音：音色 + 文案 + 生成/试听/清除。音色列表在 读取已审核成片 时统一拉（/api/el/voices）。
    r.voiceSel = el('select', { style: 'min-width:200px', onchange: () => { r.voiceIdIn.value = ''; } });
    // 音色列表读不到（密钥缺 voices_read）时还能手填 id：ElevenLabs 的音色页地址里就有一段 id。
    r.voiceIdIn = el('input', { placeholder: '或手填音色 id', style: 'width:190px', value: hkActiveVoice(r.voiceId), oninput: () => { r.voiceSel.value = ''; } });
    r.voiceTa = el('textarea', { placeholder: '口播文案：点「生成配音」会把这句念出来（中文/英文/意语都行）', style: 'min-height:44px;margin-top:4px', maxLength: 600 });
    r.voiceTa.value = r.voiceText || '';
    r.voiceSt = el('span', { className: 'muted', style: 'margin-left:8px;font-size:12px' });
    r.voiceBtn = modeEl('button', { className: 'sm', onclick: () => hkGenVoice(r) }, '生成配音', '模拟生成配音');
    r.voiceAiBtn = modeEl('button', { className: 'sm', title: '按产品名、说明和这条成片的提示词写一句口播文案，填进下面的框，不自动合成', onclick: () => hkGenVoiceScript(r) }, 'AI 写文案', '模拟写文案');
    r.voicePlayBtn = el('button', { className: 'sm', onclick: () => hkPlayVoice(r) }, '试听配音');
    r.voiceClr = el('button', { className: 'sm', onclick: () => hkClearVoice(r) }, '清除配音');
    // 配音文件：自己在 ElevenLabs 官网或别处生成的口播，上传进 scripts/fx/voice/ 后在这里选，
    // 不用非走 API 合成（免费账号用 library voice 会被接口拒）。选中就把文件真实时长写进 voiceSecs。
    r.voiceFileSel = el('select', { style: 'min-width:240px', title: '自己生成的配音（mp3/m4a/wav/aac/ogg/flac）上传后在这里选；选中会按文件的真实时长填进时间轴', onchange: () => hkPickVoiceFile(r) });
    r.voiceUpIn = el('input', { type: 'file', accept: '.mp3,.m4a,.wav,.aac,.ogg,.flac,audio/*', multiple: 'multiple', style: 'display:none' });
    r.voiceUpIn.addEventListener('change', () => hkUploadVoice(r));
    r.voiceUpBtn = el('button', { className: 'sm', title: '上传你自己生成的配音，存进 scripts/fx/voice/，之后每条成片都能选', onclick: () => r.voiceUpIn.click() }, '上传配音');
    r.voiceFileSt = el('span', { className: 'muted', style: 'margin-left:8px;font-size:12px' });
    // 变速：只改原片（画面 + 原声），钩子/箭头/配乐/配音的时间都按变速后的时间轴算。
    // 和配乐一样属于「保存改动」的一部分，不点保存不会写进 hooks.json，叠加前也会被未保存检查拦住。
    r.speedSel = el('select', {
      title: '先把原片（画面和原声）加减速，再叠钩子、配音、配乐。配音和配乐不跟着变速：加速后配音可能比片子长，超出的部分会被截掉；钩子/箭头/音频的时间按变速后的时间轴算',
      onchange: () => {
        r.speed = Number(r.speedSel.value) || 1;
        hkClampTiming(r);
        hkRefresh(r);
        hkSummary();
      },
    }, HK_SPEEDS.map(x => el('option', { value: String(x) }, hkSpeedTxt(x))));
    // hooks.json 里万一存了不在列表里的倍数（手改的），也得能显示出来，不然下拉是空的。
    if (!HK_SPEEDS.includes(r.speed)) r.speedSel.append(el('option', { value: String(r.speed) }, hkSpeedTxt(r.speed)));
    r.speedSel.value = String(r.speed);
    r.speedTxt = el('span', { className: 'muted', style: 'margin-left:8px;font-size:12px' });
    // 文字样式行：AI 写钩子时按这条视频一起定的样式显示在这里，可以逐项改；全留「默认」= 不存样式，后期走老样式（雅黑粗体、白字黑边、偏上）。
    // 钩子里有中文时字体不生效（这些字体没有中文字形），颜色、字号、位置照常。
    r.styleSels = {};
    r.styleSync = () => { HK_STYLE_KEYS.forEach(k => { r.styleSels[k[0]].value = (r.style && r.style[k[0]]) || ''; }); };
    const styleChange = () => {
      const o = {};
      HK_STYLE_KEYS.forEach(k => { if (r.styleSels[k[0]].value) o[k[0]] = r.styleSels[k[0]].value; });
      r.style = Object.keys(o).length ? o : null;
      hkRefresh(r);
      hkSummary();
    };
    r.styleRow = el('div', { className: 'row', style: 'align-items:center;margin-top:6px;flex-wrap:wrap;gap:4px' }, el('span', { className: 'muted', title: '每条按自己的内容和风格定字体、字号、颜色、描边、位置。留「默认」就是老样式；钩子里有中文时字体不生效' }, '文字样式'));
    HK_STYLE_KEYS.forEach(k => {
      r.styleSels[k[0]] = el('select', { title: k[1], onchange: styleChange, style: 'width:auto' }, k[2].map(o => el('option', { value: o[0] }, k[1] + '：' + o[1])));
      r.styleRow.append(r.styleSels[k[0]]);
    });
    r.styleSync();
    // 卡片头：编号做成等宽 chip、状态做成彩色胶囊，「AI 写钩子」推到最右。卡片底色和左侧状态色条在
    // 样式表（.fxrow / .fxrow.st-*）里，状态由 hkRefresh 按「已发布 / 待写钩子 / 未保存 / 已保存」刷。
    // 原来卡片是透明底、和父卡片同色，只靠 1px 边框分界，一屏十几条滚下来分不清哪块是哪条。
    r.stateChip = el('span', { className: 'fxrow-st todo' }, '待写钩子');
    r.productTag = el('span', { className: 'muted' });
    r.productBtn = el('button', { className: 'ghost sm', onclick: () => hkEditProduct(r) }, '补记产品');
    hkProductPaint(r);
    if (v.published) r.stateChip.title = '已发布过，不建议再处理';
    r.box = el('div', { className: 'fxrow st-todo' },
      el('div', { className: 'fxrow-hd' }, r.cb, el('strong', { className: 'fxrow-id', title: v.id }, v.label || v.id), r.stateChip, r.presetBadge, gen),
      el('div', { className: 'row', style: 'align-items:center;margin:6px 0;flex-wrap:wrap' }, r.productTag, r.productBtn,
        v.source === 'external_upload' ? el('span', { className: 'muted' }, '外部上传 · ' + v.original_name) : null),
      r.ta, r.tag,
      el('div', { className: 'row', style: 'align-items:center;margin-top:6px' }, el('span', { className: 'muted' }, '原片变速'), r.speedSel, r.speedTxt),
      r.styleRow,
      el('div', { className: 'row', style: 'align-items:center;margin-top:6px;flex-wrap:wrap' }, el('span', { className: 'muted' }, '配乐'), r.bgm, r.play, r.bgmOpen, el('label', { className: 'muted', style: 'display:inline-flex;align-items:center;gap:4px;margin-left:8px;font-size:12px' }, r.duckCb, '人声优先压低混音'), r.bgmOpenState),
      el('div', { className: 'row', style: 'align-items:center;margin-top:6px' }, el('span', { className: 'muted' }, '结尾箭头'), r.arrowSel, r.arrowTip),
      el('div', { className: 'row', style: 'align-items:center;margin-top:6px;flex-wrap:wrap' }, el('span', { className: 'muted' }, '钩子显示'), r.range, r.secsTxt, el('label', { className: 'muted', style: 'display:inline-flex;align-items:center;gap:4px;margin-left:8px;font-size:12px' }, r.fullLenCb, '常驻全片'), r.hint),
      el('div', { className: 'row', style: 'align-items:center;margin-top:6px' }, el('span', { className: 'muted' }, '配音'), r.voiceSel, r.voiceIdIn, r.voiceAiBtn, r.voiceBtn, r.voicePlayBtn, r.voiceClr, r.voiceSt),
      el('div', { className: 'row', style: 'align-items:center;margin-top:6px' }, el('span', { className: 'muted' }, '配音文件'), r.voiceFileSel, r.voiceUpBtn, r.voiceUpIn, r.voiceFileSt),
      r.voiceTa,
      r.trackRow, r.arrowRow, r.bgmRow, r.voiceRow, r.tlTxt, r.st);
    return r;
  }
  const oldMarketList = el('details', { className: 'ux-fold', hidden: true });
  function showUnassignedVideos(files) {
    oldMarketList.textContent = '';
    oldMarketList.hidden = !files.length;
    if (!files.length || !workflowMarket) return;
    const picker = el('select', { 'aria-label': '未标国家的成片' }, ...files.map(v =>
      el('option', {value: v.id}, (v.label ? v.label + ' · ' : '') + v.id)));
    const preview = el('video', { controls: true, preload: 'none', style: 'max-width:240px;max-height:260px' });
    const update = () => { preview.src = '/api/local/video/' + encodeURIComponent(picker.value); };
    picker.onchange = update;
    update();
    const bind = el('button', { onclick: async () => {
      const id = picker.value;
      if (!confirm('已核对这条成片 ' + id + ' 的口播和字幕适用于' + workflowMarket.name + '（' + workflowMarket.lang + '）？')) return;
      bind.disabled = true;
      try {
        await post('/api/pub/video-market', {id, market: marketKey});
        await hkLoad();
      } catch (e) { note(hkState, e.message, 'bad'); }
      finally { bind.disabled = false; }
    } }, '归入' + workflowMarket.name);
    oldMarketList.append(el('summary', null, '未标国家的旧成片（' + files.length + '）'),
      el('div', {className:'row'}, picker, bind), preview);
  }
  async function hkLoad(importedIds) {
    if (hkLoading || (hkBusy && !importedIds)) return;
    hkLoading = true;
    hkLoadBtn.disabled = true;
    hkUploadBtn.disabled = true;
    note(hkState, '读取中…');
    try {
      const vr = await api('/api/pub/videos');
      const hr = await api('/api/pub/hooks');
      const saved = (hr && hr.hooks) || {};
      // 上传后只初始化新卡片。已有卡片仍使用原来的输入框、未保存的口播文案和时间轴。
      const existing = new Map(importedIds ? hkRows.map(r => [r.v.id, r]) : []);
      const fresh = [];
      hkRows.length = 0;
      hkList.textContent = '';
      // 只列「审核过」的成片：审核记录 = approved.json 的 at（点「已审核」的时间）。
      // 审核时间缺失或为零的成片不进入此页。
      // 老服务不返回 approvedAt 字段时（整批都没有这个键）按老行为全列，免得页面突然空掉。
      const allFiles = vr.files || [];
      const hasReviewField = allFiles.some(v => v.approvedAt !== undefined);
      const isReviewed = v => !hasReviewField || Number(v.approvedAt) > 0;
      hkNoReview = hasReviewField ? allFiles.filter(v => v.market === marketKey && !isReviewed(v)).length : 0;
      const reviewed = allFiles.filter(isReviewed);
      showUnassignedVideos(reviewed.filter(v => !v.market));
      const videos = reviewed.filter(v => marketKey && v.market === marketKey);
      if (importedIds) videos.sort((a, b) => Number(importedIds.has(b.id)) - Number(importedIds.has(a.id)));
      for (const v of videos) {
        const r = existing.get(v.id) || hkBuild(v, saved);
        if (!existing.has(v.id)) fresh.push(r);
        hkRows.push(r);
        hkList.append(r.box);
        hkRefresh(r);
      }
      // 配乐名单和成片一起读：每条下拉按 hooks.json 里已存的 bgm 回填；存过但文件已经不在库里的，下拉落到「不加配乐」，保存时会清掉。
      try {
        const br = await api('/api/fx/bgm');
        hkBgm = (br && br.files) || [];
      } catch (e) {
        hkBgm = [];
        note(hkBgmState, '配乐名单没读到：' + e.message, 'bad');
      }
      try {
        const pr = await api('/api/fx/presets');
        hkPresets = (pr && Array.isArray(pr.presets)) ? pr.presets : [];
      } catch (e) {
        hkPresets = [];
      }
      hkFillPresets();
      await hkLoadVoiceFiles();
      fresh.forEach(r => {
        const h = saved[r.v.id];
        const want = h && typeof h === 'object' && typeof h.bgm === 'string' ? h.bgm : '';
        hkFillBgm(r.bgm, want);
        r.savedBgm = r.bgm.value;
        if (r.syncPresetBadge) r.syncPresetBadge();
        hkFillVoiceFiles(r.voiceFileSel, r.voiceFile);
        hkRefresh(r);
      });
      hkPaintBgmList();
      // 筛选：先把每条成片的产品名取回来，hkApplyLimit 才能按产品筛；取不到就全部归「未记录」。
      await hkLoadProducts();
      if (importedIds) {
        const imported = hkRows.filter(r => importedIds.has(r.v.id));
        if (fxProdSel.value && imported.some(r => (r.prod || '未记录') !== fxProdSel.value)) fxProdSel.value = '';
        if (fxStateSel.value && imported.some(r => !!hkText(r) !== (fxStateSel.value === 'done'))) fxStateSel.value = '';
        if (fxPubSel.value && imported.some(r => !!r.v.published !== (fxPubSel.value === 'yes'))) fxPubSel.value = '';
        if (Number(fxCountSel.value) < imported.length) fxCountSel.value = 'all';
        hkRows.forEach(r => { r.cb.checked = importedIds.has(r.v.id); });
        hkApplyBtn.hidden = true;
      }
      hkApplyLimit();
      hkLoadVoices().catch(() => {});
      note(hkState, hkRows.length ? '' : (hkNoReview
        ? '本国还没有审核过的成片。另有 ' + hkNoReview + ' 条成片没有审核记录，不显示；在「最近任务」里点一次「已审核」后才会出现在这里。'
        : '本国还没有待编辑成片。可以批量上传成片、在「最近任务」审核视频，或为旧成片补记国家。'));
      // 拿每条成片的真实时长，轨道条才能按比例画；拿不到就按 30 秒估，不影响拖动和保存。
      try {
        const dr = await api('/api/fx/durations');
        const dmap = new Map(((dr && dr.items) || []).map(x => [x.id, x]));
        hkRows.forEach(r => {
          const it = dmap.get(r.v.id);
          r.dur = hkOriginalDuration(r.v, it?.dur || r.dur);
          r.renderTrack();
        });
      } catch (e) {
        hkRows.forEach(r => r.renderTrack());
      }
      hkSummary();
      return true;
    } catch (e) {
      note(hkState, '读取失败：' + e.message, 'bad');
    } finally {
      hkLoading = false;
      hkLoadBtn.disabled = false;
      hkUploadBtn.disabled = false;
      hkBarSync();
    }
  }
  async function hkSave() {
    const items = hkRows.filter(hkDirty).map(r => ({ id: r.v.id, label: r.v.label || '', hook: hkText(r), source: r.src === 'ai' ? 'ai' : 'manual', speed: r.speed, style: r.style || null, arrow: r.arrowOn, hookFullLen: !!r.hookFullLen, bgmDuck: !!r.bgmDuck, ...(r.preset ? { preset: r.preset } : {}), bgm: r.bgm.value, secs: r.secs, start: r.start, arrowSecs: r.arrowSecs, ...(r.arrowStart >= 0 ? { arrowStart: r.arrowStart } : {}), bgmStart: r.bgmStart, bgmSecs: r.bgmSecs, ...(r.voiceFile ? { voice: r.voiceFile, voiceText: String(r.voiceTa.value || '').trim(), voiceId: r.voiceId || '', voiceStart: r.voiceStart, voiceSecs: r.voiceSecs } : {}) }));
    if (!items.length) return note(hkState, '没有改动，不用保存', '');
    try {
      const x = await post('/api/pub/hooks', { items: items, market: mktSel.value });
      const saved = new Map(items.map(i => [i.id, i]));
      for (const r of hkRows) {
        const item = saved.get(r.v.id);
        if (!item) continue;
        r.hasFx = !!(item.hook || item.speed !== 1 || item.bgm || item.voice || item.hookFullLen || item.bgmDuck || item.preset || (r.hasFx && !r.saved));
        r.saved = item.hook;
        r.savedBgm = item.bgm;
        r.savedSpeed = item.speed;
        r.savedStyle = JSON.stringify(item.style);
        r.savedArrow = item.arrow !== false;
        r.savedHookFullLen = !!item.hookFullLen;
        r.savedBgmDuck = !!item.bgmDuck;
        r.savedPreset = item.preset || '';
        hkRefresh(r);
      }
      hkSummary();
      note(hkState, '已保存 ' + items.length + ' 条改动到 scripts/fx/hooks.json（文件里现共 ' + x.total + ' 条）。还没有动任何成片，叠到成片上用下面的两个按钮。', 'ok');
    } catch (e) {
      note(hkState, '保存失败：' + e.message, 'bad');
    }
  }
  // 工具条。原来七个按钮平铺一行，看不出主次，而且有两处是真重复：
  //   · 全勾 / 全不勾 是同一个开关的两个方向 → 合成一个「全选」复选框，半勾状态用 indeterminate 表示；
  //   · 「勾选未发布且还没钩子的」是「全选」的过滤版，不是同级动作 → 降成次级按钮「勾选待写钩子」；
  //   · 刷新音色 和 读取已审核成片 都是拉数据，而读取成片本来就会顺带拉一次音色 → 音色降成 ghost 小按钮；
  //   · 「给勾选的生成初稿」和卡片里的「AI 生成」是同一个动作的两个范围 → 统一叫「AI 写钩子」/「批量写钩子」；
  //   · 「审核完了，保存」把流程写进了按钮名，而且要按下去才知道有没有改动 → 改成「保存改动 · N」，
  //     没改动就禁用，数字就是待保存的条数。
  // 全选/勾选待写的只作用于「看得见」的行：被条数筛掉的条目如果也勾上，页面上看不见，
  // 预览和生成却会把它带走，等于偷偷处理了没审的成片。
  const hkLoadBtn = el('button', { onclick: () => hkLoad(), title: '读取已审核和外部上传的成片，同时加载配乐和音色' }, '读取已审核成片');
  const hkUploadInput = el('input', { type: 'file', id: 'fxVideoFiles', accept: '.mp4,.m4v,.mov,.webm,.mkv', multiple: true, hidden: true, onchange: hkUploadVideos });
  const hkUploadBtn = el('button', { onclick: () => hkUploadInput.click(), title: '按本批国家和当前产品导入视频。支持 MP4、M4V、MOV、WebM、MKV，每个文件最多 120 MB。' }, '批量上传成片');
  const hkUploadSummary = el('summary', { 'aria-live': 'polite' });
  const hkUploadFiles = el('ul', { style: 'max-height:13em;overflow:auto;padding-left:22px' });
  const hkUploadReport = el('details', { className: 'ux-fold', id: 'fxVideoImportResults', hidden: true }, hkUploadSummary, hkUploadFiles);
  async function hkUploadVideos() {
    const files = Array.from(hkUploadInput.files || []);
    hkUploadInput.value = '';
    if (!files.length || hkBusy || hkLoading) return;
    if (!workflowMarket) return note(hkState, '请先选择本批国家。', 'bad');
    const product = pgProductContext({ title: pgTitle.value, desc: pgDesc.value });
    const importedIds = new Set();
    let duplicates = 0;
    let failed = 0;
    let selected = 0;
    hkUploadReport.hidden = false;
    hkUploadReport.open = true;
    hkUploadFiles.textContent = '';
    hkSetBatchBusy(true);
    try {
      for (const [i, file] of files.entries()) {
        hkUploadSummary.textContent = '正在导入 ' + (i + 1) + ' / ' + files.length + ' · ' + file.name;
        try {
          if (file.size > 120 * 1024 * 1024) throw new Error('文件超过 120 MB');
          const body = new FormData();
          body.set('file', file);
          body.set('market', workflowMarket.key);
          if (product) body.set('product_context', JSON.stringify(product));
          const result = await api('/api/pub/videos/import', { method: 'POST', body });
          if (!result?.ok || !result.id || !result.label) throw new Error('服务未返回成片编号，请检查工作台服务版本');
          importedIds.add(result.id);
          if (result.duplicate) duplicates++;
          hkUploadFiles.append(el('li', null, el('strong', null, result.label), ' · ' + file.name + (result.duplicate ? '（已导入）' : '')));
        } catch (e) {
          failed++;
          hkUploadFiles.append(el('li', { className: 'bad' }, file.name + ' · ' + e.message));
        }
      }
      if (importedIds.size) {
        stLoaded = false;
        hkUploadSummary.textContent = '正在读取本批成片…';
        if (await hkLoad(importedIds)) selected = hkSelected().filter(r => importedIds.has(r.v.id)).length;
      }
    } finally { hkSetBatchBusy(false); }
    const counts = ['新增 ' + (files.length - failed - duplicates) + ' 个'];
    if (duplicates) counts.push('已导入 ' + duplicates + ' 个');
    if (failed) counts.push('失败 ' + failed + ' 个');
    if (selected) counts.push('已勾选 ' + selected + ' 条，可批量编辑');
    if (selected < importedIds.size) counts.push('部分成片未载入，可重新读取');
    hkUploadSummary.textContent = counts.join(' · ');
  }
  const hkVoicesBtn = el('button', { className: 'ghost sm', onclick: () => hkLoadVoices(true), title: '只有音色下拉是空的、或者还是旧的时才需要点：强制重拉 配音服务的音色名单' }, '刷新音色');
  const hkSelAll = el('input', { type: 'checkbox', title: '勾选 / 取消当前显示的所有成片', onchange: () => {
    const on = hkSelAll.checked;
    hkRows.forEach(r => { if (!r.box.hidden) r.cb.checked = on; });
    hkBarSync();
  } });
  const hkSelTxt = el('span', { className: 'fxnum' });
  const hkPickBtn = el('button', { className: 'ghost sm', title: '把「还没发布、也还没写钩子」的可见成片打勾；已发布过的不动', onclick: () => {
    hkRows.forEach(r => { r.cb.checked = !r.box.hidden && !r.v.published && !hkText(r); });
    hkBarSync();
  } }, '勾选待写钩子');
  const hkGenBtn = el('button', { onclick: () => {
    const rows = hkRows.filter(r => r.cb.checked);
    if (rows.some(hkText) && !confirm('勾选的成片里有已经写了钩子的，重新生成会覆盖它们。继续？')) return;
    hkGenRows(rows);
  } }, '批量写钩子');
  const hkSaveBtn = el('button', { className: 'primary', title: '把钩子文字、原片变速和配乐写进 scripts/fx/hooks.json；不改成片（时间轴和配音是改完当场单独存的）', onclick: hkSave }, '保存改动');
  // 剪映交付包：剪映 11 的草稿加密，程序写不进去，所以导出「成片 + 钩子字幕 .srt + 说明 + timeline.json」，
  // 在剪映里 1 分钟拖进去对齐。和下面的「叠加」二选一：要走剪映精修就不用叠加（叠加会改写 output 里的成片）。
  const hkPackOpen = el('button', { hidden: true, onclick: async () => {
    try { await post('/api/open-folder', { dir: hkPackOpen.dataset.dir }); } catch (e) { note(hkFxState, '打开失败：' + e.message, 'bad'); }
  } }, '打开剪映包文件夹');
  const hkPackBtn = el('button', { onclick: async () => {
    if (!(await fxCapable())) return note(hkFxState, '本机服务还是旧版（改完没重启），没有这个导出接口。先确认没有任务运行后执行「启动工作台.cmd stop video」，再双击「启动工作台.cmd」，再刷新页面。', 'bad');
    const t = hkFxTarget();
    if (!t) return;
    hkPackBtn.disabled = true;
    note(hkFxState, '正在导出剪映包…（成片用硬链接，不占空间）');
    try {
      await hkFlushTiming();
      const x = await post('/api/fx/pack', { ids: t.ids, market: mktSel.value });
      note(hkFxState, '已导出 ' + x.files + ' 条到 ' + x.dir + '（字幕 ' + x.srt + ' 条）' + (t.noHook ? '；另 ' + t.noHook + ' 条勾选的还没写钩子，只导了成片' : '') + '。点右边「打开剪映包文件夹」，按里面的「说明.txt」拖进剪映。', 'ok');
      hkPackOpen.dataset.dir = x.dir;
      hkPackOpen.hidden = false;
    } catch (e) {
      note(hkFxState, '导出失败：' + e.message, 'bad');
    } finally {
      hkPackBtn.disabled = false;
    }
  } }, '导出剪映包（字幕+说明）');
  // 显示条数：只影响列表里显示多少条（按文件时间取最新的 N 条），不改已读出的数据。
  // 被藏起来的行会顺手取消勾选，免得看不见的条目被「生成初稿」「预览」「叠加」带走。
  // 选择记在 localStorage，下次打开还是这个数。
  const FX_COUNT_KEY = 'fxShowCount';
  const fxCountSel = el('select', { id: 'fxShowCount', style: 'min-width:110px', onchange: () => {
    try { localStorage.setItem(FX_COUNT_KEY, fxCountSel.value); } catch (e) {}
    hkApplyLimit();
  } }, [['10', '10 条'], ['20', '20 条'], ['50', '50 条'], ['100', '100 条'], ['all', '全部']]
    .map(([v, t]) => el('option', { value: v }, t)));
  let savedCount = '';
  try { savedCount = localStorage.getItem(FX_COUNT_KEY) || ''; } catch (e) {}
  // 未保存偏好时默认显示 10 条。
  fxCountSel.value = ['10', '20', '50', '100', 'all'].includes(savedCount) ? savedCount : '10';
  // 筛选：按产品、按「已做 / 未做」（已做 = 写了钩子文字）。先筛再取前 N 条，
  // 所以选了某个产品，看到的是这个产品最新的 N 条。产品名取自任务记录（POST /api/videos/meta，
  // 和「最近任务」的产品筛选同一个接口），查不到记录的归「未记录」。选择记进 localStorage。
  // 只在读取、切筛选、切条数时重算；在卡片里改字不会让这张卡立刻消失。
  const FX_PROD_KEY = 'fxProd.' + marketKey;
  const FX_STATE_KEY = 'fxState';
  const fxProdSel = el('select', { id: 'fxShowProd', style: 'min-width:150px', onchange: () => {
    try { localStorage.setItem(FX_PROD_KEY, fxProdSel.value); } catch (e) {}
    hkApplyLimit();
  } }, el('option', { value: '' }, '全部产品'));
  const fxStateSel = el('select', { id: 'fxShowState', style: 'min-width:130px', onchange: () => {
    try { localStorage.setItem(FX_STATE_KEY, fxStateSel.value); } catch (e) {}
    hkApplyLimit();
  } }, [['', '全部状态'], ['todo', '未做（没钩子）'], ['done', '已做（有钩子）']].map(([v, t]) => el('option', { value: v }, t)));
  let savedState = '';
  try { savedState = localStorage.getItem(FX_STATE_KEY) || ''; } catch (e) {}
  fxStateSel.value = ['todo', 'done'].includes(savedState) ? savedState : '';
  // 发布筛选：审核过的成片里再按「发布过 / 没发布过」分。发布过 = 有进行中的灵途
  // 发布记录，或在「其他渠道已发布」清单里（服务端 published 字段）；只影响显示，不改任何记录。
  const FX_PUB_KEY = 'fxPubState';
  const fxPubSel = el('select', { id: 'fxShowPub', style: 'min-width:120px', onchange: () => {
    try { localStorage.setItem(FX_PUB_KEY, fxPubSel.value); } catch (e) {}
    hkApplyLimit();
  } }, [['', '全部'], ['yes', '发布过'], ['no', '没发布过']].map(([v, t]) => el('option', { value: v }, t)));
  let savedPub = '';
  try { savedPub = localStorage.getItem(FX_PUB_KEY) || ''; } catch (e) {}
  fxPubSel.value = ['no', 'yes'].includes(savedPub) ? savedPub : '';
  // 不用 fxnum 这个类：工具条里「已勾 N/M」就是 fxnum，测试和样式都按类名取第一个，共用会互相抢。
  const fxMatchTxt = el('span', { className: 'fxmatch' });
  // 产品下拉：选项 = 这批成片实际带的产品名 + 数量；上次选的产品这一轮没出现也留在选项里，
  // 免得刷新一次筛选就被悄悄改回「全部产品」。
  function hkPaintProds() {
    let keep = fxProdSel.value;
    if (!keep) { try { keep = localStorage.getItem(FX_PROD_KEY) || ''; } catch (e) {} }
    const cnt = new Map();
    hkRows.forEach(x => { const p = x.prod || '未记录'; cnt.set(p, (cnt.get(p) || 0) + 1); });
    const names = [...new Set([...cnt.keys(), keep])].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh'));
    fxProdSel.textContent = '';
    fxProdSel.append(el('option', { value: '' }, '全部产品（' + hkRows.length + '）'));
    names.forEach(p => fxProdSel.append(el('option', { value: p }, p + '（' + (cnt.get(p) || 0) + '）')));
    fxProdSel.value = names.includes(keep) ? keep : '';
  }
  // 一次请求拿回所有成片的产品名；接口不通（旧服务）就全部当「未记录」，不影响读取成片。
  async function hkLoadProducts() {
    let map = {};
    try {
      const x = await post('/api/videos/meta', { ids: hkRows.map(r => r.v.id) });
      map = (x && x.map) || {};
    } catch (e) {}
    hkRows.forEach(r => {
      const item = map[r.v.id] || r.v;
      r.product_context = pgProductContext(item.product_context, item.product);
      r.prod = r.product_context ? r.product_context.title : '';
      hkProductPaint(r);
    });
    hkPaintProds();
  }
  // 工具条上的数字：勾了几条、几条没保存。勾选、改字、切「显示条数」都要跟着变，否则按钮上的
  // 数字会停在页面刚打开时的样子（原来「有没有改动」只写在 hkSum 那段小字里，要按保存才知道空转）。
  function hkBarSync() {
    const vis = hkRows.filter(r => !r.box.hidden);
    const on = vis.filter(r => r.cb.checked).length;
    hkSelAll.checked = vis.length > 0 && on === vis.length;
    hkSelAll.indeterminate = on > 0 && on < vis.length;
    hkSelAll.disabled = !vis.length;
    hkSelTxt.textContent = vis.length ? '已勾 ' + on + '/' + vis.length : '';
    hkPickBtn.disabled = !vis.length;
    hkGenBtn.disabled = !on;
    const hookAction = window.sandboxMode ? '模拟写钩子' : '批量写钩子';
    hkGenBtn.textContent = on ? hookAction + ' · ' + on : hookAction;
    const dirty = hkRows.filter(hkDirty).length;
    hkSaveBtn.disabled = !dirty;
    hkSaveBtn.textContent = dirty ? '保存改动 · ' + dirty : '保存改动';
    hkBatchCount.textContent = '已勾选 ' + on + ' 条';
    hkBatchAll.checked = hkSelAll.checked;
    hkBatchAll.indeterminate = hkSelAll.indeterminate;
    hkBatchAll.disabled = !vis.length || hkBusy || hkLoading;
    hkBatchSave.disabled = !on || hkBusy || hkLoading || ![hkBatchSpeed, hkBatchBgm, hkBatchFile, hkBatchArrow].some(s => s.value);
    hkBatchVoice?.setDisabled(!on || hkBusy || hkLoading);
    if (typeof hkPresetSyncLabel === 'function') hkPresetSyncLabel();
  }
  // 先按产品、已做/未做、发布过/没发布过筛，再从筛出来的里取前 N 条（列表本来就是按审核先后倒序，所以是最新的 N 条）。
  // 已做 = 钩子框里有字，和卡片的「待写钩子」状态一致；已发布但没钩子的仍算未做。
  // 没被选中的行一律取消勾选，免得看不见的成片被预览、叠加、批量写钩子带走。
  function hkApplyLimit() {
    const n = fxCountSel.value === 'all' ? Infinity : Number(fxCountSel.value) || 10;
    const wantProd = fxProdSel.value;
    const wantSt = fxStateSel.value;
    const wantPub = fxPubSel.value;
    let matched = 0;
    let shown = 0;
    hkRows.forEach(r => {
      const hasHook = !!hkText(r);
      const okProd = !wantProd || (r.prod || '未记录') === wantProd;
      const okSt = !wantSt || (wantSt === 'done' ? hasHook : !hasHook);
      const okPub = !wantPub || (wantPub === 'yes' ? !!r.v.published : !r.v.published);
      const hit = okProd && okSt && okPub;
      if (hit) matched++;
      const on = hit && shown < n;
      if (on) shown++;
      r.box.hidden = !on;
      if (!on && r.cb.checked) r.cb.checked = false;
    });
    fxMatchTxt.textContent = hkRows.length ? (matched ? '符合 ' + matched + ' 条，显示 ' + shown + ' 条' : '没有符合筛选的成片') : '';
    if (hkBarOn) hkBarSync();
  }
  // 配乐区：上传的音频存 scripts/fx/bgm/，名单给每条成片的下拉用。试听直接放文件，不走 ffmpeg。
  const hkBgmState = el('p', { className: 'muted' });
  const hkBgmList = el('div', { className: 'row', style: 'flex-wrap:wrap;gap:6px;margin:6px 0' });
  let hkPlayer = null;
  // 每个文件一个名字按钮（点击试听）+ 一个 ✕（删文件）。删之前按当前行的选择数一遍
  // 有多少条在用，确认后才带 force=1；服务端还会再数一遍 hooks.json。
  const hkDelBtn = (kind, name) => el('button', {
    className: 'sm', title: '删掉这个文件（不能撤回）', style: 'color:#e06c6c;padding:0 6px;line-height:1.1',
    onclick: () => hkDelAudio(kind, name),
  }, '✕');
  function hkPaintBgmList() {
    hkBatchAudioOptions(hkBatchBgm, hkBgm, '移除配乐');
    hkBgmList.textContent = '';
    if (!hkBgm.length) { hkBgmList.append(el('span', { className: 'muted' }, '还没有配乐。点「上传配乐」选一首，之后每条成片都能选它。')); return; }
    hkBgm.forEach(f => hkBgmList.append(el('span', { style: 'display:inline-flex;align-items:center;gap:2px' },
      el('button', { className: 'sm', onclick: () => hkPlay(f.name) }, f.name),
      hkDelBtn('bgm', f.name))));
  }
  function hkPlay(name) {
    if (!name) return note(hkBgmState, '先选一首配乐再试听', '');
    if (hkPlayer) { hkPlayer.pause(); hkPlayer = null; }
    hkPlayer = new Audio('/api/fx/bgm/' + encodeURIComponent(name));
    hkPlayer.volume = Number(hkVol.value) || 0.2;
    hkPlayer.play().then(() => note(hkBgmState, '正在播放 ' + name + '（点别的试听会停掉这首）', 'ok')).catch(e => note(hkBgmState, '播放失败：' + e.message, 'bad'));
  }
  let hkVoiceAudio = null;
  function hkPlayVoice(r) {
    if (!r.voiceFile) return note(r.voiceSt, '这条还没有配音，先生成或上传', '');
    if (hkVoiceAudio) { hkVoiceAudio.pause(); hkVoiceAudio = null; }
    // 合成和手传都在 scripts/fx/voice/，走配音库这条路，扩展名不用管。
    hkVoiceAudio = new Audio('/api/fx/voice/' + encodeURIComponent(r.voiceFile));
    hkVoiceAudio.play().then(() => note(r.voiceSt, '正在放 ' + r.voiceFile, 'ok')).catch(e => note(r.voiceSt, '播放失败：' + e.message, 'bad'));
  }
  // 配音区：和配乐区同一套——批量上传 + 文件名单（点名字试听，✕ 删文件）。
  // 名单就是 hkVoiceFiles，加/删都立刻反映到每条卡片的「配音文件」下拉。
  const hkVoiceState = el('p', { className: 'muted' });
  const hkVoiceLib = el('div', { className: 'row', style: 'flex-wrap:wrap;gap:6px;margin:6px 0' });
  let hkVAudio = null;
  function hkPlayVoiceFile(name) {
    if (hkVAudio) { hkVAudio.pause(); hkVAudio = null; }
    hkVAudio = new Audio('/api/fx/voice/' + encodeURIComponent(name));
    hkVAudio.play().then(() => note(hkVoiceState, '正在放 ' + name, 'ok')).catch(e => note(hkVoiceState, '播放失败：' + e.message, 'bad'));
  }
  function hkPaintVoiceList() {
    hkBatchAudioOptions(hkBatchFile, hkVoiceFiles, '移除配音');
    hkVoiceLib.textContent = '';
    if (!hkVoiceFiles.length) { hkVoiceLib.append(el('span', { className: 'muted' }, '还没有配音。点「批量上传配音」选文件（可以多选），或在下面每条成片里用「生成配音」。')); return; }
    hkVoiceFiles.forEach(f => hkVoiceLib.append(el('span', { style: 'display:inline-flex;align-items:center;gap:2px' },
      el('button', { className: 'sm', title: '试听', onclick: () => hkPlayVoiceFile(f.name) }, f.name + (Number(f.dur) > 0 ? '（' + Number(f.dur).toFixed(1) + ' 秒）' : '')),
      hkDelBtn('voice', f.name))));
  }
  const hkVoiceInput = el('input', { type: 'file', accept: 'audio/*,.mp3,.m4a,.wav,.aac,.ogg,.flac', multiple: true, style: 'display:none', onchange: hkUploadVoices });
  const hkVoiceBtn = el('button', { onclick: () => hkVoiceInput.click() }, '批量上传配音');
  let hkVoiceList = null;
  const hkIsVolc = () => !window.sandboxMode && window.workbenchSpeech?.provider === 'volcengine';
  function hkActiveVoice(saved = '') {
    if (saved.startsWith('volc_')) return hkIsVolc() ? saved.slice(5) : '';
    return hkIsVolc() ? '' : saved;
  }
  function hkVoiceFromInputs(r) {
    const id = String(r.voiceSel.value || r.voiceIdIn.value || '').trim();
    return id && hkIsVolc() ? 'volc_' + id : id;
  }
  function hkFillVoices(r) {
    const keep = r.voiceSel.value || r.voiceIdIn.value || hkActiveVoice(r.voiceId);
    r.voiceSel.textContent = '';
    const add = (v, t) => { const o = document.createElement('option'); o.value = v; o.textContent = t; r.voiceSel.append(o); };
    if (!hkVoiceList) { add('', '音色：读取中…'); return; }
    if (!hkVoiceList.length) { add('', '没读到音色（密钥缺 voices_read，右边手填 id）'); return; }
    add('', hkVoiceList.length ? '选音色（' + hkVoiceList.length + ' 个）' : '没有可用音色');
    hkVoiceList.forEach(v => add(v.id, v.name + (v.lang ? ' · ' + v.lang : '') + (v.gender ? ' / ' + v.gender : '')));
    if (keep && hkVoiceList.some(v => v.id === keep)) r.voiceSel.value = keep;
    else if (!keep && hkIsVolc()) r.voiceSel.value = hkVoiceList[0].id;
  }
  let hkVoiceEpoch = 0;
  async function hkLoadVoices(force) {
    const epoch = ++hkVoiceEpoch;
    if (hkIsVolc()) {
      const id = window.workbenchSpeech.speaker || 'zh_female_vv_uranus_bigtts';
      hkVoiceList = [{ id, name: '火山引擎 · ' + (id === 'zh_female_vv_uranus_bigtts' ? 'VV' : id) }];
      hkRows.forEach(hkFillVoices);
      hkBatchVoice?.setVoices(hkVoiceList);
      return hkVoiceList;
    }
    if (hkVoiceList && !force) {
      hkRows.forEach(hkFillVoices);
      return hkVoiceList;
    }
    try {
      const r = await api('/api/el/voices');
      if (epoch !== hkVoiceEpoch) return hkVoiceList;
      hkVoiceList = r.voices || [];
      if (r.stale) note(hkFxState, '音色列表这次没拿到（' + (r.reason || '上游失败') + '），下拉里是上次的', 'bad');
      else if (!hkVoiceList.length) note(hkFxState, '配音账号里没有可用音色', 'bad');
    } catch (e) {
      if (epoch !== hkVoiceEpoch) return hkVoiceList;
      hkVoiceList = [];
      note(hkFxState, '音色读取失败：' + e.message + '（先在「视频生成」页保存 配音密钥）', 'bad');
    }
    hkRows.forEach(hkFillVoices);
    hkBatchVoice?.setVoices(hkVoiceList);
    return hkVoiceList;
  }
  // 配音文件名单：合成和手传在同一个目录，读一次给所有行填下拉。
  async function hkLoadVoiceFiles() {
    try {
      const vr = await api('/api/fx/voice');
      hkVoiceFiles = (vr && vr.files) || [];
    } catch (e) {
      hkVoiceFiles = [];
      note(hkState, '配音文件名单没读到：' + e.message, 'bad');
    }
    hkPaintVoiceList();
  }
  // 选中一个已有配音文件：不动文件，只把这条的 voice / voiceStart / voiceSecs 换成它。
  // 时长按 ffprobe 读出来的算；读不出来就先占 0.5 秒，让人自己拖绿条。
  async function hkPickVoiceFile(r) {
    const name = r.voiceFileSel.value;
    if (!hkText(r) || !name) {
      const file = hkVoiceFiles.find(f => f.name === name);
      const patch = { voice: name };
      if (Number(file?.dur) > 0) patch.voiceSecs = Math.min(r.effDur() || 600, Number(file.dur), 600);
      r.voiceFileSel.disabled = true;
      try {
        await hkFlushTiming([r]);
        const x = await hkPatch([r.v.id], patch);
        hkSetVoiceFromEntry(r, x.entries[r.v.id]);
        r.hasFx = !!x.entries[r.v.id];
        hkRefresh(r);
        note(r.voiceSt, name ? '已选 ' + name : '配音已移除', 'ok');
      } catch (e) {
        r.voiceFileSel.value = r.voiceFile;
        note(r.voiceSt, '保存配音失败：' + e.message, 'bad');
      } finally { r.voiceFileSel.disabled = false; }
      return;
    }
    const f = hkVoiceFiles.find(x => x.name === name);
    const dur = r.effDur() || 30;
    r.voiceFile = name;
    r.voiceSecs = Math.min(dur, Math.max(0.5, Number(f && f.dur) || 0.5));
    if (r.voiceStart + r.voiceSecs > dur) r.voiceStart = Math.max(0, Math.round((dur - r.voiceSecs) * 10) / 10);
    hkRefresh(r); // 先把绿色轨道画出来，不等那 500 毫秒的防抖保存
    await hkSaveTiming(r, '配音');
    if (f && Number(f.dur) > 0) note(r.voiceSt, '已选 ' + name + '（' + Number(f.dur).toFixed(1) + ' 秒），位置 ' + r.voiceStart.toFixed(1) + '–' + (r.voiceStart + r.voiceSecs).toFixed(1) + ' 秒；要挪就拖绿色轨道', 'ok');
    else note(r.voiceSt, '已选 ' + name + '，但这个文件的时长没读出来，先按 ' + r.voiceSecs.toFixed(1) + ' 秒算，可以拖绿条改', 'bad');
  }
  // 上传手传配音：存进 scripts/fx/voice/，刷新所有行的下拉并直接给这一行选上。
  async function hkUploadVoice(r) {
    const files = Array.from((r.voiceUpIn && r.voiceUpIn.files) || []);
    if (r.voiceUpIn) r.voiceUpIn.value = '';
    if (!files.length) return;
    note(r.voiceSt, '上传中…');
    let last = null;
    for (const f of files) {
      const fd = new FormData();
      fd.append('file', f);
      try { last = await api('/api/fx/voice', { method: 'POST', body: fd }); }
      catch (e) { return note(r.voiceSt, '上传失败：' + e.message, 'bad'); }
    }
    await hkLoadVoiceFiles();
    hkRows.forEach(x => hkFillVoiceFiles(x.voiceFileSel, x.voiceFile));
    if (!last || !last.name) return note(r.voiceSt, '上传完了，但服务没返回文件名，刷新页面看看名单', 'bad');
    r.voiceFileSel.value = last.name;
    await hkPickVoiceFile(r);
  }
  // 批量上传配音：一次选多个文件，逐个传，坏一个不挡后面的；传完刷新名单和所有下拉。
  async function hkUploadVoices(ev) {
    // ev 可能没有（垫片/直接调用），拿不到就用控件本身；它只绑在这个 input 上。
    const input = ev && ev.target && ev.target.files ? ev.target : hkVoiceInput;
    const files = Array.from((input && input.files) || []);
    if (input) input.value = '';
    if (!files.length) return;
    note(hkVoiceState, '上传中…（' + files.length + ' 个）');
    const got = [], bad = [];
    for (const f of files) {
      const fd = new FormData();
      fd.append('file', f);
      try {
        const x = await api('/api/fx/voice', { method: 'POST', body: fd });
        got.push(x.name + (Number(x.dur) > 0 ? '（' + Number(x.dur).toFixed(1) + ' 秒）' : ''));
      } catch (e) {
        bad.push((f.name || '这个文件') + ' 没传上：' + e.message);
      }
    }
    await hkLoadVoiceFiles();
    hkRows.forEach(r => hkFillVoiceFiles(r.voiceFileSel, r.voiceFile));
    hkPaintVoiceList();
    note(hkVoiceState, (got.length ? '已上传 ' + got.length + ' 个：' + got.join('、') + '。每条成片的「配音文件」下拉里现在能选。' : '一个都没传上')
      + (bad.length ? '　' + bad.join('；') : ''), got.length && !bad.length ? 'ok' : 'bad');
  }
  // 删音频文件：配乐、配音共用。先按当前行的选择数一遍有多少条在用（hooks.json 里还没保存的改动
  // 不算），确认后带 force=1；服务端也数一遍 hooks.json，没带 force 且有引用会 409。
  async function hkDelAudio(kind, name) {
    const isBgm = kind === 'bgm';
    const st = isBgm ? hkBgmState : hkVoiceState;
    const word = isBgm ? '配乐' : '配音';
    const used = hkRows.filter(r => (isBgm ? r.bgm.value === name : r.voiceFile === name)).length;
    // 配乐文件没了 post_fx 会直接跳过那一条（fail+1）；配音文件没了只是不加口播。提示得分开写，别吓错人。
    const tip = used
      ? (isBgm
        ? '还有 ' + used + ' 条成片在用这首配乐。删掉文件后，没改成「不加配乐」就叠加的话，这几条会因为找不到配乐被跳过。'
        : '还有 ' + used + ' 条成片在用这条配音。删掉文件后那几条只是没有口播，叠加不会失败。')
      : '从' + word + '库里删掉这个文件？删了不能撤回。';
    if (!confirm(tip + '\n\n' + name)) return;
    try {
      await api('/api/fx/' + kind + '/' + encodeURIComponent(name) + '?force=1', { method: 'DELETE' });
    } catch (e) {
      // 旧版服务根本没有 DELETE /api/fx/bgm/<名字> 这条路由，命中的是兜底 404，消息就是一句 "not found"，
      // 这里应提示检查服务版本，避免误报文件丢失。
      const msg = String(e && e.message ? e.message : e);
      return note(st, /^not found$/i.test(msg)
        ? '删不掉：本机服务还是旧版（server.ts 改过没重启），它没有删除路由。确认没有任务运行后执行「启动工作台.cmd stop video」，再双击「启动工作台.cmd」，再 Ctrl+F5 刷新这个页面。'
        : '删不掉：' + msg, 'bad');
    }
    if (isBgm) {
      hkBgm = hkBgm.filter(x => x.name !== name);
      hkPaintBgmList();
      hkRows.forEach(r => { if (r.bgm.value === name) hkFillBgm(r.bgm, ''); });
    } else {
      hkVoiceFiles = hkVoiceFiles.filter(x => x.name !== name);
      hkPaintVoiceList();
      hkRows.forEach(r => hkFillVoiceFiles(r.voiceFileSel, r.voiceFile));
    }
    hkRows.forEach(hkRefresh);
    note(st, '已删除' + word + ' ' + name + (used
      ? '。' + used + ' 条成片还记着它：' + (isBgm
        ? '下拉已落回「不加配乐」，点「保存改动」才写进 hooks.json（不保存的话叠加会跳过那几条）'
        : '下拉里标着「文件不在了」，重新选一条或点「清除配音」')
      : ''), 'ok');
  }
  // 生成配音：只把文案发给本机服务，密钥不经过页面。生成的 mp3 落在 scripts/fx/voice/，
  // 这条记为 voice + voiceStart/voiceSecs，叠加时按全音量混进去（配乐仍按音量滑块）。
  async function hkGenVoice(r) {
    const text = String(r.voiceTa.value || '').trim();
    if (!text) return note(r.voiceSt, '先写要念的文案', 'bad');
    const vid = String(r.voiceSel.value || r.voiceIdIn.value || '').trim();
    const volc = hkIsVolc();
    if (!vid) return note(r.voiceSt, '请先选择音色或手填音色 ID', 'bad');
    if (volc && vid.length > 59) return note(r.voiceSt, '火山音色 ID 不能超过 59 个字符', 'bad');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(vid)) return note(r.voiceSt, '音色 id 不对：只能是字母数字和 _ -', 'bad');
    r.voiceBtn.disabled = true;
    note(r.voiceSt, '生成中…（按字数，几秒到几十秒）');
    try {
      const x = await post(volc ? '/api/speech/tts' : '/api/el/tts', { text, voiceId: vid, videoId: r.v.id, market: mktSel.value, name: (r.v.label || r.v.id) + '-voice' });
      r.voiceId = volc ? 'volc_' + vid : vid;
      const dur = r.effDur() || 30;
      r.voiceFile = x.file;
      r.voiceText = text;
      r.voiceSecs = Number(x.dur) > 0 ? Math.min(dur, Math.max(0.5, Number(x.dur))) : Math.max(1, Math.round(text.length / 14 * 10) / 10);
      if (r.voiceStart + r.voiceSecs > dur) r.voiceStart = Math.max(0, Math.round((dur - r.voiceSecs) * 10) / 10);
      // 合成出来的文件也进「配音文件」下拉，方便别的成片直接选同一条口播，不用重复合成（重复合成要花字符）。
      hkVoiceFiles = [{ name: x.file, size: x.bytes || 0, at: Date.now(), dur: Number(x.dur) || 0 }, ...hkVoiceFiles.filter(f => f.name !== x.file)];
      hkRows.forEach(o => hkFillVoiceFiles(o.voiceFileSel, o.voiceFile));
      hkPaintVoiceList();
      r.voiceFileSel.value = x.file;
      hkRefresh(r); // 先把绿色轨道画出来，不等那 500 毫秒的防抖保存
      note(r.voiceSt, '已生成 ' + x.file + '（' + Math.round(x.bytes / 1024) + 'KB，' + (volc ? '文案 ' : '用掉 ') + x.chars + ' 字符）', 'ok');
      await hkSaveTiming(r, '配音');
    } catch (e) {
      note(r.voiceSt, '生成失败：' + e.message, 'bad');
    } finally {
      r.voiceBtn.disabled = false;
      hkRefresh(r);
    }
  }
  async function hkClearVoice(r) {
    if (!r.voiceFile) return note(r.voiceSt, '这条本来就没有配音', '');
    if (!confirm('清掉这条的配音？文件还留在 scripts/fx/voice/ 里，只是这条不再用它。')) return;
    r.voiceFileSel.value = '';
    await hkPickVoiceFile(r);
  }
  async function hkUploadBgm(ev) {
    const files = Array.from((ev.target && ev.target.files) || []);
    ev.target.value = '';
    if (!files.length) return;
    note(hkBgmState, '上传中…');
    const got = [];
    for (const f of files) {
      try {
        const fd = new FormData();
        fd.append('file', f);
        // 不走 post()：那个函数会把内容当成 JSON 发出去，文件传不上去。不设 Content-Type，浏览器才会带上分隔边界。
        const x = await api('/api/fx/bgm', { method: 'POST', body: fd });
        if (x && x.name) got.push(x.name);
      } catch (e) {
        note(hkBgmState, (f.name || '这个文件') + ' 没传上：' + e.message, 'bad');
        return;
      }
    }
    try { const br = await api('/api/fx/bgm'); hkBgm = (br && br.files) || []; } catch (e) { note(hkBgmState, '名单没刷新：' + e.message, 'bad'); return; }
    hkRows.forEach(r => hkFillBgm(r.bgm));
    hkPaintBgmList();
    note(hkBgmState, '已上传 ' + got.length + ' 首：' + got.join('、') + '。每条成片的配乐下拉里都能选了。', 'ok');
  }
  const hkBgmInput = el('input', { type: 'file', accept: 'audio/*,.mp3,.m4a,.wav,.aac,.ogg,.flac', multiple: true, style: 'display:none', onchange: hkUploadBgm });
  const hkBgmBtn = el('button', { onclick: () => hkBgmInput.click() }, '上传配乐');
  // 音乐库：从灵途搜 TikTok 曲库，试听后「入库」= 下载到 scripts/fx/bgm/，之后和手传的配乐一样在每条成片的下拉里选。
  // TikTok 官方没有对外音乐搜索接口，能搜的是灵途转发的三处：TikTok Shop 达人音乐、灵途收藏、TikTok 商用热门榜。
  const hkMusState = el('p', { className: 'muted' });
  const hkMusKw = el('input', { placeholder: '歌名或歌手关键词，如 phonk / summer', style: 'min-width:220px' });
  const hkMusSrc = el('select', {}, [['shop', '带货达人音乐'], ['trending', '商用热门'], ['fav', '已收藏音乐']]
    .map(([v, t]) => el('option', { value: v }, t)));
  const musicRegion = marketKey === 'uk' ? 'GB' : marketKey.toUpperCase();
  const hkMusRegion = el('span', { className: 'muted' }, workflowMarket?.name || '');
  const hkMusGo = el('button', { onclick: () => hkMusSearch(1) }, '搜索平台音乐');
  const hkMusList = el('div', { style: 'margin:6px 0;max-height:340px;overflow:auto' });
  let hkMusAudio = null;
  let hkMusNext = null;
  let hkMusMore = null;
  function hkMusStop() { if (hkMusAudio) { hkMusAudio.pause(); hkMusAudio = null; } }
  function hkMusPlay(m) {
    hkMusStop();
    // 走本机代下再放：浏览器直接放 TikTok 的地址会被跨域和网络挡住。
    hkMusAudio = new Audio('/api/fx/music/preview?id=' + encodeURIComponent(m.id) + '&u=' + encodeURIComponent(m.play || ''));
    hkMusAudio.volume = Number(hkVol.value) / 100 || 0.2;
    note(hkMusState, '正在取「' + m.title + '」的音频…');
    hkMusAudio.play().then(() => note(hkMusState, '正在试听 ' + m.title + (m.author ? ' · ' + m.author : ''), 'ok'))
      .catch(e => note(hkMusState, '试听失败：' + e.message + '（本机连不上 平台的音频服务器 时会这样，可以直接入库，或在代理开着时再试）', 'bad'));
  }
  const hkMusRow = m => {
    const dur = Number(m.duration) > 0 ? Math.floor(m.duration / 60) + ':' + String(Math.floor(m.duration % 60)).padStart(2, '0') : '';
    const tags = [m.author, dur, m.genres && m.genres.length ? m.genres.join('/') : ''].filter(Boolean).join(' · ');
    const imp = el('button', { className: 'sm' + (m.imported ? '' : ' primary'), disabled: !!m.imported, onclick: ev => hkMusImport(m, ev.currentTarget) }, m.imported ? '已在库' : '入库');
    return el('div', { style: 'display:flex;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid #22293a' },
      el('div', { style: 'flex:1;min-width:0' },
        el('div', { style: 'font-size:13px' }, m.title || '（没有标题）'),
        el('div', { className: 'muted', style: 'font-size:11px' }, tags || '（没有作者信息）')),
      m.play ? el('button', { className: 'sm', onclick: () => hkMusPlay(m) }, '试听') : null,
      imp);
  };
  async function hkMusSearch(page) {
    const src = hkMusSrc.value;
    const kw = String(hkMusKw.value || '').trim();
    if (src === 'shop' && !kw) return note(hkMusState, '带货达人音乐要填关键词才能搜（比如 phonk、summer、trap）', 'bad');
    const q = new URLSearchParams({ source: src, market: marketKey, region: musicRegion, page: String(page || 1) });
    if (kw) q.set('kw', kw);
    // 翻页要把上一次返回的 searchId + token 原样带回去，灵途靠这两个认同一轮搜索。
    if (hkMusNext && page > 1) {
      if (hkMusNext.token) q.set('token', hkMusNext.token);
      if (hkMusNext.searchId) q.set('searchId', hkMusNext.searchId);
    }
    hkMusStop();
    hkMusGo.disabled = true;
    note(hkMusState, '搜索中…');
    try {
      const r = await api('/api/fx/music/search?' + q.toString());
      const items = (r && r.items) || [];
      if (page === 1) hkMusList.textContent = '';
      if (hkMusMore) { hkMusMore.remove(); hkMusMore = null; }
      items.forEach(m => hkMusList.append(hkMusRow(m)));
      hkMusNext = r.next || null;
      if (r.hasMore && hkMusNext) {
        const p = page;
        hkMusMore = el('button', { className: 'sm', style: 'margin:8px 0', onclick: () => hkMusSearch(p + 1) }, '再加载 30 条');
        hkMusList.append(hkMusMore);
      }
      const used = r.account && r.account.username ? el('span', null, '（用账号 ', el('span', accountDetails, accountName(r.account.username)), ' 查的）') : null;
      note(hkMusState, items.length
        ? '返回 ' + items.length + ' 首' + (r.hasMore ? '，还有更多' : '') + '。点「试听」听；点「入库」才下载到 scripts/fx/bgm/，之后每条成片的配乐下拉里都能选。'
        : '没有结果，换个关键词或换来源试试', items.length ? 'ok' : 'bad');
      if (used) hkMusState.append(used);
    } catch (e) {
      note(hkMusState, '搜索失败：' + e.message, 'bad');
    } finally {
      hkMusGo.disabled = false;
    }
  }
  async function hkMusImport(m, btn) {
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '下载中…';
    note(hkMusState, '正在下载「' + m.title + '」…（要几秒到几十秒）');
    try {
      const r = await post('/api/fx/music/import', { id: m.id, url: m.play, title: m.title, author: m.author });
      m.imported = true;
      btn.textContent = '已在库';
      try { const br = await api('/api/fx/bgm'); hkBgm = (br && br.files) || []; } catch (e) {}
      hkRows.forEach(rr => hkFillBgm(rr.bgm));
      hkPaintBgmList();
      note(hkMusState, '已入库：' + r.name + (r.existed ? '（本来就在库里，没重复下）' : '，' + Math.round((r.size || 0) / 1024) + 'KB') + '。每条成片的配乐下拉里现在能选它。', 'ok');
    } catch (e) {
      btn.disabled = false;
      btn.textContent = old;
      note(hkMusState, '入库失败：' + e.message, 'bad');
    }
  }
  // 后期脚本（scripts/post_fx.py）：先出预览图给人看，确认后才真改成片。两个按钮走本机服务端的 /api/fx/preview 和 /api/fx/apply，不用再去命令行。
  const hkPrevBtn = el('button', { onclick: () => hkPreview() }, '1. 先出预览图');
  const hkApplyBtn = el('button', { className: 'primary', hidden: true, onclick: () => hkApply() }, '2. 确认叠加（会改成片）');
  const hkVol = el('input', { type: 'range', min: '5', max: '60', step: '1', value: '20', style: 'width:140px' });
  const hkVolTxt = el('span', { className: 'muted' }, '20%');
  // 重做已处理过的：post_fx.py 默认跳过 output_orig/done.json 里记过的条目，防止同一层叠两次。
  // 但改完配音/配乐就是要在原片上重做一次——勾这个传 --force，脚本仍从备份原片当输入，不会叠两层。
  const hkForceCb = el('input', { type: 'checkbox' });
  const hkForceWrap = el('label', { className: 'row', style: 'align-items:center;gap:6px;font-size:12px;margin-left:8px', title: '默认跳过以前叠加过的成片（防止叠两层）。改了配音或配乐要重新叠，就勾上它，脚本会从 output_orig 里的备份原片重做。' }, hkForceCb, el('span', { className: 'muted' }, '重做已处理过的'));
  hkVol.addEventListener('input', () => { hkVolTxt.textContent = hkVol.value + '%'; if (hkPlayer) hkPlayer.volume = Number(hkVol.value) / 100; });
  const hkFxState = el('p', { className: 'muted' });
  const hkFxLog = el('pre', { className: 'muted', style: 'display:none;white-space:pre-wrap;font-size:11px;max-height:160px;overflow:auto;margin:6px 0 0' });
  const hkPrevGrid = el('div', { className: 'row', style: 'flex-wrap:wrap;gap:10px;margin:8px 0' });
  function hkShowLog(x) {
    const lines = String((x && x.log) || '').trim().split('\n').filter(Boolean);
    hkFxLog.textContent = lines.slice(-16).join('\n');
    hkFxLog.style.display = lines.length ? 'block' : 'none';
  }
  // 新版服务在 /api/config 里回 fx_only。旧版不认 ids，会把全部成片都处理一遍，
  // 所以这里先问一次；没这一项就把两个按钮拦住，别让人以为只改了勾选的那几条。
  let fxCfg = null;
  async function fxConfig() {
    if (fxCfg != null) return fxCfg;
    try { fxCfg = (await api('/api/config')) || {}; } catch (e) { fxCfg = {}; }
    return fxCfg;
  }
  async function fxCapable() { return !!(await fxConfig()).fx_only; }
  // 原片变速：不兼容的服务无法读取 hooks.json 的 speed，倍数会被悄悄丢掉。只有真选了变速的行才拦；
  // 没选变速的老用法，旧服务照样能用。
  async function fxSpeedReady(ids) {
    const rows = hkRows.filter(r => ids.includes(r.v.id));
    if (!rows.some(r => r.speed !== 1)) return true;
    if ((await fxConfig()).fx_speed) return true;
    note(hkFxState, '本机服务还是旧版（改了 publisher.ts 没重启）：现在保存和叠加会把「原片变速」丢掉。先确认没有任务运行后执行「启动工作台.cmd stop video」，再双击「启动工作台.cmd」，再刷新这个页面。', 'bad');
    return false;
  }
  // 预览和叠加只处理勾选的：没勾的一条都不碰。勾选框也适用于「生成初稿」，
  // 于是勾一条也会把 6 条全画出来——要审核的那条反而要在图里找。
  function hkFxTarget() {
    const rows = hkSelected();
    if (!rows.length) {
      note(hkFxState, '先勾选要处理的成片（每条左边的复选框）。只处理勾选的，没勾的不会出图、也不会被叠加。', 'bad');
      return null;
    }
    const ids = rows.filter(r => hkText(r) || r.hasFx).map(r => r.v.id);
    if (!ids.length) {
      note(hkFxState, '勾选的成片还没有已保存的后期设置。请先保存变速、配乐、配音或钩子文字。', 'bad');
      return null;
    }
    return { ids: ids, noHook: rows.length - ids.length };
  }
  async function hkPreview() {
    if (!(await fxCapable())) return note(hkFxState, '本机服务还是旧版（改完没重启）：现在点它会把全部成片都出图。先确认没有任务运行后执行「启动工作台.cmd stop video」，再双击「启动工作台.cmd」，再刷新这个页面。', 'bad');
    await hkFlushTiming();
    if (hkSelected().some(hkDirty)) return note(hkFxState, '勾选的成片还有改动没保存。请先点「保存改动」。', 'bad');
    const t = hkFxTarget();
    if (!t) return;
    if (!(await fxSpeedReady(t.ids))) return;
    hkPrevBtn.disabled = true;
    hkApplyBtn.hidden = true;
    note(hkFxState, '正在预演、出预览图…（只出勾选的 ' + t.ids.length + ' 条，不改任何成片）');
    try {
      const x = await post('/api/fx/preview', { ids: t.ids, market: mktSel.value });
      hkShowLog(x);
      hkPrevGrid.textContent = '';
      const got = (x && x.previews) || [];
      got.forEach(n => hkPrevGrid.append(el('div', { style: 'width:160px' },
        el('img', { src: '/api/fx/preview/' + encodeURIComponent(n), alt: n, style: 'width:160px;border:1px solid #2a3446;border-radius:8px;display:block' }),
        el('p', { className: 'muted', style: 'font-size:11px;margin:4px 0 0;word-break:break-all' }, n.replace(/^video_/, '').replace(/\.jpg$/, '').slice(0, 12) + '…'))));
      if (!x || !x.ok) return note(hkFxState, '预演失败，看下面的输出', 'bad');
      const tail = t.noHook ? '，另有 ' + t.noHook + ' 条尚无后期设置，已跳过' : '';
      note(hkFxState, got.length ? '出了 ' + got.length + ' 张静帧预览图' + tail + '。确认后可将设置应用到成片。' : '没有生成预览图，看下面的输出', got.length ? 'ok' : 'bad');
      hkApplyBtn.hidden = !got.length;
    } catch (e) {
      note(hkFxState, '预演失败：' + e.message, 'bad');
    } finally {
      hkPrevBtn.disabled = false;
    }
  }
  async function hkApply() {
    if (!(await fxCapable())) return note(hkFxState, '本机服务还是旧版（改完没重启）：现在点它会改掉全部成片。先确认没有任务运行后执行「启动工作台.cmd stop video」，再双击「启动工作台.cmd」，再刷新这个页面。', 'bad');
    await hkFlushTiming();
    if (hkSelected().some(hkDirty)) { note(hkFxState, '勾选的成片还有改动没保存。请先点「保存改动」。', 'bad'); return; }
    const t = hkFxTarget();
    if (!t) return;
    if (!(await fxSpeedReady(t.ids))) return;
    const force = !!hkForceCb.checked;
    if (force && !(await fxConfig()).fx_force) return note(hkFxState, '本机服务还是旧版（不认「重做已处理过的」）：勾了也会被跳过。先确认没有任务运行后执行「启动工作台.cmd stop video」，再双击「启动工作台.cmd」，再刷新这个页面。', 'bad');
    if (!confirm(modeCopy('这一步会真的改写', '这一步会模拟处理') + ' output/ 里勾选的 ' + t.ids.length + ' 条成片，原片先备份到 output_orig/。没勾的不会动。'
      + (force ? '\n\n勾了「重做已处理过的」：以前叠过的也会从备份原片重做一遍。' : '\n\n以前叠过的默认跳过；改了配音/配乐要重做，先勾上「重做已处理过的」。')
      + '\n\n已经发布过的成片不建议再改：平台上是旧版，本机文件变了，复盘对不上。\n\n继续？')) return;
    hkApplyBtn.disabled = true;
    const vol = Math.round(Number(hkVol.value)) / 100;
    note(hkFxState, '正在叠字幕和配乐…（勾选的 ' + t.ids.length + ' 条，每条几秒到一分钟，不要关页面）');
    try {
      const x = await post('/api/fx/apply', { volume: vol, ids: t.ids, market: mktSel.value, ...(force ? { force: true } : {}) });
      hkShowLog(x);
      const tail = String((x && x.log) || '').trim().split('\n').filter(Boolean).slice(-2).join(' ');
      // 退出码为零时也须检查是否所有条目都被跳过。
      const sm = String((x && x.log) || '').match(/完成 (\d+) 条，失败 (\d+) 条，跳过 (\d+) 条/);
      if (sm && Number(sm[1]) === 0 && Number(sm[3]) > 0) {
        note(hkFxState, '一条都没改：勾选的 ' + sm[3] + ' 条以前叠过（output_orig/done.json 里有记录），被跳过了。'
          + '改了配音、配乐或原片变速要重新出片，先勾上「重做已处理过的」，再点一次「确认叠加」。', 'bad');
        return;
      }
      note(hkFxState, (x && x.ok ? '完成。' : '有失败项。') + tail, x && x.ok ? 'ok' : 'bad');
    } catch (e) {
      note(hkFxState, '叠加失败：' + e.message, 'bad');
    } finally {
      hkApplyBtn.disabled = false;
    }
  }
  // 音色库筛选：对应 ElevenLabs「音色 → 探索」那排筛选。走 /api/el/library（shared-voices），
  // 筛完直接「加到我的音色」，加完各条成片的音色下拉里就有了。
  const hkLibSel = (opts, style) => {
    const sel = el('select', { style: style || 'min-width:110px' }, opts.map(([v, t]) => el('option', { value: v }, t)));
    return sel;
  };
  const hkLibSearchIn = el('input', { placeholder: '搜索音色（名字/风格）', style: 'min-width:200px' });
  const hkLibLang = hkLibSel([['', '语言：任意'], ['en', '英语'], ['zh', '中文'], ['it', '意大利语'], ['de', '德语'], ['es', '西班牙语'], ['fr', '法语'], ['pt', '葡语'], ['ja', '日语'], ['ko', '韩语'], ['ru', '俄语'], ['ar', '阿语'], ['hi', '印地语'], ['nl', '荷兰语'], ['pl', '波兰语'], ['tr', '土耳其语'], ['vi', '越南语'], ['th', '泰语'], ['id', '印尼语']]);
  const hkLibUse = hkLibSel([['', '类别：任意'], ['conversational', '对话式'], ['narrative', '旁白'], ['characters', '角色'], ['social_media', '社交媒体'], ['educational', '教育类'], ['advertisement', '广告']]);
  hkLibLang.value = workflowMarket?.languageCode || '';
  const hkLibCat = hkLibSel([['', '质量：任意'], ['professional', '工作室'], ['high_quality', '高质量'], ['famous', '名人']]);
  const hkLibGender = hkLibSel([['', '性别：任意'], ['male', '男'], ['female', '女'], ['neutral', '中性']]);
  const hkLibAge = hkLibSel([['', '年龄：任意'], ['young', '年轻'], ['middle_aged', '中年'], ['old', '老年']]);
  const hkLibNotice = hkLibSel([['', '通知期：任意'], ['30', '≥30 天'], ['90', '≥90 天'], ['365', '≥1 年'], ['730', '≥2 年']]);
  const hkLibRates = hkLibSel([['', '费率：任意'], ['false', '排除自定义费率'], ['true', '包含自定义费率']]);
  const hkLibModer = hkLibSel([['', '审核：任意'], ['false', '排除实时审核'], ['true', '包含实时审核']]);
  const hkLibGo = el('button', { onclick: () => hkLibSearch() }, '搜索音色库');
  const hkLibState = el('p', { className: 'muted' });
  const hkLibList = el('div', { style: 'margin:6px 0' });
  const hkLibRow = (v) => {
    const add = el('button', { className: 'sm', onclick: async () => {
      add.disabled = true;
      add.textContent = '加入中…';
      try {
        const res = await post('/api/el/voice-add', { publicOwnerId: v.ownerId, voiceId: v.id, name: v.name.slice(0, 40) });
        add.textContent = '已加入';
        // 加完必须重拉一次账号音色，不然下拉里还是旧的；拉完顺手把新音色选到勾选的行上，
        // 不然列表按字母排，「加成功了但看不见」和「没加成功」长得一样。
        const list = await hkLoadVoices(true);
        const nid = String((res && res.voiceId) || v.id);
        const picked = hkRows.filter(r => r.cb.checked);
        picked.forEach(r => { if (Array.from(r.voiceSel.options).some(o => o.value === nid)) r.voiceSel.value = nid; });
        note(hkLibState, '已加入「' + v.name + '」，音色下拉现在 ' + ((list && list.length) || 0) + ' 个'
          + (picked.length ? '，已替你选在勾选的 ' + picked.length + ' 条上' : '（勾几行成片再点一次，会自动选上）'), 'ok');
        // 选中的音色也存一下，不然刷新页面就丢了
        picked.forEach(r => { if (hkText(r)) hkSaveTiming(r, '音色'); });
      } catch (e) {
        add.disabled = false;
        add.textContent = '加到我的音色';
        note(hkLibState, '加入失败：' + e.message, 'bad');
      }
    } }, v.added ? '已在账号' : '加到我的音色');
    if (v.added) add.disabled = true;
    const tags = [v.gender === 'male' ? '男' : v.gender === 'female' ? '女' : v.gender, v.age, v.accent, v.language, v.useCase].filter(Boolean).join(' · ');
    return el('div', { style: 'display:flex;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid #22293a' },
      el('div', { style: 'flex:1;min-width:0' },
        el('div', { style: 'font-size:13px' }, v.name),
        el('div', { className: 'muted', style: 'font-size:11px' }, tags || '（没标签）')),
      v.preview ? el('button', { className: 'sm', onclick: () => hkLibPlay(v) }, '试听') : null,
      add);
  };
  let hkLibAudio = null;
  function hkLibPlay(v) {
    if (hkLibAudio) { hkLibAudio.pause(); hkLibAudio = null; }
    hkLibAudio = new Audio(v.preview);
    hkLibAudio.play().then(() => note(hkLibState, '正在放「' + v.name + '」的样音', 'ok')).catch(e => note(hkLibState, '试听失败：' + e.message, 'bad'));
  }
  async function hkLibSearch() {
    const q = new URLSearchParams({ page_size: '12', sort: 'trending' });
    const put = (k, val) => { if (val) q.set(k, val); };
    put('search', hkLibSearchIn.value.trim());
    put('language', hkLibLang.value);
    put('use_cases', hkLibUse.value);
    put('category', hkLibCat.value);
    put('gender', hkLibGender.value);
    put('age', hkLibAge.value);
    put('min_notice_period_days', hkLibNotice.value);
    put('include_custom_rates', hkLibRates.value);
    put('include_live_moderated', hkLibModer.value);
    hkLibGo.disabled = true;
    note(hkLibState, '查询中…');
    try {
      const r = await api('/api/el/library?' + q.toString());
      hkLibList.textContent = '';
      const list = (r && r.voices) || [];
      if (!list.length) return note(hkLibState, '没有匹配的音色，放宽筛选再试', 'bad');
      list.forEach(v => hkLibList.appendChild(hkLibRow(v)));
      note(hkLibState, '返回 ' + list.length + ' 个' + (r.hasMore ? '（还有更多，加条件缩小范围）' : '') + '；点「加到我的音色」后才会出现在各条的音色下拉里', 'ok');
    } catch (e) {
      hkLibList.textContent = '';
      note(hkLibState, '查询失败：' + e.message, 'bad');
    } finally {
      hkLibGo.disabled = false;
    }
  }
  const hkLibBox = el('details', { style: 'margin:10px 0' },
    el('summary', { style: 'cursor:pointer;font-weight:600' }, '音色库（公共音色：筛完加到自己的账号）'),
    el('p', { className: 'muted' }, '这里筛的是 配音服务的公共音色库，不是已经加到你账号里的音色。选中一个点「加到我的音色」，上面每条成片的音色下拉立刻就能选它。'),
    el('div', { className: 'row', style: 'align-items:center;flex-wrap:wrap' }, hkLibSearchIn, hkLibLang, hkLibUse, hkLibCat),
    el('div', { className: 'row', style: 'align-items:center;flex-wrap:wrap;margin-top:6px' }, hkLibGender, hkLibAge, hkLibNotice, hkLibRates, hkLibModer, hkLibGo),
    hkLibState, hkLibList);

  const hkBatchCount = el('span', { className: 'muted' });
  const hkBatchAll = el('input', { type: 'checkbox', onchange: () => {
    hkSelAll.checked = hkBatchAll.checked;
    hkSelAll.onchange();
  } });
  const batchSelect = name => el('select', { 'aria-label': name, onchange: hkBarSync }, el('option', { value: '' }, '保持各条设置'));
  const hkBatchSpeed = batchSelect('批量原片变速');
  hkBatchSpeed.append(...HK_SPEEDS.map(x => el('option', { value: String(x) }, hkSpeedTxt(x))));
  const hkBatchBgm = batchSelect('批量配乐');
  const hkBatchFile = batchSelect('批量配音文件');
  // 结尾箭头：批量给勾选的成片统一开/关，不用逐条点。
  const hkBatchArrow = batchSelect('批量结尾箭头');
  hkBatchArrow.append(el('option', { value: ':on' }, '用箭头'), el('option', { value: ':off' }, '不用箭头'));
  const hkBatchState = el('p', { className: 'muted', role: 'status' });
  const hkBatchSave = el('button', { type: 'button', className: 'primary', onclick: hkBatchApply }, '保存勾选项设置');
  // 共享后期预设一键套用（从 /api/fx/presets 读 scripts/fx/presets.json，如 high_density_pov「高密 POV 成品预设」）。
  const hkBatchPresetSel = el('select', { 'aria-label': '后期成品预设', style: 'min-width:200px', onchange: () => hkPresetSyncLabel() });
  const hkBatchPresetBtn = el('button', { type: 'button', className: 'primary', onclick: hkBatchApplyPreset }, '一键套用高密 POV 成品预设');
  const hkBatchPresetDesc = el('span', { className: 'muted', style: 'font-size:12px' });
  function hkPresetSyncLabel() {
    const p = hkPresets.find(x => x.id === hkBatchPresetSel.value) || hkPresets[0];
    hkBatchPresetBtn.textContent = p ? ('一键套用「' + p.name + '」') : '一键套用成品预设';
    hkBatchPresetDesc.textContent = p ? (p.description || '') + (p.bgm ? (p.bgmExists === false ? '（注意：默认配乐 ' + p.bgm + ' 暂不在库，将保留各条配乐）' : ' · 默认配乐：' + p.bgm) : '') : '未配置 scripts/fx/presets.json';
    hkBatchPresetBtn.disabled = !p || hkBusy || hkLoading || !hkRows.some(r => !r.box.hidden);
  }
  function hkFillPresets() {
    const keep = hkBatchPresetSel.value;
    hkBatchPresetSel.textContent = '';
    hkPresets.forEach(p => hkBatchPresetSel.append(el('option', { value: p.id }, p.name || p.id)));
    if (hkPresets.length) hkBatchPresetSel.value = hkPresets.some(p => p.id === keep) ? keep : hkPresets[0].id;
    hkPresetSyncLabel();
  }
  async function hkBatchApplyPreset() {
    if (hkBusy || hkLoading) return;
    const preset = hkPresets.find(x => x.id === hkBatchPresetSel.value) || hkPresets[0];
    if (!preset) return note(hkBatchState, '没有可用的后期预设（请检查 scripts/fx/presets.json）', 'bad');
    let rows = hkSelected();
    if (!rows.length) {
      rows = hkRows.filter(r => !r.box.hidden);
      rows.forEach(r => { r.cb.checked = true; });
    }
    if (!rows.length) return note(hkBatchState, '当前没有可处理的成片，请先点「读取已审核成片」', 'bad');
    const patch = { preset: preset.id };
    if (Number.isFinite(Number(preset.speed))) patch.speed = Number(preset.speed);
    if (typeof preset.arrow === 'boolean') patch.arrow = preset.arrow;
    if (typeof preset.hookFullLen === 'boolean') { patch.hookFullLen = preset.hookFullLen; if (preset.hookFullLen) patch.start = 0; }
    if (typeof preset.bgmDuck === 'boolean') patch.bgmDuck = preset.bgmDuck;
    if (Number.isFinite(Number(preset.bgmVolume))) patch.bgmVolume = Number(preset.bgmVolume);
    if (preset.style && typeof preset.style === 'object') patch.style = preset.style;
    const hasBgmFile = preset.bgm && (preset.bgmExists !== false) && hkBgm.some(f => f.name === preset.bgm);
    if (hasBgmFile) patch.bgm = preset.bgm;
    hkSetBatchBusy(true);
    note(hkBatchState, '正在为 ' + rows.length + ' 条成片套用「' + preset.name + '」…');
    try {
      await hkFlushTiming(rows);
      const result = await hkPatch(rows.map(r => r.v.id), patch);
      for (const r of rows) {
        const entry = result.entries[r.v.id];
        r.hasFx = !!entry;
        if ('speed' in patch) { r.savedSpeed = r.speed = Number(entry?.speed) || 1; r.speedSel.value = String(r.speed); }
        if ('bgm' in patch) { r.savedBgm = r.bgm.value = entry?.bgm || ''; r.bgmStart = Number(entry?.bgmStart) || 0; r.bgmSecs = Number(entry?.bgmSecs) || 0; }
        if ('arrow' in patch) { r.savedArrow = r.arrowOn = entry?.arrow !== false; r.arrowSel.value = r.arrowOn ? 'on' : 'off'; }
        if ('hookFullLen' in patch) {
          r.savedHookFullLen = r.hookFullLen = entry?.hookFullLen === true;
          if (r.fullLenCb) r.fullLenCb.checked = r.hookFullLen;
          if (r.hookFullLen) { r.start = 0; r.secs = Math.round(Math.max(0.5, (r.effDur() || 30)) * 10) / 10; }
        }
        if ('bgmDuck' in patch) { r.savedBgmDuck = r.bgmDuck = entry?.bgmDuck === true; if (r.duckCb) r.duckCb.checked = r.bgmDuck; }
        if ('style' in patch) { r.style = entry?.style || null; r.savedStyle = JSON.stringify(r.style); if (r.styleSync) r.styleSync(); }
        r.savedPreset = r.preset = entry?.preset || preset.id;
        if (r.syncPresetBadge) r.syncPresetBadge();
        r.renderTrack();
        hkRefresh(r);
      }
      if (preset.hookMode === 'pov_2line_top') hkHookModeSel.value = 'pov_2line_top';
      hkApplyBtn.hidden = true;
      hkSummary();
      note(hkBatchState, '已为 ' + rows.length + ' 条成片一键套用「' + preset.name + '」（1.10× + 去箭头 + 顶部常驻钩子 + 动态压低混音）。接下来可点「批量写钩子」或直接「先出预览图」。', 'ok');
    } catch (e) {
      note(hkBatchState, '一键套用预设失败：' + e.message, 'bad');
    } finally { hkSetBatchBusy(false); hkPresetSyncLabel(); }
  }
  function hkBatchAudioOptions(select, files, removeLabel) {
    const keep = select.value;
    select.textContent = '';
    select.append(el('option', { value: '' }, '保持各条设置'), el('option', { value: ':clear' }, removeLabel));
    files.forEach(f => select.append(el('option', { value: f.name }, f.name)));
    select.value = keep === ':clear' || files.some(f => f.name === keep) ? keep : '';
    if (hkBarOn) hkBarSync();
  }
  function hkSetBatchBusy(busy) {
    hkBusy = busy;
    pgHookCard.inert = busy;
    hkBarSync();
  }
  function hkSetVoiceFromEntry(r, entry) {
    const draft = r.voiceTa.value;
    const savedText = r.voiceText;
    r.voiceFile = entry?.voice || '';
    r.voiceText = entry?.voiceText || '';
    r.voiceId = entry?.voiceId || '';
    r.voiceStart = Number(entry?.voiceStart) || 0;
    r.voiceSecs = Number(entry?.voiceSecs) || 0;
    r.voiceIdIn.value = hkActiveVoice(r.voiceId);
    r.voiceSel.value = r.voiceIdIn.value || (hkIsVolc() ? window.workbenchSpeech.speaker : '');
    if (draft === savedText) r.voiceTa.value = r.voiceText;
    hkFillVoiceFiles(r.voiceFileSel, r.voiceFile);
  }
  async function hkBatchApply() {
    if (hkBusy || hkLoading) return;
    const rows = hkSelected();
    const patch = {};
    if (hkBatchSpeed.value) patch.speed = Number(hkBatchSpeed.value);
    if (hkBatchBgm.value) patch.bgm = hkBatchBgm.value === ':clear' ? '' : hkBatchBgm.value;
    if (hkBatchFile.value) patch.voice = hkBatchFile.value === ':clear' ? '' : hkBatchFile.value;
    if (hkBatchArrow.value) patch.arrow = hkBatchArrow.value !== ':off';
    if (!rows.length || !Object.keys(patch).length) return;
    hkSetBatchBusy(true);
    note(hkBatchState, '正在保存 ' + rows.length + ' 条设置…');
    try {
      await hkFlushTiming(rows);
      if (patch.voice) {
        const duration = Number(hkVoiceFiles.find(f => f.name === patch.voice)?.dur);
        if (duration > 0) patch.voiceSecs = Math.min(600, duration);
      }
      const result = await hkPatch(rows.map(r => r.v.id), patch);
      for (const r of rows) {
        const entry = result.entries[r.v.id];
        r.hasFx = !!entry;
        if ('speed' in patch) {
          r.savedSpeed = r.speed = Number(entry?.speed) || 1;
          r.speedSel.value = String(r.speed);
        }
        if ('bgm' in patch) {
          r.savedBgm = r.bgm.value = entry?.bgm || '';
          r.bgmStart = Number(entry?.bgmStart) || 0;
          r.bgmSecs = Number(entry?.bgmSecs) || 0;
        }
        if ('voice' in patch) hkSetVoiceFromEntry(r, entry);
        if ('arrow' in patch) {
          r.savedArrow = r.arrowOn = entry?.arrow !== false;
          r.arrowSel.value = r.arrowOn ? 'on' : 'off';
        }
        hkRefresh(r);
      }
      hkBatchSpeed.value = hkBatchBgm.value = hkBatchFile.value = hkBatchArrow.value = '';
      hkApplyBtn.hidden = true;
      hkSummary();
      note(hkBatchState, '已保存 ' + rows.length + ' 条成片的设置。接下来点「先出预览图」。', 'ok');
    } catch (e) {
      note(hkBatchState, '批量保存失败：' + e.message, 'bad');
    } finally { hkSetBatchBusy(false); }
  }
  const hkBatchVoice = window.createFxBatchVoice?.({
    getMarket: () => mktSel.value,
    el, note, post, selectedRows: hkSelected, demo: () => !!window.sandboxMode,
    isBusy: () => hkBusy || hkLoading, setBusy: hkSetBatchBusy, refreshRow: hkRefresh,
    refreshFiles: file => {
      hkVoiceFiles = [file, ...hkVoiceFiles.filter(f => f.name !== file.name)];
      hkRows.forEach(r => hkFillVoiceFiles(r.voiceFileSel, r.voiceFile));
      hkPaintVoiceList();
    },
    saveVoice: async (r, patch) => {
      await hkFlushTiming([r]);
      await hkPatch([r.v.id], patch);
      r.hasFx = true;
      hkApplyBtn.hidden = true;
    },
  });
  function hkSpeechChanged() {
    hkVoiceEpoch++;
    hkVoiceList = null;
    hkLibBox.hidden = hkIsVolc();
    hkVoicesBtn.hidden = hkIsVolc();
    hkBatchVoice?.setVoices([]);
    hkRows.forEach(r => {
      r.voiceSel.value = '';
      r.voiceIdIn.value = hkActiveVoice(r.voiceId);
    });
    if (hkIsVolc() || hkRows.length) hkLoadVoices(true);
  }
  window.addEventListener?.('workbench-speech-change', hkSpeechChanged);
  if (hkIsVolc()) hkSpeechChanged();
  const hkBatchPresetRow = el('div', { className: 'row', style: 'align-items:center;gap:8px;flex-wrap:wrap;margin:6px 0 10px;padding:8px 10px;border:1px solid #2a3446;border-radius:8px' },
    el('strong', { style: 'font-size:13px' }, '一键预设'), hkBatchPresetSel, hkBatchPresetBtn, hkBatchPresetDesc);
  const hkBatchBox = el('section', { className: 'fx-batch', id: 'fxBatchEditor', 'aria-label': '批量编辑' },
    el('div', { className: 'fx-batch-head' }, el('h3', null, '批量编辑'),
      el('label', null, hkBatchAll, '全选当前显示'), hkBatchCount),
    hkBatchPresetRow,
    el('div', { className: 'fx-batch-fields' },
      el('label', null, '原片变速', hkBatchSpeed),
      el('label', null, '配乐', hkBatchBgm),
      el('label', null, '结尾箭头', hkBatchArrow),
      el('label', null, '配音文件', hkBatchFile), hkBatchSave),
    hkBatchState, hkBatchVoice?.element);

  const pgHookCard = el('section', { className: 'card' },
    el('h2', null, '成片文字钩子（给后期脚本用）'),
    el('p', { className: 'muted' }, '给「视频生成」页里点过「已审核」的成片配前 3 秒的屏幕文字。钩子按「提示词制作」页第 2 步填的产品名称和说明来写，一次只处理同一个产品的成片，换产品先去第 2 步改。AI 只出初稿，不会自动保存：你逐条审核，想改就直接改，点右上「保存改动」才写进 scripts/fx/hooks.json（只写这一个文件）。发给文本模型的只有文字，不发图，不发到发布服务，不提交视频任务，也不改成片。叠到成片上用下面的两个按钮，不用去命令行。'),
    // 工具条三组：左边拉数据 → 中间定范围（显示条数 + 勾选，两者本来就是一回事：全选只管看得见的行）
    // → 右边执行。执行区的两个按钮常显条数，空的时候禁用。
    el('div', { className: 'fxbar' },
      hkLoadBtn, hkUploadBtn, hkUploadInput, hkVoicesBtn,
      el('span', { className: 'fxsep' }),
      el('label', { for: 'fxShowProd' }, '产品'), fxProdSel,
      el('label', { for: 'fxShowState' }, '状态'), fxStateSel,
      el('label', { for: 'fxShowPub', title: '按发布状态筛审核过的成片：发布过 = 有进行中的发布任务或标过其他渠道已发布' }, '发布'), fxPubSel,
      el('label', { for: 'fxShowCount' }, '显示'), fxCountSel, fxMatchTxt,
      el('span', { className: 'fxsep' }),
      el('label', { className: 'fxsel', title: '只作用于当前显示的成片' }, hkSelAll, '全选'), hkSelTxt, hkPickBtn,
      el('span', { className: 'fxact' }, hkHookModeSel, hkGenBtn, hkSaveBtn,
        el('button', { onclick: () => { hkBatchBox.scrollIntoView({ block: 'start' }); hkBatchSpeed.focus({ preventScroll: true }); } }, '批量编辑'))),
    hkUploadReport, hkState, oldMarketList, hkSum,
    el('p', { style: 'font-weight:600;margin:16px 0 4px' }, '配乐'),
    el('p', { className: 'muted' }, '配乐混在原片台词下面，音量在叠加时统一调。点「上传配乐」选本机文件（mp3、m4a、wav、aac、ogg、flac，单个不超过 30MB），或用下面的「音乐库」直接搜 平台曲库、试听完入库；两种都存进 scripts/fx/bgm/。每条成片用自己的下拉选一首，选「不加配乐」的那条不动音轨。选好之后要点上面的「保存改动」才写进 hooks.json。'),
    el('div', { className: 'row', style: 'align-items:center' }, hkBgmBtn, hkBgmInput),
    hkBgmList, hkBgmState,
    el('p', { style: 'font-weight:600;margin:16px 0 4px' }, '配音（口播）'),
    el('p', { className: 'muted' }, '自己生成的口播（在线配音、其他语音合成、真人录音）一次可以传多个：mp3、m4a、wav、aac、ogg、flac，单个不超过 30MB，存进 scripts/fx/voice/，和页面上合成的那条放在同一个库。这里只管理文件，不改任何成片；每条成片在自己的「配音文件」下拉里选一条、按真实时长排进时间轴。点名字试听，点 ✕ 删文件（还有成片在用时会给提示）。'),
    el('div', { className: 'row', style: 'align-items:center' }, hkVoiceBtn, hkVoiceInput),
    hkVoiceLib, hkVoiceState,
    el('details', { style: 'margin:10px 0' },
      el('summary', { style: 'cursor:pointer;font-weight:600' }, '音乐库（搜 平台曲库，搜到就入库）'),
      el('p', { className: 'muted' }, '音乐搜索提供三个来源：「带货达人音乐」是某个达人账号可用的音乐，必须填关键词；「商用热门」是商用音乐库 7 天热门榜，按国家出榜，不用关键词；「已收藏音乐」是你在发布服务中收藏过的曲子。试听和下载都要本机能连上 平台的音频服务器，连不上时先把本机代理开起来。入库的音频和手传的一样落在 scripts/fx/bgm/；版权和平台审核自己判断——用平台曲库的原曲当背景音乐，发布后可能被识别成他人音乐。'),
      el('div', { className: 'row', style: 'align-items:center;flex-wrap:wrap' }, hkMusKw, hkMusSrc, hkMusRegion, hkMusGo),
      hkMusState, hkMusList),
    el('p', { style: 'font-weight:600;margin:16px 0 4px' }, '叠到成片上（不用命令行）'),
    el('p', { className: 'muted' }, '先勾选要处理的成片，再点「1. 先出预览图」：只给勾选的每条抽一帧画上钩子文字，没勾的一条都不出；只出图、不改任何成片，配乐混不进图里所以预览不带声音。逐张看有没有压住画面里已有的字、有没有挡住产品；确认没问题再点「2. 确认叠加」。叠加同样只动勾选的，会覆盖 output/ 里的成片，原片先备份到 output_orig/，处理过的记在 output_orig/done.json。已经发布过的成片不建议再改。'),
    el('div', { className: 'row', style: 'align-items:center' }, el('span', { className: 'muted' }, '配乐音量'), hkVol, hkVolTxt, hkForceWrap),
    el('div', { className: 'row', style: 'align-items:center' }, hkPrevBtn, hkApplyBtn),
    el('p', { className: 'muted' }, '要走剪映精修（改字体、换花字、调音乐、加转场）：先勾选，再点「导出剪映包」——剪映 11 的草稿文件是加密的，程序写不进去，所以导出的是成片 + 钩子字幕 .srt + 配乐说明，在剪映里拖进去对齐，1 分钟一条。这条和下面的「确认叠加」二选一：导出包不要再叠加，叠加会直接改写 output 里的成片。'),
    el('div', { className: 'row', style: 'align-items:center' }, hkPackBtn, hkPackOpen),
    hkFxState, hkPrevGrid, hkFxLog,
    hkBatchBox, hkLibBox,
    hkList);
  // 工具条建完了：先画一次空状态（全选、批量写钩子、保存改动都禁用），免得第一次读成片前
  // 按钮看着是能点的。之后每次勾选/改字都由 hkRefresh 调 hkBarSync 跟进。
  hkBarOn = true;
  hkBarSync();
  const pg = el('div', { hidden: true }, pgProdCard, pgInfoCard, pgParamCard, pgOutCard, pgChatCard);
  // 成片文字钩子页位于自动发布页之前。
  // 钩子按产品名称和说明来写，这两个框仍在「提示词制作」第 2 步；没填时生成按钮会提示去那边填。
  const fx = el('div', { hidden: true }, pgHookCard);
  const bPg = el('button', { onclick: () => show('pg') }, '脚本与素材');
  const bFx = el('button', { onclick: () => show('fx') }, '编辑成片');
  const stats = el('div', { hidden: true }, stCard, historyCard);
  const videoPanel = el('div', null, keyCard, geelarkCard, chanCard, acctCard, prodCard, vidCard, paramCard, textCard, draftCard, postCard);
  const getImageMarket = () => window.WorkbenchMarkets.get(mktSel.value);
  const photos = window.createImagePublishPanel?.({
    el, api, post, confirm, getMarket: getImageMarket, listAccountPages, analyzeAcct, accountOption, parseLocal, fmt,
    onProductChange: () => ux?.updateBatch?.()
  });
  const videoMode = el('button', { type: 'button', onclick: () => { setPublishMode(false); show('pub'); } }, '视频');
  const photoMode = el('button', { type: 'button', onclick: () => { setPublishMode(true); show('pub'); } }, '图文轮播');
  const formatPicker = el('div', { className: 'pub-format', role: 'group', 'aria-label': '发布内容类型' }, videoMode, photoMode);
  const pub = el('div', { hidden: true }, photos ? formatPicker : null, videoPanel, photos?.node);
  function setPublishMode(usePhotos, selected) {
    if (!photos) return;
    videoPanel.hidden = usePhotos;
    photos.node.hidden = !usePhotos;
    videoMode.setAttribute('aria-pressed', String(!usePhotos));
    photoMode.setAttribute('aria-pressed', String(usePhotos));
    if (usePhotos) photos.open(selected);
    ux?.updateBatch?.();
  }
  setPublishMode(false);
  const bGen = el('button', { onclick: () => show('gen') }, '生成视频');
  const bPub = el('button', { onclick: () => show('pub') }, '排期发布');
  const bSt = el('button', { onclick: () => show('stats') }, '数据复盘');
  // 第 6 页「AI 制作图文」：页面代码在 imagetext.js，这里只建按钮并挂进标签栏。
  const itPage = window.createImageTextPage ? window.createImageTextPage({ el, api, post, confirm, shrinkImage: pgShrink,
    getMarket: getImageMarket, onOpenPublish: draft => {
      setPublishMode(true, draft);
      show('pub');
    }
  }) : el('div', { hidden: true }, el('section', { className: 'card' }, el('p', { className: 'muted bad' }, '图文页脚本 imagetext.js 没有载入。')));
  const bIt = el('button', { onclick: () => show('it') }, 'AI 制作图文');
  main.append(el('div', { className: 'tabs' }, bPg, bGen, bFx, bPub, bSt, bIt), pg, gen, fx, pub, stats, itPage);

  let inited = false;
  let stLoaded = false;
  function show(which) {
    const tab = which === true ? 'pub' : (which || 'gen');
    const needsMarket = !marketKey && ['pg', 'gen', 'fx', 'pub', 'it'].includes(tab);
    itPage.hidden = needsMarket || tab !== 'it';
    bIt.className = tab === 'it' ? 'on' : '';
    if (tab === 'it' && !needsMarket && itPage.refresh) itPage.refresh();
    const isPub = tab === 'pub' && !needsMarket;
    if (window.history?.replaceState && window.location) {
      const address = new URL(window.location.href);
      const photoView = isPub && videoPanel.hidden;
      if ((photoView && address.hash !== '#image-drafts') || (!photoView && address.hash === '#image-drafts')) {
        address.hash = photoView ? 'image-drafts' : '';
        window.history.replaceState(window.history.state, '', address.href);
      }
    }
    gen.hidden = needsMarket || tab !== 'gen';
    fx.hidden = needsMarket || tab !== 'fx';
    pub.hidden = !isPub;
    stats.hidden = tab !== 'stats';
    pg.hidden = needsMarket || tab !== 'pg';
    bPg.className = tab === 'pg' ? 'on' : '';
    if (!needsMarket && tab === 'pg' && !pgInited) { pgInited = true; pgInit(); }
    bGen.className = tab === 'gen' ? 'on' : '';
    bFx.className = tab === 'fx' ? 'on' : '';
    if (tab === 'fx' && !needsMarket) pgLoadCfg();
    bPub.className = isPub ? 'on' : '';
    bSt.className = tab === 'stats' ? 'on' : '';
    if (isPub && !videoPanel.hidden && !inited) { inited = true; loadKeyState(); loadTextCfg(); loadDrafts(); }
    if (isPub && !videoPanel.hidden) loadVideos();
    if (tab === 'stats' && !stLoaded) { stLoaded = true; loadStats(); }
    if (tab === 'settings') { loadKeyState(); loadGeelarkConfig(); loadTextCfg(); loadCaseConfig(); }
    if (ux) ux.show(tab);
  }

  // ---- 密钥 ----
  async function loadKeyState() {
    try {
      const c = await api('/api/pub/config');
      if (window.sandboxMode) { note(keyState, '已连接离线模拟服务，无需真实密钥', 'ok'); return; }
      note(keyState, c.has_key ? '已配置发布密钥（' + (c.source === 'env' ? '环境变量' : '本机配置') + '）' : '还没有发布密钥，请填写后保存', c.has_key ? 'ok' : 'bad');
    } catch (e) { note(keyState, '读取失败：' + e.message + '（服务端还没加载自动发布模块时会 404）', 'bad'); }
  }
  async function saveKey() {
    try { await post('/api/pub/config', { api_key: keyIn.value.trim() }); keyIn.value = ''; } catch (e) { note(keyState, e.message, 'bad'); return; }
    loadKeyState();
  }

  function showGeelarkConfig(config) {
    const status = config.source === 'env' ? '当前生效的凭据来自环境变量。' : '当前生效的 Token 已保存到本机。';
    note(geelarkSaved, config.configured ? status : '尚未配置 Token。');
  }
  function trimGeelarkInput(text) {
    return text.replace(/^[\s\u200B]+|[\s\u200B]+$/gu, '');
  }
  function checkGeelarkPaste(event) {
    if (/[\r\n]/.test(trimGeelarkInput(event.clipboardData?.getData('text/plain') || ''))) {
      event.preventDefault();
      note(geelarkConnection, '所粘贴的内容有多行。请单独复制 GeeHub 的 Token。', 'bad');
    }
  }
  function geelarkTokenEdited() {
    note(geelarkConnection, trimGeelarkInput(geelarkToken.value) ? '输入框中的 Token 尚未保存。' : '');
  }
  async function loadGeelarkConfig() {
    if (window.sandboxMode !== false || geelarkSave.disabled) return;
    const version = ++geelarkConfigVersion;
    try {
      const config = await api('/api/pub/geelark-config');
      if (version === geelarkConfigVersion) showGeelarkConfig(config);
    } catch (e) {
      if (version === geelarkConfigVersion) note(geelarkSaved, '读取配置失败：' + e.message, 'bad');
    }
  }
  function setGeelarkBusy(busy) {
    geelarkToken.disabled = geelarkSave.disabled = geelarkTest.disabled = busy || window.sandboxMode !== false;
  }
  async function saveGeelarkToken() {
    if (window.sandboxMode !== false || geelarkSave.disabled) return;
    const token = trimGeelarkInput(geelarkToken.value);
    if (!token) return note(geelarkConnection, '请输入要保存的 Token。');
    ++geelarkConfigVersion;
    setGeelarkBusy(true);
    note(geelarkConnection, '正在保存…');
    try {
      const config = await post('/api/pub/geelark-config', { token });
      showGeelarkConfig(config);
      if (trimGeelarkInput(geelarkToken.value) === token) geelarkToken.value = '';
      if (trimGeelarkInput(geelarkToken.value)) geelarkTokenEdited();
      else note(geelarkConnection, (config.source === 'env' ? '本机 Token 已保存。' : '') + '尚未测试连接。');
    } catch (e) { note(geelarkConnection, '输入框中的 Token 保存失败：' + e.message, 'bad'); }
    finally { setGeelarkBusy(false); }
  }
  async function testGeelarkConnection() {
    if (window.sandboxMode !== false || geelarkTest.disabled) return;
    if (trimGeelarkInput(geelarkToken.value)) return note(geelarkConnection, '输入框中有未保存的 Token。请先保存，或清空输入框后测试当前配置。');
    setGeelarkBusy(true);
    note(geelarkConnection, '正在读取云手机…');
    try {
      const result = await post('/api/pub/geelark-test', {});
      note(geelarkConnection, '已连接 GeeLark，可见云手机 ' + result.total + ' 台。', 'ok');
    } catch (e) { note(geelarkConnection, '连接测试失败：' + e.message, 'bad'); }
    finally { setGeelarkBusy(false); }
  }

  // ---- 文本模型 ----
  async function loadTextCfg() {
    try {
      const c = await api('/api/pub/text-config');
      tBase.value = c.base_url || '';
      tModel.value = c.model || '';
      tConsent.checked = !!c.consent;
      // 服务端可能返回 true / false（旧 config）或预算数字（新），统一落到对应的 option；没这个 option 就落「关闭」。
      const lv = (sel, v) => { const s = String(Number(v) || 0); sel.value = Array.from(sel.options).some(o => o.value === s) ? s : '0'; };
      lv(tThinkScript, c.think_script);
      lv(tThinkVoice, c.think_voice);
      tBase.disabled = tModel.disabled = tConsent.disabled = tThinkScript.disabled = tThinkVoice.disabled = window.sandboxMode === true;
      if (window.sandboxMode) { note(tState, '已连接离线模拟服务，无需真实密钥', 'ok'); return; }
      note(tState, (c.has_key ? '已配置文本模型密钥' : '还没有文本模型密钥') + (c.model ? '，型号 ' + c.model : '，还没填型号') + (c.consent ? '，已同意发送' : '，还没有同意发送') + (c.think_script ? '，脚本思考 ' + c.think_script : '') + (c.think_voice ? '，口播思考 ' + c.think_voice : '') + (c.from_env ? '（环境变量优先）' : '（本机配置）'), c.has_key && c.model && c.consent ? 'ok' : 'bad');
    } catch (e) { note(tState, '读取失败：' + e.message + '（服务端还没加载新版模块时会 404）', 'bad'); }
  }
  async function saveText() {
    try {
      await post('/api/pub/text-config', { base_url: tBase.value.trim(), api_key: tKey.value.trim(), model: tModel.value.trim(), consent: tConsent.checked, think_script: Number(tThinkScript.value) || 0, think_voice: Number(tThinkVoice.value) || 0 });
      tKey.value = '';
    } catch (e) { note(tState, e.message, 'bad'); return; }
    loadTextCfg();
  }

  // ---- 账号 ----
  function fillProdAcct() {
    const keep = prodAcct.value;
    prodAcct.textContent = '';
    const accounts = S.accounts.filter(a => a.id != null && a.id !== '' && a.channel === 'shop' && a.country === S.country);
    accounts.forEach(a => prodAcct.append(productAccountOption(a)));
    prodAcct.value = accounts.some(a => String(a.id) === keep) ? keep : String(accounts[0]?.id ?? '');
    if (keep !== prodAcct.value) clearPublishProducts();
  }
  function renderAccounts() {
    acctBody.textContent = '';
    const days = acctSchedule.result ? window.AccountSchedule.daysFrom(acctSchedule.pageStart || acctSchedule.result.startDay, 7) : [];
    acctHead.textContent = '';
    acctHead.append(el('tr', null, ...['选', '用户名', '国家 / 账号类型', '语言', '店铺 / 标签'].map(x => el('th', null, x)),
      ...days.map(day => el('th', { className: 'acct-day-heading' }, day + (day === acctSchedule.result.startDay ? '（当天）' : ''), el('small', null, '待发布 / 已发布'))),
      el('th', null, '账号 id（查商品用）'), el('th', null, 'creatorId（发布用）')));
    acctScheduleControls.hidden = !S.accounts.length;
    acctRefresh.disabled = acctSchedule.loading || !S.accounts.length;
    acctPrev.disabled = !acctSchedule.result || (acctSchedule.pageStart || acctSchedule.result.startDay) <= acctSchedule.result.startDay;
    acctNext.disabled = acctToday.disabled = acctDate.disabled = !acctSchedule.result;
    if (acctSchedule.result) {
      acctDate.min = acctSchedule.result.startDay;
      acctDate.value = days[0];
      acctRange.textContent = '统计时区：' + tzSel.value + ' · ' + days[0] + ' 至 ' + days[6];
    } else acctRange.textContent = '';

    renderAcctFilter();
    S.accounts.filter(acctVisible).forEach(a => {
      const ok = a.id != null && a.id !== '' && !!a.creatorId;
      const cid = String(a.creatorId);
      const cb = el('input', { type: 'checkbox', disabled: !ok, checked: S.checked.has(cid), onchange: () => { if (cb.checked) S.checked.add(cid); else S.checked.delete(cid); updateAcctSel(); renderDrafts(); renderVideos(); } });
      const aLang = (COUNTRY_LANG[a.country] || []).join(' / ');
      acctBody.append(el('tr', null, el('td', null, cb), el('td', a.username ? accountDetails : null, a.username || '（无用户名）'), el('td', null, a.country + ' · ' + a.typeLabel), el('td', { className: 'muted' }, aLang || '—'), el('td', null, a.tags && a.tags.length ? a.tags.join('、') : '（无）'), ...days.map(day => accountDayCell(acctSchedule.result.byAccount[cid]?.[day])), el('td', accountDetails, String(a.id != null ? a.id : '')), el('td', accountDetails, a.creatorId ? cid : '缺少 creatorId，不能用来发布')));
    });
    if (days.length && S.accounts.length) {
      const visible = S.accounts.filter(acctVisible);
      const counts = day => visible.reduce((sum, a) => {
        const c = acctSchedule.result.byAccount[String(a.creatorId)]?.[day];
        if (c) for (const key of ['pending','published','uncertain']) sum[key] += c[key];
        return sum;
      }, { pending: 0, published: 0, uncertain: 0 });
      acctBody.append(el('tr', { className: 'acct-schedule-total' }, el('td', { colSpan: 5 }, '当前筛选合计 · ' + visible.length + ' 个账号'), ...days.map(day => accountDayCell(counts(day))), el('td', { colSpan: 2 })));
    }
    fillProdAcct();
  }
  function accountDayCell(counts) {
    const c = counts || { pending: 0, published: 0, uncertain: 0 };
    const partial = !acctSchedule.complete;
    const number = n => partial ? (n ? '≥' + n : '—') : String(n);
    return el('td', { className: 'acct-day-cell' },
      el('span', { className: 'acct-count-pending', title: '待发布' }, number(c.pending)), ' / ',
      el('span', { className: 'acct-count-published', title: '已发布' }, number(c.published)),
      c.uncertain ? el('small', { className: 'acct-count-uncertain' }, '待核实 ' + number(c.uncertain)) : null);
  }
  function moveAccountDays(offset) {
    if (!acctSchedule.result) return;
    const day = window.AccountSchedule.addDays(acctSchedule.pageStart || acctSchedule.result.startDay, offset);
    acctSchedule.pageStart = day < acctSchedule.result.startDay ? acctSchedule.result.startDay : day;
    renderAccounts();
  }
  function rebuildAccountSchedule(reset = false) {
    if (!acctSchedule.loadedAt || !window.AccountSchedule) return;
    acctSchedule.result = window.AccountSchedule.build({ accounts: S.accounts, posts: acctSchedule.posts, channel: S.channel, tz: tzSel.value, loadedAt: acctSchedule.loadedAt });
    if (reset || !acctSchedule.pageStart || acctSchedule.pageStart < acctSchedule.result.startDay) acctSchedule.pageStart = acctSchedule.result.startDay;
    const r = acctSchedule.result;
    const problems = [];
    if (r.unknown) problems.push(r.unknown + ' 条状态待核实');
    if (r.unmatched) problems.push(r.unmatched + ' 条未匹配到当前账号');
    if (r.missingDate) problems.push(r.missingDate + ' 条缺少有效日期');
    if (r.fallbackPublishedDate) problems.push(r.fallbackPublishedDate + ' 条已发布记录缺少实际发布时间，按计划日期统计');
    note(acctScheduleNote,
      (acctSchedule.loading ? '正在加载；当前数字尚不完整。' : acctSchedule.complete ? '已加载完整发布记录。' : '统计未加载完整：' + acctSchedule.warning + '；“—”不代表 0，数字为已加载下限。') +
      ' 从 ' + r.startDay + ' 起按 ' + tzSel.value + ' 统计，当前日期范围至 ' + r.endDay + '；可按 7 天翻页或跳转日期。仅统计发布服务已提交的视频任务，未提交草稿不计入；失败和取消不计入待发布或已发布。' +
      (problems.length ? ' ' + problems.join('；') + '。' : ''), acctSchedule.complete ? 'ok' : '');
    renderAccounts();
  }
  tzSel.addEventListener('change', () => rebuildAccountSchedule(true));
  async function loadAccountSchedule() {
    if (!S.accounts.length) return;
    const sequence = ++acctSchedule.sequence;
    const channel = S.channel;
    Object.assign(acctSchedule, { posts: [], loadedAt: Date.now(), result: null, pageStart: '', complete: false, warning: '', loading: true });
    rebuildAccountSchedule(true);
    try {
      const result = await window.AccountSchedule.collectPages((pageNumber, pageSize) => {
        if (sequence !== acctSchedule.sequence) throw new Error('加载已切换');
        return api('/api/pub/posts?' + new URLSearchParams({ pageSize: String(pageSize), pageNumber: String(pageNumber), platform: channel === 'business' ? 'TIKTOK_BUSINESS' : 'TIKTOK_SHOP' }));
      }, { onPage: page => {
        if (sequence === acctSchedule.sequence) note(acctScheduleNote, '正在读取每日发布数量…已读取 ' + (typeof page === 'number' ? page : page.pageNumber || '') + ' 页');
      } });
      if (sequence !== acctSchedule.sequence || channel !== S.channel) return;
      Object.assign(acctSchedule, { posts: result.items, complete: result.complete, warning: result.warning || '', loading: false });
      rebuildAccountSchedule(true);
    } catch (e) {
      if (sequence !== acctSchedule.sequence) return;
      Object.assign(acctSchedule, { complete: false, warning: e.message, loading: false });
      rebuildAccountSchedule(true);
    }
  }
  async function loadAccounts() {
    const sequence = ++accountLoadSequence;
    const channel = S.channel;
    acctSchedule.sequence++;
    Object.assign(acctSchedule, { posts: [], loadedAt: 0, result: null, pageStart: '', complete: false, warning: '', loading: false });
    renderAccounts();
    note(acctScheduleNote, '等待账号加载…');
    note(acctState, '读取中…');
    try {
      const result = await listAccountPages(channel, () => sequence === accountLoadSequence && channel === S.channel);
      if (!result) return;
      raw(acctRaw, result.raw);
      S.accounts = result.rows.map(a => ({ ...analyzeAcct(a, channel), id: pick(a, ['id']), creatorId: pick(a, ['creatorId']), username: accountName(String(pick(a, ['username', 'nickname', 'creatorUsername']))) }));
      S.type = '';
      S.checked = new Set(pickedAccounts().map(a => String(a.creatorId)));
      renderAccounts();
      const matches = S.accounts.filter(acctVisible).length;
      note(acctState, (S.country || '尚未选择国家') + ' · ' + (channel === 'shop' ? 'TikTok Shop' : 'TikTok Business') + '，可选 ' + matches + ' 个账号。' + (matches ? '' : '请检查该国家的账号授权和国家标签。'), matches ? 'ok' : 'bad');
      await loadAccountSchedule();
    } catch (e) { if (sequence === accountLoadSequence) { note(acctState, '读取失败：' + e.message, 'bad'); note(acctScheduleNote, '账号加载失败，每日统计尚未加载，请重试。', 'bad'); } }
  }

  // ---- 商品 ----
  function clearPublishProducts() {
    publishProductRequest++;
    prodBody.textContent = '';
    prodRaw.textContent = '';
    prodState.textContent = '';
  }
  for (const control of [prodAcct, prodSrc, prodKw]) control.addEventListener(control === prodKw ? 'input' : 'change', clearPublishProducts);
  async function loadProducts() {
    if (!S.market || S.channel !== 'shop' || !prodAcct.value) return note(prodState, '请选择当前国家的带货账号', 'bad');
    clearPublishProducts();
    const sequence = publishProductRequest;
    const source = prodSrc.value;
    const kw = prodKw.value.trim();
    note(prodState, '读取中…');
    try {
      const qs = new URLSearchParams({ id: prodAcct.value, source, market: S.market, pageSize: '20' });
      if (kw && source === 'shop') qs.set('titleKeyword', kw);
      const r = await api('/api/pub/products?' + qs.toString());
      if (sequence !== publishProductRequest) return;
      raw(prodRaw, r);
      const list = listOf(r).filter(x => source !== 'showcase' || String(pick(x, ['title','name','productName','product_name'])).toLowerCase().includes(kw.toLowerCase()));
      prodBody.textContent = '';
      list.forEach(x => {
        const pid = String(pick(x, ['productId', 'id', 'product_id']));
        const title = String(pick(x, ['title', 'name', 'productName', 'product_name']));
        const row = el('tr', { className: 'hist', onclick: () => {
          if (sequence !== publishProductRequest) return;
          pId.value = pid;
          pTitle.value = cut30(title);
          pSource.value = source === 'showcase' ? 'SHOWCASE' : 'SHOP';
        } }, productThumbCell(pgImgOf(x).thumb), el('td', null, pid), el('td', { className: 'wrap' }, title));
        prodBody.append(row);
      });
      note(prodState, list.length ? '共 ' + list.length + ' 个商品，点一行填到下面「本批使用的商品」。字段名按实际响应识别，识别不出来请看原始响应后手填。' : '没有识别到商品列表，请展开原始响应查看结构', list.length ? 'ok' : 'bad');
    } catch (e) { if (sequence === publishProductRequest) note(prodState, '读取失败：' + e.message, 'bad'); }
  }

  // ---- 成片 ----
  function vidShown() { return S.videos.filter(v => !!S.market && v.market === S.market && (vTab === 'pub') === !!v.published); }
  function vidCount() {
    const unassigned = S.videos.filter(v => !v.market).length;
    note(vidState, (S.country || '尚未选择国家') + ' · 本页 ' + vidShown().length + ' 个已审核成片，已选 ' + S.picked.size + ' 个。' + (unassigned ? '另有 ' + unassigned + ' 个历史成片待在编辑成片页确认国家。' : ''));
  }
  function publishedTo(video) {
    const users = (video.pubUsers || []).flatMap((name, i) => [i ? '、' : '', el('span', accountDetails, name)]);
    if (video.pubStatus) users.push('（' + video.pubStatus + '）');
    if (video.other) users.push((video.pubUsers?.length ? '、' : '') + '其他渠道');
    return users;
  }
  function renderVideos() {
    vidBody.textContent = '';
    vidTabs.textContent = '';
    [['unpub', '未发布'], ['pub', '已发布 / 进行中']].forEach(([k, name]) => {
      const n = S.videos.filter(v => !!S.market && v.market === S.market && (k === 'pub') === !!v.published).length;
      vidTabs.append(el('button', { className: 'sm' + (vTab === k ? ' primary' : ''), onclick: () => { vTab = k; renderVideos(); } }, name + '（' + n + '）'));
    });
    const { langs } = acctLangs();
    vidShown().forEach(v => {
      const cb = el('input', { type: 'checkbox', checked: S.picked.has(v.id), onchange: () => { if (cb.checked) S.picked.add(v.id); else S.picked.delete(v.id); vidCount(); } });
      // 生成时记过市场就以市场为准（比从台词推断可靠）；没记过才用推断出来的语言。
      const mkt = MARKETS.find(m => m.key === v.market);
      const vLang = vidLangOf(v);
      const mismatch = !!(vLang && langs.size && !langs.has(vLang));
      const identity = v.source === 'external_upload' ? [v.label, v.original_name].filter(Boolean).join(' · ') : (v.label ? v.label + ' · ' + v.id : v.id);
      vidBody.append(el('tr', null, el('td', null, cb), el('td', null, identity), el('td', { className: mkt ? '' : 'muted' }, mkt ? mkt.name : '未标'), el('td', { className: mismatch ? 'bad' : 'muted' }, (vLang || '未知') + (mkt ? '（已标）' : '（推断）') + (mismatch ? ' ⚠ 和账号语言对不上' : '')), el('td', null, (v.bytes / 1048576).toFixed(1) + ' MB'), el('td', null, new Date(v.mtime).toLocaleString()), el('td', null, v.published ? publishedTo(v) : '')));
    });
    vidCount();
  }
  // 把审核过、但已在别的渠道发布的成片标成已发布（只记在本机，不调用灵途，不占发布名额）；也可以取消标记。
  async function markOther(on) {
    const ids = Array.from(S.picked).filter(id => { const v = S.videos.find(x => x.id === id); return v && (on ? !v.published : v.other); });
    if (!ids.length) return note(vidState, on ? '请先勾选要标记的成片（已经已在平台发布的成片不用标）' : '请先勾选带「其他渠道」标记的成片', 'bad');
    if (!confirm((on ? '把选中的 ' + ids.length + ' 个成片标为「其他渠道已发布」？它们会移到「已发布 / 进行中」，之后不能再在这里排期或发布；只记在本机，不调用发布服务，不占发布名额。' : '取消选中的 ' + ids.length + ' 个成片的「其他渠道已发布」标记？它们会回到「未发布」。'))) return;
    try {
      for (const id of ids) await post('/api/pub/other', { id, other: on });
      ids.forEach(id => S.picked.delete(id));
      await loadVideos();
      note(vidState, (on ? '已标记 ' : '已取消标记 ') + ids.length + ' 个成片。', 'ok');
    } catch (e) { note(vidState, '操作失败：' + e.message, 'bad'); }
  }
  async function loadVideos() {
    try {
      const r = await api('/api/pub/videos');
      S.videos = r.files || [];
      S.videos.forEach(v => (v.pubUsers || []).forEach(accountName));
      S.picked = new Set(Array.from(S.picked).filter(id => S.videos.some(v => v.id === id && v.market === S.market)));
      renderVideos();
    } catch (e) { note(vidState, '读取失败：' + e.message, 'bad'); }
  }

  // ---- 草稿 ----
  const cleanDrafts = () => S.drafts.map(d => { const c = Object.assign({}, d); delete c._res; return c; });

  function renderDrafts() {
    const showLinkTitle = S.drafts.length ? S.drafts.some(d => d.channel !== 'business') : S.channel === 'shop';
    const headings = ['#', '视频', '账号', '发布时间（目标时区）'];
    if (showLinkTitle) headings.push('商品链接标题（≤30 字）');
    headings.push('视频标题（含话题标签）', '校验', '');
    draftHeadRow.textContent = '';
    draftHeadRow.append(...headings.map(label => el('th', { scope: 'col' }, label)));
    draftBody.textContent = '';
    const accts = pickedAccounts();
    S.drafts.forEach((d, i) => {
      accountName(d.username);
      const opts = accts.map(a => ({ creatorId: String(a.creatorId), id: String(a.id), username: a.username, country: a.country, typeLabel: a.typeLabel }));
      if (!opts.some(o => o.creatorId === String(d.creatorId))) opts.push({ creatorId: String(d.creatorId), id: String(d.accountId), username: d.username, country: d.accountCountry || '国家待核对', typeLabel: d.accountType || (d.channel === 'business' ? 'TikTok Business' : 'TikTok Shop 达人') });
      const r = d._res;
      const res = el('td', { className: 'draft-check ' + (r ? (r.ok ? 'ok' : 'bad') : '') }, r ? (r.ok ? '通过' + (r.warnings.length ? '（' + r.warnings.join('；') + '）' : '') : r.errors.join('；')) : '');
      function clearCheck() {
        delete d._res;
        res.textContent = '';
        res.className = 'draft-check';
        row.classList.remove('bad');
        dryBox.textContent = dryRaw.textContent = '';
      }
      const sel = el('select', { onchange: () => { const o = opts.find(x => x.creatorId === sel.value); d.creatorId = o.creatorId; d.accountId = o.id; d.username = o.username; d.accountCountry = o.country; d.accountType = o.typeLabel; clearCheck(); renderDrafts(); } },
        ...opts.map(o => accountOption(o.creatorId, o.username, o.username || o.creatorId, ' · ' + o.country + ' · ' + o.typeLabel)));
      sel.value = String(d.creatorId);
      const tm = el('input', { value: fmt(d.scheduledAt, d.scheduledTz), size: '16', title: '格式 2026-11-07 14:30，时区 ' + d.scheduledTz, onchange: () => {
        const t = parseLocal(tm.value, d.scheduledTz);
        if (Number.isNaN(t)) { tm.style.borderColor = 'var(--bad)'; } else { tm.style.borderColor = ''; d.scheduledAt = t; clearCheck(); }
      } });
      let linkCell;
      if (showLinkTitle) {
        linkCell = el('td');
        if (d.channel !== 'business') {
          const linkTitle = el('input', { className: 'draft-link-title', 'aria-label': '商品链接标题', value: d.product?.title || '', oninput: () => {
            d.product = { ...d.product, title: limitLinkTitle(linkTitle) };
            clearCheck();
          } });
          linkCell.append(linkTitle);
        }
      }
      const caption = el('textarea', { className: 'draft-caption', 'aria-label': '视频标题（含话题标签）', rows: 2, value: d.title || '', oninput: () => {
        d.title = caption.value;
        clearCheck();
      } });
      const row = el('tr', { className: r && !r.ok ? 'bad' : '' },
        el('td', null, String(i + 1)), el('td', null, (d.channel === 'business' ? '[不带货] ' : '') + ((S.videos.find(v => v.id === d.videoId) || {}).label || d.videoId.slice(-12))), el('td', null, sel), el('td', null, tm), linkCell, el('td', null, caption), res,
        el('td', null, modeEl('button', { className: 'sm', onclick: () => publishOne(i) }, '发布这条', '模拟发布这条'), ' ', el('button', { className: 'sm danger', onclick: () => { S.drafts.splice(i, 1); clearCheck(); renderDrafts(); } }, '删除')));
      draftBody.append(row);
    });
  }

  async function makePlan() {
    const accts = pickedAccounts();
    const videos = Array.from(S.picked);
    const scope = publishScopeVersion;
    if (!S.market || videos.some(id => !S.videos.some(v => v.id === id && v.market === S.market))) return note(planState, '请先选择本批国家和同一国家的成片', 'bad');
    if (!accts.length) return note(planState, '请先在「1. 发布账号」里勾选账号', 'bad');
    if (!videos.length) return note(planState, '请先在「3. 选择成片」里勾选视频', 'bad');
    if (!selectedHours().length) return note(planState, '请先在「4. 排期参数」里勾选至少一个发布时段', 'bad');
    if (S.channel === 'shop' && (!pId.value.trim() || !pTitle.value.trim())) return note(planState, '请先在挂车商品信息中填好 productId 和本批商品链接标题', 'bad');
    note(planState, '生成中…');
    try {
      const r = await post('/api/pub/plan', {
        market: S.market, videos, accounts: accts.map(a => ({ id: String(a.id), creatorId: String(a.creatorId), username: a.username, country: a.country, typeLabel: a.typeLabel })), tz: tzSel.value,
        dailyPerAccount: Number(fDaily.value), minGapMin: Number(fGap.value), hours: selectedHours(),
        jitterMin: Number(fJit.value), globalDailyCap: Number(fGlobal.value), startDate: fStart.value,
        channel: S.channel, product: S.channel === 'business' ? { productId: '', title: '', source: 'SHOP' } : { productId: pId.value.trim(), title: pTitle.value.trim(), source: pSource.value },
        titleTemplate: fTpl.value, tags: fTags.value.split(/[ ,，、#]+/).filter(Boolean), isAiGenerated: fAi.checked,
      });
      if (scope !== publishScopeVersion) return;
      publishScopeVersion++;
      S.drafts = r.drafts;
      draftViews.set(S.channel, S.drafts);
      dryBox.textContent = dryRaw.textContent = '';
      renderDrafts();
      note(planState, '已生成 ' + r.drafts.length + ' 条草稿（还没有发布，也还没有保存）' + (r.overflow ? '；还有 ' + r.overflow + ' 个视频排不进未来 14 天，请调大每日上限、多勾选几个发布时段或减少视频' : '') + '。可以逐条编辑，核对后点「发布前检查」。', r.overflow ? 'bad' : 'ok');
    } catch (e) { note(planState, '生成失败：' + e.message, 'bad'); }
  }

  async function genTitles() {
    if (!S.drafts.length) return note(planState, '还没有草稿，先生成排期草稿', 'bad');
    if (!tConsent.checked) return note(planState, '请先在「AI 标题设置」勾选同意并点保存，不同意就不会发送任何内容', 'bad');
    const scope = publishScopeVersion;
    const batches = new Map();
    const originals = new Map();
    for (const d of S.drafts) {
      const product = d.product || {};
      const key = JSON.stringify([d.channel, product.productId, product.title, product.source]);
      originals.set(d, { title: d.title, product: d.product });
      if (!batches.has(key)) batches.set(key, []);
      batches.get(key).push(d);
    }
    let ok = 0, edited = 0;
    const errs = [];
    try {
      for (const drafts of batches.values()) for (let i = 0; i < drafts.length; i += 8) {
        if (scope !== publishScopeVersion) return;
        const chunk = drafts.slice(i, i + 8);
        note(planState, 'AI 生成视频标题中… ' + (ok + edited + errs.length) + ' / ' + originals.size);
        const r = await post('/api/pub/titles', {
          market: S.market, channel: chunk[0].channel, product: originals.get(chunk[0]).product,
          items: chunk.map(d => ({ draftId: d.id, videoId: d.videoId })),
          maxChars: Number(tMax.value), tagCount: Number(tTags.value), lang: tLang.value,
        });
        if (scope !== publishScopeVersion) return;
        r.results.forEach(x => {
          const d = S.drafts.find(y => y.id === x.draftId);
          const before = originals.get(d);
          if (!x.ok) { errs.push((d ? d.videoId.slice(-6) + '：' : '') + x.error); return; }
          if (!before || d.title !== before.title || d.product !== before.product) { edited++; return; }
          d.title = x.title;
          delete d._res;
          dryBox.textContent = dryRaw.textContent = '';
          ok++;
        });
        renderDrafts();
      }
    } catch (e) { errs.push(e.message); }
    note(planState, '已为 ' + ok + ' 条草稿填入视频标题和话题标签' + (edited ? '；跳过 ' + edited + ' 条生成期间变更的草稿' : '') + (errs.length ? '；失败 ' + errs.length + ' 条（保留原标题）：' + errs.slice(0, 3).join('；') : '') + '。核对后可点「保存草稿」。', errs.length ? 'bad' : 'ok');
  }

  const draftUrl = () => '/api/pub/drafts?' + new URLSearchParams({ market: S.market, channel: S.channel });
  async function saveDrafts() {
    if (!S.market) return note(planState, '请先选择国家', 'bad');
    try { const r = await post(draftUrl(), { drafts: cleanDrafts() }); note(planState, '已保存 ' + r.saved + ' 条草稿到本机 pub/drafts.json', 'ok'); } catch (e) { note(planState, '保存失败：' + e.message, 'bad'); }
  }
  async function loadDrafts() {
    if (!S.market) return;
    const scope = publishScopeVersion;
    try {
      const r = await api(draftUrl());
      if (scope !== publishScopeVersion) return;
      S.drafts = r.drafts || [];
      draftViews.set(S.channel, S.drafts);
      dryBox.textContent = dryRaw.textContent = '';
      renderDrafts();
      if (S.drafts.length) note(planState, '已载入 ' + S.drafts.length + ' 条已保存的草稿');
    } catch (e) { note(planState, '载入失败：' + e.message, 'bad'); }
  }

  async function dryRun() {
    if (!S.drafts.length) return note(planState, '还没有草稿', 'bad');
    const scope = publishScopeVersion;
    try {
      const drafts = cleanDrafts();
      const r = await post('/api/pub/dryrun', { market: S.market, drafts, limits: { dailyPerAccount: Number(fDaily.value), minGapMin: Number(fGap.value), globalDailyCap: Number(fGlobal.value) } });
      if (scope !== publishScopeVersion) return;
      if (JSON.stringify(drafts) !== JSON.stringify(cleanDrafts())) return note(planState, '检查期间草稿有修改，请重新点「发布前检查」。');
      const map = new Map(r.items.map(it => [it.draftId, it]));
      S.drafts.forEach(d => { d._res = map.get(d.id); });
      renderDrafts();
      dryBox.textContent = '';
      dryBox.append(el('p', { className: 'muted ' + (r.okCount === r.total && !r.batchErrors.length ? 'ok' : 'bad') }, '干跑结果：' + r.okCount + ' / ' + r.total + ' 条通过。这一步没有调用任何发布接口。' + (r.batchErrors.length ? ' 批量问题：' + r.batchErrors.join('；') : '')));
      raw(dryRaw, r.items.map(it => it.request));
    } catch (e) { note(planState, '干跑失败：' + e.message, 'bad'); }
  }

  // ---- 真实发布：一次 1 条，两次确认 ----
  let publishing = false;
  async function publishOne(i) {
    const d = S.drafts[i];
    if (!d || publishing) return;
    const info = '账号：' + (accountDisplay(d.username || '') || (privacy?.hideAccounts ? '已隐藏' : d.creatorId)) + '\n成片：' + d.videoId + '\n发布时间：' + fmt(d.scheduledAt, d.scheduledTz) + '（' + d.scheduledTz + '）'
      + (d.channel === 'business' ? '' : '\n商品链接标题：' + (d.product?.title || '')) + '\n视频标题（含话题标签）：' + d.title;
    if (!confirm(modeCopy('真实发布 1 条：会把成片上传到发布服务，并创建发布任务。', '模拟发布 1 条，仅写入本机测试记录。') + '\n\n' + info + '\n\n确定继续吗？')) return;
    if (!confirm(modeCopy('再确认一次：这不是干跑，点确定后马上调用发布接口。', '再确认一次：点确定后写入本机测试记录。'))) return;
    publishing = true;
    note(planState, '发布中：上传成片可能要几分钟，请不要重复点击，也不要关页面…');
    try {
      const r = await post('/api/pub/publish-one', { confirm: true, draft: cleanDrafts()[i] });
      const rec = r.record || {};
      note(planState, '发布服务已接收：postId ' + (rec.postId || '（未返回）') + '，状态 ' + (rec.remoteStatus || '（未返回）') + '。成功只表示任务已接收，最终结果请到「6. 发布记录」确认。', 'ok');
    } catch (e) {
      note(planState, '发布未完成：' + e.message, 'bad');
    } finally {
      publishing = false;
    }
  }

  // ---- 批量发布：沿用 /api/pub/publish-one，按顺序一次发一条；任何一条失败或结果不确定就停，不自动重发 ----
  let stopBatch = false;
  async function publishBatch() {
    if (publishing) return;
    publishing = true;
    try { await runBatch(); } finally { publishing = false; btnStop.disabled = true; }
  }
  async function runBatch() {
    if (!S.drafts.length) return note(planState, '还没有草稿', 'bad');
    const scope = publishScopeVersion;
    const notOk = S.drafts.filter(d => !d._res || !d._res.ok).length;
    if (notOk) return note(planState, '批量发布前要先点「干跑校验」并且全部通过，现在有 ' + notOk + ' 条没校验或没通过', 'bad');
    const late = S.drafts.filter(d => d.scheduledAt < Date.now() + 61 * 60 * 1000).length;
    if (late) return note(planState, '有 ' + late + ' 条发布时间不到 1 小时以后，请重新生成排期草稿或改时间后再干跑', 'bad');
    let cap = 0, remain = 0;
    try {
      const r = await api('/api/pub/published?market=' + encodeURIComponent(S.market));
      cap = Number(r.realCap) || 0;
      const live = r.liveCount;
      remain = cap > 0 ? cap - live : Infinity;
    } catch (e) { return note(planState, '读取本机发布记录失败，没有发布：' + e.message, 'bad'); }
    if (scope !== publishScopeVersion) return;
    if (S.drafts.length > remain) return note(planState, '本批 ' + S.drafts.length + ' 条，但 real_cap 现在只剩 ' + Math.max(remain, 0) + ' 个名额（上限 ' + cap + '）。请先调大发布配置里的 real_cap，或删掉几条草稿', 'bad');
    const list = cleanDrafts();
    const lines = list.slice(0, 30).map((d, i) => (i + 1) + '. ' + (accountDisplay(d.username || '') || (privacy?.hideAccounts ? '已隐藏' : d.creatorId)) + ' · ' + ((S.videos.find(v => v.id === d.videoId) || {}).label || d.videoId.slice(-12)) + ' · ' + fmt(d.scheduledAt, d.scheduledTz));
    if (list.length > 30) lines.push('…… 另有 ' + (list.length - 30) + ' 条');
    if (!confirm(modeCopy('批量真实发布 ', '批量模拟发布 ') + list.length + ' 条：按顺序一条一条上传成片并创建发布任务。\n任何一条失败或结果不确定就立刻停止，后面的不发，也不会自动重发。\n发完会只读刷新一次远端状态。\n\n' + lines.join('\n') + '\n\n确定继续吗？')) return;
    if (!confirm(modeCopy('再确认一次：这不是干跑，点确定后马上开始调用发布接口，共 ', '再确认一次：点确定后开始写入本机测试记录，共 ') + list.length + ' 条。')) return;
    stopBatch = false;
    btnStop.disabled = false;
    let ok = 0, stopMsg = '';
    for (let i = 0; i < list.length; i++) {
      if (stopBatch || scope !== publishScopeVersion) { stopMsg = '按你的要求停止，后面 ' + (list.length - i) + ' 条没有发布'; break; }
      note(planState, '批量发布中 ' + (i + 1) + ' / ' + list.length + '：上传成片可能要几分钟，请不要关页面…');
      try {
        await post('/api/pub/publish-one', { confirm: true, draft: list[i] });
        ok++;
      } catch (e) {
        stopMsg = '第 ' + (i + 1) + ' 条没有完成，已停止，后面 ' + (list.length - i - 1) + ' 条没有发布：' + e.message;
        break;
      }
    }
    let syncMsg = '';
    if (ok) {
      try {
        const s = await post('/api/pub/published/refresh', { market: S.market, confirm: true, limit: 20 });
        syncMsg = '；已只读刷新远端状态 ' + s.checked + ' 条' + ((s.errors || []).length ? '，失败：' + s.errors.join('；') : '');
      } catch (e) { syncMsg = '；刷新远端状态失败：' + e.message; }
    }
    note(planState, '批量发布结束：成功 ' + ok + ' 条' + (stopMsg ? '，' + stopMsg : '') + syncMsg + '。成功只表示发布服务已接收，最终结果看「6. 发布记录」。', stopMsg ? 'bad' : 'ok');
    loadLocalPubs();
  }

  // ---- 刷新发布状态 ----
  async function syncPostStatus() {
    if (!confirm('这会请求发布服务：对本国有 postId、且远端状态还没到终态的发布记录，逐条只读查 post/detail，把远端状态回写到本机记录。\n不发布、不提交、不改期、不取消，也不改本机的发布状态（created、failed 那一列）。一次最多查 20 条。\n\n继续吗？')) return;
    note(syncState, '刷新中…');
    try {
      const r = await post('/api/pub/published/refresh', { market: S.market, confirm: true, limit: 20 });
      const ch = (r.changed || []).map(x => String(x.postId).slice(-6) + ' ' + (x.from || '（空）') + ' → ' + x.to);
      const errs = r.errors || [];
      note(syncState, '已查 ' + r.checked + ' 条，状态没变 ' + r.unchanged + ' 条' + (ch.length ? '，变化：' + ch.join('；') : '') + (r.skipped ? '，还有 ' + r.skipped + ' 条没查（超过一次上限）' : '') + (errs.length ? '。失败：' + errs.join('；') : '') + '。', errs.length ? 'bad' : 'ok');
    } catch (e) { note(syncState, '刷新失败：' + e.message, 'bad'); }
  }

  // ---- 本机发布记录与取消：取消只认本机 published.json 里的 postId，要确认两次 ----
  const LOCAL_DONE = new Set(['COMPLETED', 'SUCCESS', 'FAILED', 'SUBMIT_FAILED', 'PRE_CHECK_REJECTED', 'CANCELLED']);
  let cancelling = false;
  let localRows = [];
  // 排序取值：时间列给毫秒数（没有就是空，排最后），其余按文字比。
  const LOCAL_GET = {
    postId: x => String(x.postId || ''),
    status: x => String(x.status || ''),
    remote: x => String(x.remoteStatus || ''),
    at: x => (x.scheduledAt > 1e12 ? Number(x.scheduledAt) : ''),
    who: x => String(x.username || x.creatorId || ''),
    title: x => String(x.title || ''),
  };
  function paintLocalPubs() {
    localBody.textContent = '';
    let open = 0;
    sortRows(localRows, localSort, LOCAL_GET).forEach(x => {
      const can = !!x.postId && !LOCAL_DONE.has(String(x.remoteStatus || ''));
      if (can) open++;
      const btn = can ? el('button', { className: 'sm danger', onclick: () => cancelRec(x), title: '会请求发布服务：先只读查状态，没到终态才发取消，只发一次' }, '取消（会请求发布服务）') : null;
      const cells = [x.postId || '（无）', x.status || '', x.remoteStatus || '', x.scheduledAt > 1e12 ? fmt(x.scheduledAt, tzSel.value) : '', x.username || x.creatorId || '', preview(x.title, 40)];
      localBody.append(el('tr', null, ...cells.map((c, i) => el('td', i === 4 ? accountDetails : null, String(c))), el('td', null, btn)));
    });
    note(localState, localRows.length ? '共 ' + localRows.length + ' 条，其中 ' + open + ' 条远端状态还没到终态，可以取消（时间按上面选的时区显示；点表头排序，再点换方向）' : '本机还没有发布记录', localRows.length ? 'ok' : '');
  }
  async function loadLocalPubs() {
    note(localState, '读取本机发布记录中…（不请求发布服务）');
    try {
      const r = await api('/api/pub/published?market=' + encodeURIComponent(S.market));
      localRows = r.items || [];
      localRows.forEach(x => accountName(x.username));
      paintLocalPubs();
    } catch (e) { note(localState, '读取失败：' + e.message, 'bad'); }
  }
  async function cancelRec(x) {
    if (cancelling || !x || !x.postId) return;
    const info = '账号：' + (accountDisplay(x.username || '') || (privacy?.hideAccounts ? '已隐藏' : x.creatorId) || '') + '\npostId：' + x.postId + '\n远端状态（本机记录）：' + (x.remoteStatus || '（空）') + '\n计划时间：' + (x.scheduledAt > 1e12 ? fmt(x.scheduledAt, tzSel.value) : '（未知）');
    if (!confirm('这会请求发布服务：先只读查 post/detail，状态还没到终态才发 post/cancel，取消这条发布任务；只发一次，不自动重试。\n取消不能撤销；发布服务不允许再取消已完成、已失败或已取消的任务。\n\n' + info + '\n\n确定继续吗？')) return;
    if (!confirm('再确认一次：点确定后马上调用取消接口。')) return;
    cancelling = true;
    note(cancelState, '取消中…请不要重复点击，也不要关页面');
    try {
      const r = await post('/api/pub/published/cancel', { market: S.market, confirm: true, postId: String(x.postId) });
      note(cancelState, '取消请求已发出：' + String(r.postId).slice(-6) + ' 远端状态 ' + r.before + ' → ' + (r.after || '（回读失败：' + (r.afterError || '未知') + '）') + '。', r.after === 'CANCELLED' ? 'ok' : '');
    } catch (e) { note(cancelState, '取消未完成：' + e.message, 'bad'); }
    finally { cancelling = false; loadLocalPubs(); }
  }

  // ---- 发布记录 ----
  let postRows = [];
  const POST_GET = {
    postId: x => String(pick(x, ['postId', 'id']) || ''),
    status: x => String(pick(x, ['status']) || ''),
    title: x => String(pick(x, ['title']) || ''),
    at: x => { const at = Number(pick(x, ['scheduledAt', 'scheduleTime'])); return at > 1e12 ? at : ''; },
    who: x => String(pick(x, ['creatorUsername', 'username']) || ''),
    platform: x => String(pick(x, ['platform']) || ''),
  };
  function paintPosts() {
    postBody.textContent = '';
    sortRows(postRows, postSort, POST_GET).forEach(x => {
      const at = Number(pick(x, ['scheduledAt', 'scheduleTime']));
      const cells = [pick(x, ['postId', 'id']), pick(x, ['status']), preview(pick(x, ['title']), 40), at > 1e12 ? fmt(at, tzSel.value) : '', pick(x, ['creatorUsername', 'username']), pick(x, ['platform'])];
      postBody.append(el('tr', null, ...cells.map((c, i) => el('td', i === 4 ? accountDetails : null, String(c)))));
    });
    const shown = postRows.length;
    note(postState, shown ? '共 ' + shown + ' 条（时间按上面选的时区显示；点表头排序，再点换方向）' + (postAllWanted && shown >= postAllWanted ? '，可能还有更多，调大显示条数再查' : '') : '本国当前渠道没有符合条件的发布记录', shown ? 'ok' : '');
  }
  let postAllWanted = 0;
  async function loadPosts() {
    if (!S.market) return;
    const scope = publishScopeVersion;
    const channel = S.channel;
    note(postState, '读取' + S.country + '发布记录中…');
    try {
      const want = postSize.value === 'all' ? Infinity : (Number(postSize.value) || 50);
      const per = 200;
      const seen = new Set();
      let all = [], first = null, hasMore = false;
      for (let pn = 1; pn <= 50 && all.length < want; pn++) {
        const qs = new URLSearchParams({ market: S.market, platform: channel === 'business' ? 'TIKTOK_BUSINESS' : 'TIKTOK_SHOP', pageSize: String(per), pageNumber: String(pn) });
        if (postStatus.value) qs.set('status', postStatus.value);
        const r = await api('/api/pub/posts?' + qs.toString());
        if (scope !== publishScopeVersion) return;
        if (!first) first = r;
        const part = listOf(r);
        const fresh = part.filter(x => { const k = String(pick(x, ['postId', 'id'])) || JSON.stringify(x); if (seen.has(k)) return false; seen.add(k); return true; });
        all = all.concat(fresh);
        hasMore = !!r.data?.hasMore;
        if (!hasMore) break;
      }
      raw(postRaw, first);
      postRows = all.slice(0, want);
      postRows.forEach(x => accountName(POST_GET.who(x)));
      postAllWanted = Number.isFinite(want) ? want : 0;
      paintPosts();
      if (hasMore && all.length < want) note(postState, '已检查前 10000 条发布记录，找到本国 ' + postRows.length + ' 条。可按状态缩小查询范围。');
    } catch (e) { if (scope === publishScopeVersion) note(postState, '读取失败：' + e.message, 'bad'); }
  }

  // ---- 数据复盘 ----
  // 排序只改显示顺序，不重新请求；没数据的排在最后，不和 0 混在一起。
  let stCache = null;
  let statsReadVersion = 0;
  let scrollToHistory = window.location?.hash === '#stats-account-history';
  // A market owns its remote results. Late responses may only update their original scope.
  let historyScope = null;
  let historyPage = 1;
  const historyPageSize = 40;
  const accountKey = value => String(value || '').trim().replace(/^@/, '').toLowerCase();
  const historyStatuses = { COMPLETED: '已发布', SUCCESS: '已发布', WAITING_SUBMIT: '待提交',
    PENDING: '排队中', PROCESSING: '处理中', FAILED: '失败', SUBMIT_FAILED: '提交失败',
    PRE_CHECK_REJECTED: '预检未通过', PROCESSING_TIMEOUT: '处理超时', CANCELLED: '已取消',
    created: '已创建', failed: '创建失败' };
  function historyTime(value) {
    if (!value) return 0;
    const n = Number(value);
    if (Number.isFinite(n)) return n > 0 ? (n < 1e12 ? n * 1000 : n) : 0;
    const stamp = String(value);
    // The publishing API also returns Beijing wall-clock times without an offset.
    if (/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(stamp)) return Date.parse(stamp.replace(' ', 'T') + '+08:00') || 0;
    return /(?:Z|[+-]\d\d:?\d\d)$/i.test(stamp) ? Date.parse(stamp) || 0 : 0;
  }
  function enterHistoryMarket() {
    if (historyScope?.market === stMarket.value) return;
    historyScope = { market: stMarket.value, accounts: new Set(), remote: new Map(), profiles: new Map() };
    historyAccount.value = '';
    historyPage = 1;
    historyFetch.disabled = false;
    note(historyState, '当前显示本机记录。点「读取完整发布记录」可补齐发布服务中的历史任务。选中账号后可补查 TikTok 公开作品。');
    paintAccountHistory();
  }
  function historyRows() {
    const tasks = new Map(), rows = [];
    for (const local of stCache?.rows || []) {
      const row = { ...local, status: local.remoteStatus || local.status };
      if (local.postId) tasks.set(String(local.postId), row);
      else rows.push(row);
    }
    for (const [id, post] of historyScope.remote) {
      const local = tasks.get(id) || {};
      tasks.set(id, { ...local, username: POST_GET.who(post) || local.username, title: post.title || local.title,
        status: post.status || local.status, publishedAt: historyTime(post.publishedAt) || local.publishedAt,
        scheduledAt: historyTime(post.scheduledAt || post.scheduleTime) || local.scheduledAt,
        platformPostId: post.platformPostId || local.platformPostId });
    }
    rows.push(...tasks.values());
    const works = new Map();
    for (const row of rows) {
      if (row.platformPostId) works.set(accountKey(row.username) + '/' + row.platformPostId, row);
    }
    for (const [name, profile] of historyScope.profiles) {
      for (const work of profile.posts || []) {
        const existing = works.get(name + '/' + work.platformPostId);
        if (!existing) { rows.push({ ...work, username: name, status: '已发布（公开作品）' }); continue; }
        for (const key of ['play', 'digg', 'comment', 'share', 'collect', 'publishedAt', 'title']) {
          if (work[key] != null && work[key] !== '') existing[key] = work[key];
        }
      }
    }
    return rows.sort((a, b) => stPubAt(b) - stPubAt(a));
  }
  function paintAccountHistory() {
    if (!historyScope) return;
    const allRows = historyRows();
    const names = new Map(), counts = new Map();
    for (const name of historyScope.accounts) names.set(accountKey(name), name);
    for (const row of allRows) {
      const key = accountKey(row.username);
      if (key) { if (!names.has(key)) names.set(key, row.username); counts.set(key, (counts.get(key) || 0) + 1); }
    }
    const selected = names.has(historyAccount.value) ? historyAccount.value : '';
    const options = [...names].map(([key, name]) => ({ key, label: accountDisplay(name) }))
      .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN', { numeric: true }));
    historyAccount.textContent = '';
    historyAccount.append(el('option', { value: '' }, '全部账号（' + allRows.length + ' 条）'));
    for (const { key, label } of options) historyAccount.append(el('option', { value: key }, label + '（' + (counts.get(key) || 0) + ' 条）'));
    historyAccount.value = selected;
    const rows = selected ? allRows.filter(row => accountKey(row.username) === selected) : allRows;
    const pages = Math.max(1, Math.ceil(rows.length / historyPageSize));
    historyPage = Math.max(1, Math.min(historyPage, pages));
    const profile = historyScope.profiles.get(selected);
    const validHandle = /^[a-z0-9._]{1,64}$/.test(selected);
    historyPublic.disabled = !validHandle || !!profile?.loading;
    historyProfileLink.hidden = !validHandle || !!privacy?.hideAccounts;
    if (historyProfileLink.hidden) historyProfileLink.removeAttribute?.('href');
    else historyProfileLink.href = 'https://www.tiktok.com/@' + selected;
    historyPublicState.hidden = !profile?.message;
    note(historyPublicState, profile?.message || '', profile?.error ? 'bad' : '');
    const marketName = window.WorkbenchMarkets.get(historyScope.market)?.name || '全部国家';
    historySummary.textContent = marketName + ' · 共 ' + rows.length + ' 条 · 第 ' + historyPage + ' / ' + pages + ' 页 · ' + statsZone();
    historyPrev.disabled = historyPage === 1;
    historyNext.disabled = historyPage === pages;
    historyBody.textContent = '';
    const timeText = ms => ms > 0 ? fmt(ms, statsZone()) : '—';
    for (const row of rows.slice((historyPage - 1) * historyPageSize, historyPage * historyPageSize)) {
      const username = accountKey(row.username);
      const id = row.platformPostId;
      const canLink = !privacy?.hideAccounts && /^[a-z0-9._]{1,64}$/.test(username) && typeof id === 'string' && /^\d{5,30}$/.test(id);
      const link = canLink ? el('a', { href: 'https://www.tiktok.com/@' + username + '/video/' + id, target: '_blank', rel: 'noopener noreferrer' }, '查看作品') : '—';
      const cells = [accountDisplay(row.username) || '未记录', historyStatuses[row.status] || row.status || '未记录',
        timeText(row.publishedAt), timeText(row.scheduledAt), row.title || '—', row.label || row.videoId || '—',
        n0(row.play), n0(row.digg), n0(row.comment), n0(row.share), n0(row.collect), link];
      historyBody.append(el('tr', null, ...cells.map(value => el('td', null, value))));
    }
    if (!rows.length) historyBody.append(el('tr', null, el('td', { colSpan: 12 }, '当前范围暂无发布记录')));
  }
  async function readAccountHistory() {
    const scope = historyScope;
    if (!scope || historyFetch.disabled) return;
    historyFetch.disabled = true;
    note(historyState, '正在读取账号和各页发布记录…');
    const country = window.WorkbenchMarkets.get(scope.market)?.name;
    const platforms = country ? ['TIKTOK_BUSINESS', 'TIKTOK_SHOP', 'TIKTOK'] : [''];
    const warnings = [];
    const fetched = new Map();
    async function getPosts(platform) {
      const result = await window.AccountSchedule.collectPages((pageNumber, pageSize) => {
        if (scope !== historyScope) throw new Error('已切换国家');
        const qs = new URLSearchParams({ pageNumber: String(pageNumber), pageSize: String(pageSize) });
        if (country) { qs.set('market', scope.market); qs.set('platform', platform); }
        return api('/api/pub/posts?' + qs);
      });
      if (!result.complete) warnings.push(result.warning);
      for (const post of result.items) {
        const id = POST_GET.postId(post);
        if (id) fetched.set(id, post);
        else warnings.push('有发布记录缺少任务编号');
      }
    }
    async function getAccounts(channel) {
      const result = await listAccountPages(channel, () => scope === historyScope);
      for (const account of result?.rows || []) {
        const name = account.username || account.creatorUsername;
        if (name && (!country || analyzeAcct(account, channel).country === country)) scope.accounts.add(name);
      }
    }
    try {
      const results = await Promise.allSettled([...platforms.map(getPosts), ...['shop', 'business'].map(getAccounts)]);
      if (scope !== historyScope) return;
      for (const result of results) if (result.status === 'rejected') warnings.push(result.reason.message || '请求失败');
      scope.remote = warnings.length ? new Map([...scope.remote, ...fetched]) : fetched;
      note(historyState, warnings.length ? '部分数据未读全，可重试。' + [...new Set(warnings)].join('。') :
        '已读取发布服务全部 ' + fetched.size + ' 条任务。选择账号可补查在 TikTok 直接发布的公开作品。', warnings.length ? 'bad' : 'ok');
      paintAccountHistory();
    } finally { if (scope === historyScope) historyFetch.disabled = false; }
  }
  async function readPublicPosts() {
    const scope = historyScope;
    const name = historyAccount.value;
    if (!scope || !name || historyPublic.disabled) return;
    const profile = scope.profiles.get(name) || {};
    scope.profiles.set(name, profile);
    Object.assign(profile, { loading: true, error: false, message: '正在读取此账号的公开作品…' });
    paintAccountHistory();
    try {
      const r = await api('/api/pub/account-public-posts?username=' + encodeURIComponent(name));
      if (!Array.isArray(r?.posts) || accountKey(r.username) !== name) throw new Error('公开作品响应格式异常');
      if (r.complete || !profile.posts) profile.posts = r.posts;
      else {
        const known = new Map(profile.posts.map(work => [work.platformPostId, work]));
        for (const work of r.posts) known.set(work.platformPostId, work);
        profile.posts = [...known.values()];
      }
      const total = Number.isInteger(r.total) ? '，账号作品总数 ' + r.total + ' 条' : '';
      profile.message = '本次读到 ' + r.posts.length + ' 条公开作品' + total + '。' + (r.complete ? '已读全。' : r.warning || '平台仅返回部分公开作品。');
    } catch (error) { profile.error = true; profile.message = '公开作品读取失败，可重试。' + error.message; }
    finally { profile.loading = false; if (scope === historyScope) paintAccountHistory(); }
  }
  const stHas = x => x.play !== undefined && x.play !== null && x.play !== '';
  // 发布时间：有灵途返回的实际发布时间（publishedAt，查过才有）就用它，没有就退回计划时间并标「（计划）」；都没有是 0 / 空，排序时排在最后。
  const stPubAt = x => (x.publishedAt > 1e12 ? x.publishedAt : (x.scheduledAt > 1e12 ? x.scheduledAt : 0));
  const stPubText = x => (x.publishedAt > 1e12 ? fmt(x.publishedAt, statsZone()) : (x.scheduledAt > 1e12 ? fmt(x.scheduledAt, statsZone()) + '（计划）' : ''));
  // 排序取值：数字列给数字，没数据的给空字符串（空值统一排在最后）；没查过的和 0 分得开，别混在一起。
  const stNumOr = (x, k) => (x[k] === undefined || x[k] === null || x[k] === '' ? '' : Number(x[k]));
  const stTimeOr = v => (v > 1e12 ? v : '');
  const stProducts = g => (Array.isArray(g.products) ? g.products : []).join('、');
  const GRP_GET = {
    code: g => String(g.code || ''),
    product: stProducts,
    videos: g => Number(g.videos || 0),
    data: g => Number(g.withData || 0),
    play: g => (g.withData ? g.play / g.withData : ''),
    digg: g => (g.withData ? g.digg / g.withData : ''),
    rate: g => (g.withData && g.play > 0 ? (g.digg + g.comment + g.share + g.collect) / g.play : ''),
    last: g => stTimeOr(g.lastAt),
    prompt: g => String(g.prompt || ''),
  };
  const ROW_GET = {
    video: x => String(x.label || x.videoId || ''),
    who: x => String(x.username || ''),
    status: x => String(x.remoteStatus || x.status || ''),
    at: x => stTimeOr(x.scheduledAt),
    pub: x => stTimeOr(stPubAt(x)),
    play: x => stNumOr(x, 'play'),
    digg: x => stNumOr(x, 'digg'),
    comment: x => stNumOr(x, 'comment'),
    share: x => stNumOr(x, 'share'),
    collect: x => stNumOr(x, 'collect'),
    rate: x => (x.play > 0 ? ((x.digg || 0) + (x.comment || 0) + (x.share || 0) + (x.collect || 0)) / x.play : ''),
    fetch: x => stTimeOr(x.fetchedAt),
    memo: x => String(x.error || (!x.fetchedAt ? '还没查过' : '')),
  };
  function paintStats() {
    if (!stCache) return;
    const groups = sortRows(stCache.groups, grpSort, GRP_GET);
    const query = stVideoSearch.value.trim().toLowerCase();
    const rows = sortRows([...stCache.rows, ...stCache.localUploads].filter(x =>
      !query || [x.label, x.videoId, x.original_name].some(v => String(v || '').toLowerCase().includes(query))
    ), rowSort, ROW_GET);
    const tz = statsZone();
    stGrpBody.textContent = '';
    groups.forEach(g => {
      const eng = g.digg + g.comment + g.share + g.collect;
      const cells = [g.code || (g.key === 'external_upload' ? '外部上传（无提示词）' : '（没有提示词记录）'), (g.products || []).map(name => privacy?.product(name) ?? name).join('、') || '未记录', g.videos, g.withData, g.withData ? Math.round(g.play / g.withData) : '—', g.withData ? Math.round(g.digg / g.withData) : '—', g.withData ? pct(eng, g.play) : '—', g.lastAt > 1e12 ? fmt(g.lastAt, tz) : '—', preview(g.prompt, 60)];
      stGrpBody.append(el('tr', null, ...cells.map(c => el('td', null, String(c)))));
    });
    stBody.textContent = '';
    rows.forEach(x => {
      const eng = (x.digg || 0) + (x.comment || 0) + (x.share || 0) + (x.collect || 0);
      const memo = x.localOnly ? '' : ROW_GET.memo(x);
      const identity = [x.label || String(x.videoId).slice(-6), x.original_name].filter(Boolean).join(' · ');
      const cells = [identity, accountDisplay(x.username || ''), x.remoteStatus || x.status, x.scheduledAt > 1e12 ? fmt(x.scheduledAt, tz) : '', stPubText(x), n0(x.play), n0(x.digg), n0(x.comment), n0(x.share), n0(x.collect), x.play > 0 ? pct(eng, x.play) : '—', x.fetchedAt ? fmt(x.fetchedAt, tz) : '', memo];
      stBody.append(el('tr', null, ...cells.map(c => el('td', null, String(c)))));
    });
    if (query && !rows.length) stBody.append(el('tr', null, el('td', { colSpan: 13 }, '没有匹配的成片')));
  }
  // 把日期输入框的值按所选时区换成毫秒；空值返回 0（不限），写错了返回 NaN。
  const stDayMs = (input, end) => {
    if (!input.value) return 0;
    return parseLocal(input.value + (end ? ' 24:00' : ' 00:00'), statsZone());
  };
  async function loadStats() {
    const version = ++statsReadVersion;
    stCache = null;
    enterHistoryMarket();
    stGrpBody.textContent = ''; stBody.textContent = '';
    note(stInfo, '读取本机缓存中…（不请求外部接口）');
    try {
      const r = await api('/api/pub/stats?market=' + encodeURIComponent(stMarket.value));
      if (version !== statsReadVersion) return;
      const localUploads = (r.localUploads || []).map(x => ({ ...x, localOnly: true, status: x.other ? '其他渠道已发布' : '已导入，尚无发布记录' }));
      stCache = { groups: r.groups || [], rows: r.rows || [], localUploads };
      stCache.rows.forEach(x => accountName(x.username));
      paintStats();
      paintAccountHistory();
      const rows = stCache.rows;
      const recordInfo = rows.length ? '共 ' + rows.length + ' 条发布记录' + (r.cacheUpdated ? '，缓存最近更新 ' + fmt(r.cacheUpdated, statsZone()) : '，还没查过数据') + '。显示和查询时区为 ' + statsZone() + '。' : '当前范围还没有发布记录。';
      note(stInfo, recordInfo + (localUploads.length ? '另有 ' + localUploads.length + ' 条外部上传成片可在下表查找。' : ''), rows.length || localUploads.length ? 'ok' : '');
    } catch (e) {
      if (version === statsReadVersion) {
        note(stInfo, '读取失败：' + e.message, 'bad');
        note(historyState, '本机记录读取失败。可重新读取本机缓存，或读取发布服务记录。', 'bad');
      }
    } finally {
      if (version === statsReadVersion && scrollToHistory) {
        scrollToHistory = false;
        requestAnimationFrame(() => { if (!stats.hidden) historyCard.scrollIntoView({ block: 'start' }); });
      }
    }
  }
  async function refreshStats() {
    const limit = Number(stLimit.value) || 20;
    const body = { confirm: true, limit, market: stMarket.value, mode: stOrder.value === 'recent' ? '' : stOrder.value };
    let rangeText = '最近的 ' + limit + ' 条';
    if (stRange.value === 'all') { rangeText = '全部发布记录（最多 ' + limit + ' 条）'; }
    if (stRange.value === 'dates') {
      const since = stDayMs(stFrom, false), until = stDayMs(stTo, true);
      if (!stFrom.value && !stTo.value) { note(stState, '选了指定日期范围，但开始和结束都是空的', 'bad'); return; }
      if (!Number.isFinite(since) || !Number.isFinite(until)) { note(stState, '日期没读懂，请重新选', 'bad'); return; }
      if (since && until && since >= until) { note(stState, '开始日期不能晚于结束日期', 'bad'); return; }
      if (since) body.since = since;
      if (until) body.until = until;
      rangeText = (stFrom.value || '不限') + ' 到 ' + (stTo.value || '不限') + '（最多 ' + limit + ' 条）';
    }
    const orderText = stOrder.value === 'play' ? '优先查上次播放高的' : stOrder.value === 'oldest' ? '优先查最早发布的' : '优先查最近发布的';
    rangeText = (window.WorkbenchMarkets.get(body.market)?.name || '全部国家') + ' · ' + rangeText + ' · ' + statsZone();
    if (!confirm('这会请求发布服务：先 GET 读发布记录拿平台作品 ID，再用 material/fetch 查播放和互动数据。\n不发布、不提交、不改期、不取消。\n发布服务文档没写这个查询是否扣积分。同一条 10 分钟内不重复查。\n\n本次范围：' + rangeText + '，' + orderText + '。\n\n继续吗？')) return;
    if (limit > 20 && !confirm('这次最多查 ' + limit + ' 条，每条要请求发布服务 1 到 2 次，60 条大约要两三分钟，期间不要关页面。\n\n确定查这么多吗？')) return;
    note(stState, '查询中…每条要请求发布服务 1 到 2 次，请不要关页面');
    stFetch.disabled = true; stReload.disabled = true; stMarket.disabled = true;
    try {
      const r = await post('/api/pub/stats/refresh', body);
      note(stState, (r.noMatch ? '这个日期范围内没有符合的发布记录，本次没有请求发布服务。' : '本次查了 ' + r.checked + ' 条：拿到数据 ' + r.got + '，还没有平台作品 ID ' + r.noData + '，失败 ' + r.failed + '，10 分钟内查过而跳过 ' + r.skipped + '；共请求发布服务 ' + r.calls + ' 次。') + (r.errors && r.errors.length ? '失败原因：' + r.errors.join('；') : ''), r.noMatch || r.failed ? 'bad' : 'ok');
      await loadStats();
    } catch (e) { note(stState, '查询失败：' + e.message, 'bad'); }
    finally { stFetch.disabled = false; stReload.disabled = false; stMarket.disabled = false; }
  }

  if (window.mountVideoUX) ux = window.mountVideoUX({
    main, gen, pg, fx, pub, stats, it: itPage, photos, show, buttons: [bPg,bGen,bFx,bPub,bSt,bIt],
    keyCard, caseKeyCard, geelarkCard, textCard, chanCard, pgProdCard, pgInfoCard, pgParamCard, pgOutCard, pgChatCard, pgHookCard,
    pgTitle, pgDesc, pgPid, pgFile, pgThumbs, pgAssetName, pgAssetDesc, pgSec, pgCount, pgGo,
    pgModeFields, pgVoice, pgPace, pgQuickBench,
    mktSel, mktHint, pgCfgState, pgGenState, pgLoadCfg, pgPlanBtn, pgCropFile, pgVidFile,
    pgChatLog, pgChatState, hkList, hkLoadBtn, hkBgmBtn, hkVoiceBtn, hkPrevBtn, hkApplyBtn,
    stCard, paramCard, draftCard, postCard, pgToPub
  });
  syncPublishMarket(marketKey);
  pgStoreMarketChanged();
  refreshModeCopy();
  const openImageDrafts = marketKey && photos && window.location?.hash === '#image-drafts';
  if (openImageDrafts) setPublishMode(true);
  show(scrollToHistory ? 'stats' : openImageDrafts ? 'pub' : 'pg');
})();
