// 第 4 步的图文轮播草稿。图片顺序来自生成批次，选中草稿后再设置发布账号和时间。
window.createImagePublishPanel = function createImagePublishPanel(deps) {
  const { el, api, post, getMarket, onProductChange } = deps;
  let current = null;
  let drafts = [];
  let request = 0;
  const edits = new Map();
  const field = (name, id, input) => {
    input.id = id;
    return el('div', { className: 'field' }, el('label', { htmlFor: id }, name), input);
  };
  const picker = el('select', { onchange: () => selectDraft(drafts.find(d => d.id === picker.value)) });
  const pickerField = field('选择图文草稿', 'photoDraftChoice', picker);
  const status = el('p', { role: 'status', className: 'muted' });
  const product = el('p');
  const gallery = el('ol', { className: 'carousel-preview', 'aria-label': '轮播图片顺序' });
  const title = el('input', { type: 'text', oninput: capture });
  const caption = el('textarea', { rows: 3, oninput: capture });
  const copyStatus = el('span', { role: 'status', className: 'muted' });
  const save = el('button', { type: 'button', onclick: async () => {
    try { await saveCopy(); } catch (error) { copyStatus.textContent = error.message; }
  } }, '保存发布文案');
  const copy = el('section', { className: 'card', hidden: true },
    el('h2', null, '发布文案'), field('图文标题', 'photoDraftTitle', title),
    field('正文与话题标签', 'photoDraftCaption', caption), el('div', { className: 'row' }, save, copyStatus));
  const schedule = window.createImagePostForm({ ...deps, getDraft: () => current, saveCopy });
  const card = el('section', { className: 'card' }, el('h2', null, '图文草稿'), pickerField, status, product, gallery);
  const node = el('div', { hidden: true }, card, copy, schedule.node);

  function capture() {
    if (!current) return;
    edits.set(current.id, { title: title.value, caption: caption.value });
    copyStatus.textContent = '文案有改动';
  }
  async function saveCopy() {
    const draft = current;
    if (!draft) throw new Error('请先选择图文草稿。');
    const values = { title: title.value, caption: caption.value };
    if (edits.has(draft.id)) {
      const result = await post('/api/image/drafts/' + encodeURIComponent(draft.id), values);
      if (result.draft?.id !== draft.id) throw new Error('未能确认文案保存结果，请重试。');
      Object.assign(draft, result.draft);
      const last = edits.get(draft.id);
      if (last && last.title === values.title && last.caption === values.caption) edits.delete(draft.id);
    }
    if (current === draft && !edits.has(draft.id)) copyStatus.textContent = '文案已保存';
    return draft;
  }
  function selectDraft(draft) {
    current = draft || null;
    picker.value = draft?.id || '';
    pickerField.hidden = !draft;
    product.hidden = gallery.hidden = copy.hidden = !draft;
    gallery.replaceChildren();
    if (draft) {
      product.textContent = draft.product + (draft.productId ? ' · 商品号 ' + draft.productId : '');
      draft.images.forEach((path, index) => gallery.append(el('li', null,
        el('a', { href: path, target: '_blank', rel: 'noopener' },
          el('img', { src: path, alt: '轮播第 ' + (index + 1) + ' 张' })),
        el('span', null, index === 0 ? '1 · 封面' : String(index + 1)))));
      const values = edits.get(draft.id) || draft;
      title.value = values.title || '';
      caption.value = values.caption || '';
      copyStatus.textContent = edits.has(draft.id) ? '文案有改动' : '';
    }
    schedule.reset(current);
    onProductChange();
  }
  async function open(preferred) {
    const version = ++request;
    const market = getMarket();
    if (!market) return;
    status.textContent = '正在读取' + market.name + '图文草稿…';
    try {
      const result = await api('/api/image/drafts?market=' + encodeURIComponent(market.key));
      if (request !== version) return;
      drafts = result.drafts.filter(draft => draft.market === market.key);
      picker.replaceChildren(...drafts.map(draft => el('option', { value: draft.id },
        draft.product + ' · ' + draft.images.length + ' 张 · ' + deps.fmt(new Date(draft.createdAt).getTime(), market.tz))));
      const chosen = drafts.find(d => d.id === (preferred?.id || current?.id)) || drafts[0];
      if (preferred && chosen?.id !== preferred.id) throw new Error('未找到刚创建的图文草稿，请重新读取。');
      if (chosen?.id !== current?.id || !current) selectDraft(chosen);
      else picker.value = current.id;
      status.textContent = drafts.length ? '' : market.name + '还没有图文草稿。完成一组图后会显示在这里。';
    } catch (error) {
      if (request !== version) return;
      status.textContent = '读取失败：' + error.message;
    }
  }
  selectDraft(null);
  return { node, open, getProduct: () => current?.product || '', focus: () => picker.focus() };
};
