// 为当前图文草稿选择账号、当地发布时间和渠道选项。
(() => {
  'use strict';
  window.createImagePostForm = function (deps) {
    const { el, api, post, getDraft, saveCopy, listAccountPages, analyzeAcct, accountOption, parseLocal, fmt, getMarket, confirm } = deps;
    const opt = (value, label) => el('option', { value }, label);
    const field = (label, id, control) => {
      control.id = id;
      return el('div', { className: 'field' }, el('label', { htmlFor: id }, label), control);
    };
    const channel = el('select', { onchange: loadAccounts }, opt('', '选择发布渠道'),
      opt('business', 'TikTok Business（不挂车）'), opt('shop', 'TikTok Shop（挂车）'));
    const account = el('select', { onchange: loadOptions }, opt('', '选择发布账号'));
    const reload = el('button', { type: 'button', onclick: loadAccounts }, '刷新账号');
    const privacy = el('select', { onchange: update }, opt('', '选择可见范围'));
    const privacyField = field('可见范围', 'ipPrivacy', privacy);
    const productId = el('input', { type: 'text', oninput: update });
    const productTitle = el('input', { type: 'text', oninput: update });
    const source = el('select', { onchange: update }, opt('', '选择商品来源'), opt('SHOP', '店铺'), opt('SHOWCASE', '橱窗'));
    const shopFields = el('div', { className: 'row' }, field('商品来源', 'ipProductSource', source),
      field('挂车商品 ID', 'ipProductId', productId), field('商品链接标题（最多 30 字）', 'ipProductTitle', productTitle));
    const time = el('input', { type: 'datetime-local', oninput: update });
    const timeField = field('当地发布时间', 'ipTime', time);
    const choiceState = el('p', { className: 'muted', role: 'status' });
    const postState = el('p', { className: 'muted', role: 'status' });
    const submit = el('button', { type: 'button', onclick: submitPost }, '确认图文排期');
    const node = el('section', { className: 'card', hidden: true }, el('h2', null, '发布账号与时间'),
      el('div', { className: 'row' }, field('发布渠道', 'ipChannel', channel), field('发布账号', 'ipAccount', account), reload),
      choiceState, shopFields, el('div', { className: 'row' }, privacyField, timeField), submit, postState);
    let draftId = '', marketKey = '', version = 0, sending = false;
    let rows = [], levels = [];
    const receipts = new Map();
    const selected = () => getDraft()?.id === draftId && getMarket()?.key === marketKey;
    const postKey = () => [draftId, channel.value, account.value, time.value].join('|');
    const say = (n, text, cls = '') => { n.textContent = text; n.className = 'muted ' + cls; };

    function problem() {
      if (!channel.value) return '请选择发布渠道';
      if (!account.value) return '请选择发布账号';
      if (channel.value === 'business' && !levels.includes(privacy.value)) return '请选择可见范围';
      if (channel.value === 'shop') {
        if (!source.value) return '请选择商品来源';
        if (!productId.value.trim()) return '请填写挂车商品 ID';
        if (!productTitle.value.trim()) return '请填写商品链接标题';
        if ([...productTitle.value.trim()].length > 30) return '商品链接标题最多 30 字';
      }
      if (!time.value) return '请选择发布时间';
      const tz = getMarket()?.tz;
      const at = parseLocal(time.value, tz);
      if (!Number.isFinite(at) || fmt(at, tz) !== time.value.replace('T', ' ') || at <= Date.now()) return '请选择未来的有效当地时间';
      return '';
    }
    function update() {
      const reason = problem();
      const receipt = receipts.get(postKey());
      shopFields.hidden = channel.value !== 'shop';
      privacyField.hidden = channel.value !== 'business';
      channel.disabled = sending;
      account.disabled = sending || !rows.length;
      reload.disabled = sending || !channel.value;
      for (const input of [time, source, productId, productTitle, privacy]) input.disabled = sending;
      submit.disabled = sending || !selected() || !!reason || !!receipt;
      submit.textContent = sending ? '正在处理…' : receipt ? '已提交 · 核对发布记录' : reason || '确认图文排期';
    }
    function paintAccounts(keep) {
      account.replaceChildren(opt('', '选择发布账号'), ...rows.map(row => {
        const name = row.username || row.nickname || row.creatorUsername || '';
        return accountOption(String(row.id), name, name || String(row.id));
      }));
      account.value = keep || '';
    }
    window.addEventListener('workbench-privacy-change', () => paintAccounts(account.value));
    async function loadAccounts() {
      const seq = ++version;
      const current = () => seq === version && selected();
      rows = []; levels = [];
      paintAccounts('');
      privacy.replaceChildren(opt('', '选择可见范围'));
      say(postState, '');
      update();
      if (!channel.value || !current()) { say(choiceState, ''); return; }
      say(choiceState, '正在读取本批国家的账号…');
      try {
        const result = await listAccountPages(channel.value, current);
        if (!current() || !result) return;
        const country = getMarket().name;
        rows = result.rows.filter(row => {
          const info = analyzeAcct(row, channel.value);
          return row.id && info.country === country && info.channel === channel.value;
        });
        paintAccounts('');
        say(choiceState, rows.length ? '' : country + '没有可选的此渠道账号。');
      } catch (e) { if (current()) say(choiceState, '读取账号失败：' + e.message, 'bad'); }
      if (current()) update();
    }
    async function loadOptions() {
      const seq = ++version;
      levels = [];
      privacy.replaceChildren(opt('', '选择可见范围'));
      say(choiceState, '');
      say(postState, '');
      update();
      if (channel.value !== 'business' || !account.value) return;
      say(choiceState, '正在查询账号可用的可见范围…');
      try {
        const result = await api('/api/pub/image-post/options?' + new URLSearchParams({ accountId: account.value, market: marketKey }));
        if (seq !== version || !selected()) return;
        levels = result.privacyLevels || [];
        const labels = { PUBLIC_TO_EVERYONE: '公开', MUTUAL_FOLLOW_FRIENDS: '互相关注的好友', FOLLOWER_OF_CREATOR: '粉丝', SELF_ONLY: '仅自己' };
        privacy.replaceChildren(opt('', '选择可见范围'), ...levels.map(v => opt(v, labels[v] || v)));
        say(choiceState, levels.length ? '' : '该账号没有返回可用的可见范围。');
      } catch (e) { if (seq === version && selected()) say(choiceState, '读取可见范围失败：' + e.message, 'bad'); }
      if (seq === version && selected()) update();
    }
    async function submitPost() {
      if (sending || !selected() || problem() || receipts.has(postKey())) return;
      const seq = version;
      const key = postKey();
      const m = getMarket();
      const params = { draftId, market: marketKey, accountId: account.value, channel: channel.value,
        scheduledAt: parseLocal(time.value, m.tz), scheduledTz: m.tz, confirm: true };
      if (channel.value === 'shop') Object.assign(params, { productId: productId.value.trim(), productTitle: productTitle.value.trim(), productSource: source.value });
      else params.privacyLevel = privacy.value;
      sending = true;
      update();
      try {
        const draft = await saveCopy();
        if (seq !== version || !selected() || draft.id !== draftId || draft.market !== marketKey) return;
        const copy = [draft.title, draft.caption].filter(Boolean).join('\n');
        if (!copy.trim() || [...copy].length > 4000) throw new Error('请填写发布文案，标题和正文合计最多 4000 字。');
        const summary = [m.name + ' · ' + channel.selectedOptions[0].textContent, '账号：' + account.selectedOptions[0].textContent,
          '商品：' + draft.product + ' · ' + draft.images.length + ' 张图', '发布时间：' + fmt(params.scheduledAt, m.tz) + '（' + m.tz + '）',
          channel.value === 'shop' ? '商品链接：' + params.productTitle + ' · ' + params.productId + '（' + source.selectedOptions[0].textContent + '）' : '可见范围：' + privacy.selectedOptions[0].textContent,
          copy, '确认向灵途提交这条图文排期？'];
        if (!confirm(summary.join('\n'))) return;
        const result = await post('/api/pub/image-post', params);
        const message = '图文排期已提交。发布编号 ' + result.record.postId;
        receipts.set(key, message);
        if (seq === version && selected()) say(postState, message, 'ok');
      } catch (e) {
        const uncertain = ['create_unknown', 'already_created'].includes(e.code);
        const message = e.message + (uncertain ? ' 请在发布记录中核对这条排期。' : '');
        if (uncertain) receipts.set(key, message);
        if (seq === version && selected()) say(postState, message, 'bad');
      } finally {
        sending = false;
        update();
      }
    }
    function reset(draft) {
      const m = getMarket();
      node.hidden = !draft || !m || draft.market !== m.key;
      const id = node.hidden ? '' : draft.id;
      if (id === draftId && m?.key === marketKey) return;
      version++;
      draftId = id; marketKey = m?.key || '';
      rows = []; levels = [];
      channel.value = source.value = time.value = productTitle.value = '';
      productId.value = draft?.productId || '';
      paintAccounts('');
      privacy.replaceChildren(opt('', '选择可见范围'));
      timeField.children[0].textContent = '当地发布时间' + (m ? '（' + m.tz + '）' : '');
      say(choiceState, '');
      say(postState, '');
      update();
    }
    return { node, reset };
  };
})();
