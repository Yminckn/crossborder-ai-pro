// AI 制作图文页（TikTok 图文轮播）：产品、张数、比例、制作要求、模型选择、逐张生图。
// 生图走本机后端 /api/image/*：密钥只在后端的 image.json 里，页面拿不到；这里只通过 deps.api / deps.post 发请求。
(function (scope) {
  'use strict';
  const RATIOS = [['9:16', '9:16 竖图', '1024x1536'], ['3:4', '3:4 竖图', '1024x1536'], ['1:1', '1:1 方图', '1024x1024']];
  const COUNTS = [3, 4, 5, 6, 7, 8, 9];
  const STOP = ['no_image_key', 'no_image_model', 'image_http_401', 'image_http_403', 'image_unreachable',
    'reference_expired', 'reference_unavailable', 'bad_reference', 'inspiration_unavailable', 'inspiration_not_listed', 'inspiration_cover_unavailable'];

  const LIBRARY_URL = 'https://create.ailingtu.cn/?inspiration=tk-photo';

  function descriptionText(html) {
    // Strip markup before decoding entities. Original HTML is never inserted in the page.
    const text = String(html || '').replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<(?:br\b[^>]*|\/(?:p|div|li|tr|h[1-6]))\s*\/?>/gi, '\n')
      .replace(/<\/?[a-z](?:"[^"]*"|'[^']*'|[^'">])*>/gi, '');
    const decoder = document.createElement('textarea');
    return text.replace(/&(?:#[0-9]+|#x[\da-f]+|[a-z][a-z0-9]+);/gi, entity => {
      decoder.innerHTML = entity;
      return decoder.value || entity;
    }).replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  scope.createImageTextPage = function createImageTextPage(deps) {
    const el = deps.el;
    const api = typeof deps.api === 'function' ? deps.api : null;
    const post = typeof deps.post === 'function' ? deps.post : null;
    const ask = typeof deps.confirm === 'function' ? deps.confirm : (msg => scope.confirm(msg));
    const getMarket = typeof deps.getMarket === 'function' ? deps.getMarket : () => null;
    const say = (node, text, cls) => { node.textContent = text; node.className = 'muted ' + (cls || ''); };
    const field = (label, control, id) => { control.id = id; return el('div', { className: 'field' }, el('label', { htmlFor: id }, label), control); };
    function currentMarket() { try { return getMarket() || null; } catch (e) { return null; } }

    const title = el('input', { type: 'text', placeholder: '例如：透明全包围防雨罩雨伞' });
    const desc = el('textarea', { rows: 4, placeholder: '卖点、材质、规格、适用场景；不知道的规格先留空，不要编' });
    const count = el('select', null, el('option', { value: 'auto' }, '由 Claude 决定（3–9 张）'), ...COUNTS.map(n => el('option', { value: String(n) }, n + ' 张')));
    count.value = 'auto';
    const ratio = el('select', null, ...RATIOS.map(r => el('option', { value: r[0] }, r[1])));
    const brief = el('textarea', { rows: 3, placeholder: '想要的风格、封面怎么抓人、必须出现的画面（可空）' });
    const model = el('select', null, el('option', { value: '' }, '（还没有取到模型列表）'));
    const marketHint = el('p', { className: 'muted' });
    const state = el('p', { className: 'muted' });
    const slots = el('div', { id: 'itOutputSlots', style: 'display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,220px),1fr));gap:10px;margin-top:12px' });
    const go = el('button', { type: 'button', onclick: generate }, '生成图片');
    const handoff = el('button', { type: 'button', hidden: true, onclick: () => saveDraft(true) }, '前往排期发布');
    const handoffState = el('p', { className: 'muted', role: 'status', hidden: true });
    const reload = el('button', { type: 'button', onclick: () => loadModels() }, '刷新模型');
    let busy = false;
    let modelsLoaded = false;
    let loadingProduct = false;
    let product = null;
    let batch = null;
    let draft = null;
    let savingDraft = false;
    let inspiration = null;
    let referencePages = null, materialVersion = 0, readingPages = false;
    let cards = [], loadingPlannerModels = false, caseEpoch = 0;
    let plan = null, planning = false;
    let requestNumber = 0, resultPage = 1, resultQuery = '';
    const query = el('input', { type: 'search', placeholder: '筛选本页案例标题', 'aria-label': '筛选本页案例标题',
      onkeydown: e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); searchCases(resultPage, query.value); } } });
    const lookup = el('button', { type: 'button', onclick: () => searchCases(resultPage, query.value) }, '筛选本页');
    const previous = el('button', { type: 'button', onclick: () => searchCases(resultPage - 1, resultQuery) }, '上一页');
    const next = el('button', { type: 'button', onclick: () => searchCases(resultPage + 1, resultQuery) }, '下一页');
    const listState = el('p', { className: 'muted', role: 'status' });
    const cases = el('div', { id: 'itCases', style: 'display:grid;grid-template-columns:repeat(auto-fill,minmax(min(128px,100%),1fr));gap:8px' });
    const finder = el('div', { hidden: true }, el('div', { className: 'row' }, query, lookup), listState,
      cases, el('div', { className: 'row', style: 'margin-top:8px' }, previous, next));
    const browse = el('button', { type: 'button', onclick: () => {
      finder.hidden = !finder.hidden;
      if (!finder.hidden && !cases.children.length) return searchCases(resultPage, query.value);
    } }, '选择灵途案例');
    const clear = el('button', { type: 'button', hidden: true, onclick: () => chooseCase(null) }, '清除案例');
    const chosen = el('div', { hidden: true, style: 'display:flex;gap:12px;align-items:center;margin:10px 0' });
    const upload = el('input', { type: 'file', multiple: true, accept: 'image/jpeg,image/png,image/webp', onchange: readInnerPages });
    const originalCaption = el('textarea', { rows: 3, maxLength: 2000, placeholder: '粘贴原帖发布时的文案，例如正文中的购买引导', oninput: syncPlan });
    const orderedPages = el('div', { id: 'itCaseImages', style: 'display:flex;gap:10px;flex-wrap:wrap' });
    const evidenceHint = el('p', { className: 'muted', role: 'status' });
    const retryPages = el('button', { type: 'button', onclick: () => loadCasePages() }, '重新载入参考图');
    const ideas = el('textarea', { rows: 3, maxLength: 4000, placeholder: '想借鉴哪几张？哪些地方要改？例如，首图沿用悬念，第 2 张改成我的产品实测。' });
    const planner = el('select', null, el('option', { value: '' }, '请选择 Claude 型号'));
    const syncModels = el('button', { type: 'button', onclick: () => loadPlanner(true) }, '刷新 Claude 型号');
    const plannerStatus = el('p', { className: 'muted', role: 'status' });
    const planButton = el('button', { id: 'itPlan', type: 'button', onclick: buildPlan }, 'Claude 最终规划');
    const planState = el('p', { role: 'status', className: 'muted' });
    const planView = el('div');
    const uploadField = field('按原帖顺序补充内页', upload, 'itInnerPages');
    const attachments = el('details', { style: 'margin:8px 0 12px' }, el('summary', null, '补充原帖资料'),
      field('原帖文案', originalCaption, 'itOriginalCaption'), uploadField);
    const referencePanel = el('div', { hidden: true }, orderedPages, evidenceHint, retryPages, attachments);
    const inspirationPicker = el('div', { style: 'margin:16px 0' }, el('h3', null, '灵途图文参考'),
      el('div', { className: 'row' }, browse, clear, el('a', { href: LIBRARY_URL, target: '_blank',
        rel: 'noopener noreferrer' }, '打开灵途图文灵感库')), finder, chosen, referencePanel);

    async function searchCases(page, value) {
      if (busy || !api) return;
      const request = ++requestNumber;
      const term = value.trim();
      previous.disabled = next.disabled = true;
      cases.replaceChildren();
      say(listState, '正在读取灵途图文案例…');
      try {
        const data = await api('/api/image/inspirations?q=' + encodeURIComponent(term) + '&page=' + page);
        if (request !== requestNumber) return;
        if (!Array.isArray(data?.cases)) throw new Error('未取得有效的案例列表');
        resultPage = page;
        resultQuery = term;
        for (const item of data.cases) {
          const name = item.title || String(item.id);
          cases.append(el('button', { type: 'button', title: name, 'aria-label': '选择案例 ' + name, disabled: busy,
            style: 'display:grid;align-content:start;gap:6px;text-align:left;padding:6px;min-width:0', onclick: () => chooseCase(item) },
            el('img', { src: item.coverUrl, alt: '', loading: 'lazy', style: 'width:100%;aspect-ratio:4/5;object-fit:contain;background:#111a26' }),
            el('span', { style: 'overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical' }, name)));
        }
        const pageLabel = '第 ' + page + ' 页' + (data.pages ? ' / 共 ' + data.pages + ' 页' : '');
        say(listState, pageLabel + (data.cases.length ? ' · ' + data.cases.length + ' 个案例' : ' · 本页没有匹配的案例。'));
        previous.disabled = page === 1;
        next.disabled = !data.hasMore;
      } catch (e) {
        if (request === requestNumber) say(listState, '读取案例失败：' + e.message + '。可点击「筛选本页」重试。', 'bad');
      }
    }

    async function chooseCase(item) {
      if (busy) return;
      caseEpoch++;
      readingPages = false;
      inspiration = item;
      finder.hidden = true;
      chosen.hidden = clear.hidden = referencePanel.hidden = !item;
      referencePages = null;
      materialVersion++;
      upload.value = '';
      originalCaption.value = typeof item?.originalCaption === 'string' ? item.originalCaption.slice(0, 2000) : '';
      orderedPages.replaceChildren();
      resetPlan();
      browse.textContent = item ? '更换灵途案例' : '选择灵途案例';
      chosen.replaceChildren();
      if (item) {
        const info = el('div', { style: 'min-width:0' }, el('strong', null, item.title || String(item.id)));
        const highlights = Array.isArray(item.highlights) ? item.highlights.filter(Boolean) : [];
        if (item.contentType) info.append(el('p', { className: 'muted' }, item.contentType));
        info.append(el('h4', null, '图文亮点'));
        if (highlights.length) info.append(...highlights.map(text => el('p', { style: 'white-space:pre-wrap;margin:4px 0' }, text)));
        else info.append(el('p', { className: 'muted' }, '灵途公开列表暂未提供图文亮点。'));
        if (item.originalCaption) info.append(el('h4', null, '原帖文案'), el('p', { style: 'white-space:pre-wrap;overflow-wrap:anywhere' }, item.originalCaption));
        if (item.body) info.append(el('h4', null, '案例资料'), el('p', { style: 'white-space:pre-wrap;overflow-wrap:anywhere' }, item.body));
        if (item.sourceUrl) info.append(el('a', { href: item.sourceUrl, target: '_blank', rel: 'noopener noreferrer' }, '查看案例原帖'));
        chosen.append(info);
      }
      updateControls();
      if (item) await loadCasePages();
    }

    function planInput() {
      return { ...(inspiration && { inspirationId: inspiration.id, caseRevision: referencePages?.revision }),
        product: title.value.trim(), description: desc.value.trim(), variant: selectedSku()?.name || '',
        ideas: ideas.value.trim(), brief: brief.value.trim(), market: currentMarket()?.key || '', ratio: ratio.value,
        plannerModel: planner.value, count: count.value === 'auto' ? 'auto' : Number(count.value),
        originalCaption: originalCaption.value.trim(), ...(currentPhoto() && { reference: currentPhoto().reference }) };
    }

    function planKey() { return JSON.stringify([planInput(), product?.detailId, materialVersion]); }

    function resetPlan(message = '') {
      plan = null;
      cards = [];
      slots.replaceChildren();
      planView.replaceChildren();
      say(planState, message);
    }

    function syncPlan() {
      if (!busy && plan && plan.key !== planKey()) resetPlan('本批资料已变更，请重新规划。');
      go.disabled = !plan || planning || busy || readingPages || loadingProduct || savingDraft;
    }

    async function loadPlanner(refreshList) {
      if (!api || loadingPlannerModels) return;
      loadingPlannerModels = true;
      const previous = planner.value;
      try {
        const cfg = await api('/api/pub/text-config');
        const preferred = previous || cfg.model;
        const isClaude = id => typeof id === 'string' && /claude/i.test(id);
        const ids = new Set([preferred, cfg.model].filter(isClaude));
        let warning = '';
        if (post && cfg.has_key && (refreshList || !ids.size)) {
          try {
            const list = await post('/api/pub/text-models', {});
            for (const id of list.models || []) if (isClaude(id)) ids.add(id);
          } catch (e) { warning = '读取型号列表失败：' + e.message; }
        }
        planner.replaceChildren(el('option', { value: '' }, '请选择 Claude 型号'),
          ...Array.from(ids, id => el('option', { value: id }, id)));
        planner.value = ids.has(preferred) ? preferred : (ids.values().next().value || '');
        say(plannerStatus, warning || (!ids.size ? '请在设置中配置支持图像输入的 Claude 型号，然后刷新。' : ''), warning || !ids.size ? 'bad' : '');
      } catch (e) { say(plannerStatus, '无法读取 Claude 配置：' + e.message, 'bad'); }
      finally { loadingPlannerModels = false; updateControls(); }
    }

    const pagesPath = id => '/api/image/inspirations/pages?id=' + encodeURIComponent(id);
    function showPages(data) {
      if (!data?.images?.length || !data.revision) throw new Error('未取得参考图及版本信息');
      if (!originalCaption.value.trim() && data.originalCaption) originalCaption.value = data.originalCaption;
      referencePages = data;
      orderedPages.replaceChildren(...data.images.map((im, index) => {
        const node = el('div', { style: 'width:100px' },
          el('a', { href: im.url, target: '_blank', rel: 'noopener noreferrer' },
            el('img', { src: im.url, alt: '原帖第 ' + (index + 1) + ' 张', loading: 'lazy',
              style: 'display:block;width:100%;height:116px;object-fit:contain;background:#111a26;border-radius:5px' })),
          el('span', null, index === 0 ? '第 1 张 · 封面' : '第 ' + (index + 1) + ' 张'));
        if (index && !data.complete) {
          const controls = el('div', null);
          for (const [label, offset] of [['前移', -1], ['后移', 1], ['移除', 0]]) {
            if (offset === -1 && index === 1 || offset === 1 && index === data.images.length - 1) continue;
            controls.append(el('button', { type: 'button', 'aria-label': '第 ' + (index + 1) + ' 张' + label, onclick: () => {
              const entries = data.images.slice(1).map(img => ({ page: img.page }));
              if (!offset) entries.splice(index - 1, 1);
              else [entries[index - 1], entries[index - 1 + offset]] = [entries[index - 1 + offset], entries[index - 1]];
              return savePages(entries);
            } }, label));
          }
          node.append(controls);
        }
        return node;
      }));
      uploadField.hidden = !!data.complete;
      say(evidenceHint, data.message || '已载入 ' + data.images.length + ' 张参考图。');
    }

    async function loadCasePages() {
      if (!api || !inspiration || readingPages || busy || planning) return;
      const epoch = caseEpoch;
      readingPages = true;
      say(evidenceHint, '正在载入全套案例图片…'); updateControls();
      try {
        const data = await api(pagesPath(inspiration.id));
        if (epoch === caseEpoch) showPages(data);
      } catch (e) {
        if (epoch === caseEpoch) say(evidenceHint, '参考图载入失败：' + e.message, 'bad');
      } finally { if (epoch === caseEpoch) { readingPages = false; updateControls(); } }
    }

    async function savePages(entries, files = []) {
      if (!post || !inspiration || !referencePages || referencePages.complete || busy || planning || readingPages) return;
      const epoch = caseEpoch, path = pagesPath(inspiration.id), revision = referencePages.revision;
      readingPages = true; updateControls();
      try {
        for (const file of files) {
          if (!['image/jpeg','image/png','image/webp'].includes(file.type)) throw new Error('请选择 JPG、PNG 或 WebP 图片');
          const img = await deps.shrinkImage(file);
          if (!img.data || img.data.length > 2000000) throw new Error('图片过大，请缩小后重试');
          entries.push({ media_type:'image/jpeg', data: img.data });
        }
        if (epoch !== caseEpoch) return;
        const saved = await post(path, { revision, innerImages: entries });
        if (epoch === caseEpoch) showPages(saved);
      } catch (e) {
        if (epoch === caseEpoch) say(evidenceHint, '保存参考图失败：' + e.message + '。可重新载入查看已保存的资料。', 'bad');
      } finally { if (epoch === caseEpoch) { readingPages = false; updateControls(); } }
    }

    async function readInnerPages() {
      const files = Array.from(upload.files || []);
      upload.value = '';
      if (files.length && referencePages) await savePages(referencePages.images.slice(1).map(img => ({ page: img.page })), files);
    }

    async function buildPlan() {
      if (!post || busy || planning || readingPages || loadingProduct || savingDraft) return;
      const payload = planInput();
      if (!payload.product || !payload.market) return say(planState, '请先选择国家、填写产品名称。', 'bad');
      if (!planner.value) return say(planState, '请先选择 Claude 规划型号。', 'bad');
      if (inspiration && !referencePages) return say(planState, '请先重新载入案例参考图。', 'bad');
      const key = planKey();
      planning = true; updateControls();
      say(planState, 'Claude 正在规划张数、参考内容和逐张提示词…');
      try {
        const result = await post('/api/image/carousel-plan', payload);
        if (key !== planKey()) return;
        const slides = result?.slides;
        if (!Array.isArray(slides) || !COUNTS.includes(slides.length) || result.count !== slides.length ||
            (payload.count !== 'auto' && slides.length !== payload.count) ||
            slides.some((slide,i) => slide?.page !== i+1 || !slide.prompt?.trim() || slide.prompt.length > 4000)) {
          throw new Error('Claude 未返回完整的逐张生图提示词');
        }
        plan = { key, slides };
        planView.replaceChildren(el('strong', null, result.model + ' · ' + slides.length + ' 张'), el('p', null, result.decision));
        if (result.evidence?.length) {
          const evidence = el('details', null, el('summary', null, '查看案例拆解'));
          for (const row of result.evidence) evidence.append(el('p', null, '第 ' + row.page + ' 张 · ' + row.observed + ' ' + row.mechanism));
          planView.append(evidence);
        }
        if (result.captionEvidence) planView.append(el('blockquote', null, result.captionEvidence.quote), el('p', null, result.captionEvidence.mechanism));
        renderSlots();
        say(planState, '规划完成。请核对下方每张图片的提示词。', 'ok');
      } catch (e) {
        if (key === planKey()) say(planState, '规划失败：' + e.message, 'bad');
      } finally {
        if (key !== planKey()) say(planState, '本批资料已变更，请重新规划。');
        planning = false; updateControls();
      }
    }

    async function saveDraft(open) {
      if (savingDraft || !batch || (open && busy)) return;
      savingDraft = true;
      handoff.disabled = true;
      updateControls();
      try {
        if (!draft) {
          const result = await post('/api/image/drafts', batch);
          if (!result?.draft?.id) throw new Error('工作台没有返回草稿编号');
          draft = result.draft;
        }
        handoff.textContent = '前往排期发布';
        handoffState.hidden = false;
        say(handoffState, '已加入排期发布草稿 · ' + batch.product + ' · ' + batch.images.length + ' 张。', 'ok');
        if (open && deps.onOpenPublish) await deps.onOpenPublish(draft);
      } catch (err) {
        handoffState.hidden = false;
        handoff.textContent = draft ? '前往排期发布' : '重试保存发布草稿';
        say(handoffState, (draft ? '打开排期发布失败：' : '保存发布草稿失败：') + err.message, 'bad');
      } finally {
        handoff.hidden = !!draft && !deps.onOpenPublish;
        handoff.disabled = false;
        savingDraft = false;
        updateControls();
      }
    }

    function refresh() {
      const m = currentMarket();
      marketHint.textContent = m
        ? '本批国家：' + m.name + '，文案语言 ' + m.lang + '，发布时区 ' + m.tz + '。'
        : '先在页面顶部选择「本批国家」，图文文案按当地语言写。';
      if (m && api && !modelsLoaded) { modelsLoaded = true; loadModels(); loadPlanner(false); }
      syncPlan();
    }

    async function loadModels() {
      if (!api) return say(state, '页面没有拿到取数据的函数，没取模型列表。', 'bad');
      say(state, '正在取模型列表……', '');
      try {
        const cfg = await api('/api/image/config');
        if (!cfg.has_key) {
          model.replaceChildren(el('option', { value: '' }, '（请先设置生图密钥）'));
          say(state, '请在设置中填写自己的生图接口地址和密钥，保存后刷新。', '');
          return;
        }
        const list = await api('/api/image/models');
        const all = (list && list.models) || [];
        const likely = (list && list.image_like) || [];
        const ids = likely.length ? likely : all;
        const saved = (cfg && cfg.model) || '';
        model.replaceChildren(el('option', { value: '' }, '（请选择生图模型）'), ...ids.map(id => el('option', { value: id }, id)));
        if (saved && !ids.includes(saved)) model.append(el('option', { value: saved }, saved));
        model.value = saved;
        say(state, ids.length ? (likely.length ? '取到 ' + ids.length + ' 个名字像生图的模型（共 ' + all.length + ' 个）。' : '没有名字像生图的模型，下拉里列的是全部 ' + all.length + ' 个，请自己挑。') : '接口没有返回任何模型。', ids.length ? 'ok' : 'bad');
      } catch (e) { say(state, '取模型列表失败：' + e.message, 'bad'); }
    }

    async function saveModel() {
      if (!post) return;
      try { await post('/api/image/config', { model: model.value }); } catch (e) { say(state, '模型选择没存上：' + e.message, 'bad'); }
    }

    function renderSlots() {
      slots.replaceChildren();
      cards = (plan?.slides || []).map(slide => {
        const preview = el('div', { style: 'border:1px dashed #42536a;border-radius:8px;overflow:hidden;aspect-ratio:' +
          ratio.value.replace(':', '/') + ';display:grid;place-items:center' }, slide.page === 1 ? '封面' : '第 ' + slide.page + ' 张');
        const prompt = el('textarea', { rows: 5, maxLength: 4000, value: slide.prompt });
        slots.append(el('div', { style: 'min-width:0' }, el('strong', null, '第 ' + slide.page + ' 张 · ' + slide.role),
          preview, field('生图提示词', prompt, 'itSlidePrompt' + slide.page), el('p', { className: 'muted' }, slide.reason)));
        return { preview, prompt };
      });
    }

    async function generate() {
      if (busy || planning || readingPages || loadingProduct || savingDraft) return;
      const market = currentMarket();
      if (!market) return say(state, '先选择本批国家。', 'bad');
      if (!title.value.trim()) return say(state, '先填产品名称。', 'bad');
      syncPlan();
      if (!plan) return say(state, '请先完成 Claude 最终规划。', 'bad');
      const prompts = cards.map(card => card.prompt.value.trim());
      if (prompts.some(value => !value || value.length > 4000)) return say(state, '请为每张图片填写 1–4000 字的提示词。', 'bad');
      const useReference = plan.slides.map(slide => slide.useProductReference === true);
      if (!model.value) return say(state, '还没有选择模型：点「刷新模型」后在下拉里选一个生图模型；这次没有发出任何请求。', 'bad');
      if (!post) return say(state, '页面没有拿到发请求的函数，这次没有发出任何请求。', 'bad');
      const n = prompts.length;
      const photo = currentPhoto();
      const reference = photo?.reference;
      const include = '每张会使用其下方的提示词。' + (reference && useReference.includes(true) ? '展示商品的画面会附上「' + photo.label + '」。' : '');
      const chosenModel = model.value;
      if (!ask('将用「' + chosenModel + '」为「' + title.value.trim() + '」生成 ' + n + ' 张图，每张一次请求，会产生费用。\n' + include + '继续？')) return say(state, '已取消，没有发出任何请求。', '');
      batch = { market: market.key, product: title.value.trim(), productId: product?.source === 'shop' ? product.detailId : '', images: [] };
      draft = null;
      handoff.hidden = handoffState.hidden = true;
      busy = true;
      updateControls();
      for (const card of cards) { card.preview.textContent = '等待生成'; card.preview.title = ''; }
      const size = (RATIOS.find(r => r[0] === ratio.value) || RATIOS[0])[2];
      let ok = 0, bad = 0, last = '';
      for (let i = 1; i <= n; i++) {
        const slot = cards[i - 1].preview;
        slot.textContent = '生成中…';
        say(state, '正在生成第 ' + i + ' / ' + n + ' 张（每张可能要几十秒）……', '');
        try {
          const r = await post('/api/image/generate', { model: chosenModel, prompt: prompts[i - 1], n: 1, size,
            ...(reference && useReference[i - 1] && { reference }) });
          const img = r && r.images && r.images[0];
          const src = img && (img.url || img.remote);
          if (!src) throw new Error('没有返回图片');
          slot.textContent = '';
          slot.append(el('img', { src: src, alt: '第 ' + i + ' 张', style: 'width:100%;height:100%;object-fit:cover' }));
          if (img.url?.startsWith('/api/image/file/')) batch.images.push(img.url);
          ok++;
        } catch (e) {
          slot.textContent = '失败';
          slot.title = e.message;
          bad++; last = e.message;
          if (STOP.includes(e.code)) break;
        }
      }
      say(state, '完成：成功 ' + ok + ' 张，失败 ' + bad + ' 张' + (bad ? '。最后一次错误：' + last : '。'), bad ? 'bad' : 'ok');
      if (batch.images.length === n) {
        await saveDraft(false);
      } else {
        handoffState.hidden = false;
        const reason = bad ? '本批图片未全部生成' : '部分图片仅有临时预览链接';
        say(handoffState, reason + '，未创建发布草稿。', 'bad');
        batch = null;
      }
      busy = false;
      updateControls();
    }

    const msId = el('input', { type: 'text', inputMode: 'numeric', placeholder: '19 位 TikTok 店铺商品号、来源商品号或采集箱 ID' });
    const msGo = el('button', { type: 'button', onclick: importProduct }, '从妙手获取');
    const msState = el('p', { className: 'muted', role: 'status' });
    const sku = el('select');
    const referenceSelect = el('select', { onchange: showPhotoChoice });
    const gallery = el('div', { id: 'itMsPhotos', style: 'display:flex;flex-wrap:wrap;gap:8px;margin-top:10px' });
    const productOptions = el('div', { hidden: true }, el('div', { className: 'row' },
      field('产品规格', sku, 'itSku'), field('生图参考', referenceSelect, 'itReference')), gallery);

    function validId(id) { return /^(?:\d{1,12}|\d{19})$/.test(id); }
    function selectedSku() { return product && sku.value !== '' ? product.skus[Number(sku.value)] : null; }
    function currentPhoto() { return product && referenceSelect.value !== '' ? product.photos[Number(referenceSelect.value)] : null; }
    function updateControls() {
      msGo.disabled = busy || loadingProduct || !api || !validId(msId.value.trim());
      msId.disabled = busy || loadingProduct;
      title.disabled = desc.disabled = loadingProduct || busy;
      brief.disabled = count.disabled = ratio.disabled = model.disabled = reload.disabled = busy;
      sku.disabled = referenceSelect.disabled = loadingProduct || busy;
      for (const button of gallery.children) button.disabled = loadingProduct || busy;
      browse.disabled = clear.disabled = query.disabled = lookup.disabled = busy;
      for (const button of cases.children) button.disabled = busy;
      planButton.disabled = busy || planning || readingPages || loadingProduct || loadingPlannerModels || savingDraft || (!!inspiration && !referencePages);
      retryPages.disabled = busy || planning || readingPages;
      upload.disabled = busy || planning || readingPages || !referencePages;
      planner.disabled = busy || loadingPlannerModels;
      syncModels.disabled = busy || planning || loadingPlannerModels;
      ideas.disabled = busy;
      for (const card of cards) card.prompt.disabled = busy || planning;
      orderedPages.inert = busy || planning || readingPages;
      originalCaption.disabled = busy;
      planView.inert = busy || planning;
      syncPlan();
    }
    function showPhotoChoice() {
      const chosen = currentPhoto();
      Array.from(gallery.children).forEach((button, index) => {
        const on = product.photos[index] === chosen;
        button.setAttribute('aria-pressed', String(on));
        button.style.outline = on ? '2px solid #8ab4f8' : '';
      });
      syncPlan();
    }
    function fillProduct(data) {
      if (!data?.ok || !validId(data.detailId) || !String(data.title || '').trim())
        throw new Error('妙手没有返回有效的商品资料');
      const skus = Array.isArray(data.skus) ? data.skus : [];
      const photos = [];
      const byUrl = new Map();
      function addPhoto(path, label) {
        if (typeof path !== 'string' || !path.startsWith('/api/image/miaoshou/reference?') || byUrl.has(path)) return;
        const params = new URL(path, 'http://localhost').searchParams;
        if (params.get('detailId') !== String(data.detailId) || !/^\d+$/.test(params.get('index') || '') || !params.get('key')) return;
        byUrl.set(path, photos.length);
        photos.push({ path, label, reference: { detailId: String(data.detailId), index: Number(params.get('index')), key: params.get('key') } });
      }
      (data.images || []).forEach((path, i) => addPhoto(path, '主图 ' + (i + 1)));
      skus.forEach(item => addPhoto(item.image, item.name));
      const sourceLabel = data.source === 'shop' ? '店铺在售商品' : '采集箱';
      product = { detailId: data.detailId, source: data.source, sourceLabel, skus, photos };
      title.value = data.title;
      if (title.dispatchEvent) title.dispatchEvent(new Event('input', { bubbles: true }));
      const attrs = Object.entries(data.attrs || {}).map(([key, value]) => {
        const values = (Array.isArray(value) ? value : [value]).filter(v => v != null && typeof v !== 'object' && String(v).trim());
        return values.length ? key + '：' + values.join('、') : '';
      }).filter(Boolean);
      desc.value = [descriptionText(data.description), attrs.join('\n')].filter(Boolean).join('\n\n');
      sku.replaceChildren(el('option', { value: '' }, '全部规格'), ...skus.map((v, i) => el('option', { value: String(i) }, v.name)));
      sku.value = '';
      sku.onchange = () => {
        const item = selectedSku();
        referenceSelect.value = item ? String(byUrl.get(item.image) ?? '') : (photos.length ? '0' : '');
        showPhotoChoice();
      };
      referenceSelect.replaceChildren(el('option', { value: '' }, '仅用文字'),
        ...photos.map((photo, i) => el('option', { value: String(i) }, photo.label)));
      referenceSelect.value = photos.length ? '0' : '';
      gallery.replaceChildren(...photos.map((photo, i) => el('button', {
        type: 'button', title: photo.label, 'aria-label': '选择' + photo.label,
        style: 'padding:3px;border-radius:6px;line-height:0',
        onclick: () => { if (!busy && !loadingProduct) { referenceSelect.value = String(i); showPhotoChoice(); } }
      }, el('img', { src: photo.path, alt: photo.label, loading: 'lazy', width: 72, height: 72, style: 'object-fit:contain;border-radius:3px' }))));
      productOptions.hidden = false;
      showPhotoChoice();
      say(msState, '已带入「' + data.title + '」 · ' + sourceLabel + ' ' + data.detailId + ' · ' + skus.length + ' 个规格 · ' + photos.length + ' 张参考图。', 'ok');
    }
    async function importProduct() {
      const id = msId.value.trim();
      if (!api || busy || loadingProduct || !validId(id)) return;
      loadingProduct = true;
      updateControls();
      say(msState, '正在读取妙手商品……');
      try {
        const data = await api('/api/image/miaoshou?detailId=' + encodeURIComponent(id));
        if (msId.value.trim() === id) fillProduct(data);
      } catch (e) {
        say(msState, '获取失败：' + e.message + (product ? ' 当前保留' + product.sourceLabel + ' ' + product.detailId + ' 的资料。' : ''), 'bad');
      } finally {
        loadingProduct = false;
        updateControls();
      }
    }
    msId.oninput = updateControls;
    msId.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); importProduct(); } };
    updateControls();

    count.onchange = ratio.onchange = planner.onchange = syncPlan;
    model.onchange = saveModel;
    for (const input of [title, desc, brief, ideas]) input.addEventListener('input', syncPlan);

    const page = el('div', { hidden: true },
      el('section', { className: 'card' },
        el('h2', null, '从妙手获取'),
        el('div', { className: 'row' }, field('妙手商品 ID', msId, 'itMsId'), msGo),
        msState, productOptions),
      el('section', { className: 'card' },
        el('h2', null, '图文内容'),
        el('p', { className: 'muted' }, '每张图单独生成。整组完成后，前往排期发布填写标题、正文和话题标签。'),
        marketHint,
        field('产品名称', title, 'itTitle'),
        field('产品说明', desc, 'itDesc'),
        field('制作要求', brief, 'itBrief'), inspirationPicker,
        field('我的想法', ideas, 'itIdeas')),
      el('section', { className: 'card' },
        el('h2', null, 'Claude 最终规划'),
        el('div', { className: 'row' }, field('规划模型', planner, 'itPlannerModel'), syncModels),
        plannerStatus,
        el('div', { className: 'row' }, field('生成张数', count, 'itCount'), field('画面比例', ratio, 'itRatio')),
        planButton, planState, planView),
      el('section', { className: 'card' },
        el('h2', null, '生成图片'),
        el('div', { className: 'row' }, field('生图模型', model, 'itModel'), reload),
        slots,
        el('div', { className: 'row', style: 'margin-top:12px' }, go, handoff),
        state, handoffState));

    page.refresh = refresh;
    page.fields = { title, desc, count, ratio, brief, model, go, state, slots };
    refresh();
    renderSlots();
    return page;
  };
})(typeof window !== 'undefined' ? window : globalThis);
