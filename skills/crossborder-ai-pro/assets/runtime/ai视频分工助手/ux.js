// Product aliases are for statistics. Account aliases apply across the workbench.
(() => {
  'use strict';
  const key = 'workbench.displayPrivacy.v1';
  const names = { product: new Map(), account: new Map() };
  const originalLabels = new WeakMap();
  const selector = '[data-private-display="account"]';
  let hideProducts = false, hideAccounts = false;

  function readSettings() {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(key)); } catch {}
    hideProducts = saved?.products === true;
    hideAccounts = saved?.accounts === true;
  }
  function nameFor(kind, value) {
    const original = String(value ?? '');
    const id = original.trim().toLowerCase();
    if (!id) return original;
    const aliases = names[kind];
    if (!aliases.has(id)) {
      const prefix = kind === 'product' ? '产品 ' : '账号 ';
      aliases.set(id, prefix + String(aliases.size + 1).padStart(2, '0'));
    }
    return (kind === 'product' ? hideProducts : hideAccounts) ? aliases.get(id) : original;
  }

  // Only plain labels created for these fields are marked. Never scan script or record text.
  function paint(label) {
    const saved = originalLabels.get(label);
    const current = label.textContent;
    const raw = saved && current === saved.shown ? saved.raw : current;
    const shown = nameFor('account', raw);
    originalLabels.set(label, { raw, shown });
    if (shown !== current) {
      if (label.tagName === 'OPTION' && !label.hasAttribute('value')) label.value = raw;
      label.textContent = shown;
    }
  }
  function paintLabels(root) {
    if (root.matches(selector)) paint(root);
    root.querySelectorAll(selector).forEach(paint);
  }
  function applySettings() {
    document.documentElement.classList.toggle('hide-account-names', hideAccounts);
    window.dispatchEvent(new Event('workbench-privacy-change'));
    paintLabels(document.documentElement);
  }
  window.workbenchPrivacy = {
    product: value => nameFor('product', value),
    account: value => nameFor('account', value),
    get hideProducts() { return hideProducts; },
    get hideAccounts() { return hideAccounts; },
    setOptions(products, accounts) {
      hideProducts = products;
      hideAccounts = accounts;
      try { localStorage.setItem(key, JSON.stringify({ products, accounts })); } catch {}
      applySettings();
    }
  };
  readSettings();
  applySettings();
  window.addEventListener('storage', e => {
    if (e.key === key || e.key === null) { readSettings(); applySettings(); }
  });
  new MutationObserver(records => {
    for (const record of records) {
      const target = record.target.nodeType === Node.TEXT_NODE ? record.target.parentElement : record.target;
      if (target?.isConnected && target.matches(selector)) paint(target);
      for (const added of record.addedNodes) {
        if (added.nodeType === Node.ELEMENT_NODE && added.isConnected) paintLabels(added);
      }
    }
  }).observe(document.documentElement, {
    childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-private-display']
  });
})();

/* Workbench usability layer. It rearranges the existing controls; business handlers stay attached. */
window.mountVideoUX = function mountVideoUX(r) {
  const make = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
  const byId = id => document.getElementById(id);
  const pages = [r.pg,r.gen,r.fx,r.pub,r.stats,r.it].filter(Boolean);
  const keys = ['pg','gen','fx','pub','stats','it'];
  const titles = ['脚本与素材','生成视频','编辑成片','排期发布','数据复盘','AI 制作图文'];
  const descriptions = ['整理产品和参考图，再确定这批视频怎么拍。','核对脚本、参考图和生成规格，再开始本批任务。','选中成片，添加屏幕文字、配音和音乐。','选择视频或图文轮播，核对账号、文案和发布时间。','按脚本比较表现，找到下一批值得复用的方向。','按本批国家生成一组轮播图片，再到排期发布填写文案、选择账号。'];
  const attachLabel = (input,id) => { input.id = id; const label=input.closest('.field')?.querySelector('label'); if(label) label.htmlFor=id; };
  [[r.pgTitle,'uxProduct'],[r.pgDesc,'uxDescription'],[r.pgSec,'uxSeconds'],[r.pgCount,'uxCount'],[r.pgFile,'uxImages'],[r.mktSel,'uxMarket']].forEach(([n,id])=>attachLabel(n,id));
  document.body.classList.add('ux-workbench');
  pages.forEach((p,i)=>{p.id='ux-page-'+keys[i];p.classList.add('ux-page');});
  const sidebar = make('aside','ux-sidebar');
  const brand = make('div','ux-brand');
  const glyph = make('span','ux-brand-mark','▸');
  const brandText = make('div',''); brandText.append(make('strong','','视频工作台'),make('small','','制作 · 编辑 · 发布'));
  brand.append(glyph,brandText);
  const nav = r.main.querySelector('.tabs'); nav.className='ux-navigation'; nav.setAttribute('aria-label','制作流程');
  r.buttons.forEach((button,i)=>{button.textContent='';button.dataset.step=String(i+1);button.append(make('span','ux-step',String(i+1)),make('span','',titles[i]));});
  const settingButton=make('button','ux-settings-button','设置'); settingButton.onclick=()=>r.show('settings');
  sidebar.append(brand,make('p','ux-nav-label','视频制作流程'),nav,settingButton);
  const foot=make('div','ux-sidebar-foot');const environmentLabel=make('span','','正在连接服务');const serviceLabel=make('small','','本地工作台 · '+location.port);foot.append(make('span','ux-dot'),environmentLabel,serviceLabel);
  sidebar.append(foot); document.body.prepend(sidebar);
  const heading=r.main.querySelector('h1'); heading.tabIndex=-1; const originalSub=r.main.querySelector('.sub'); originalSub?.remove();
  const head=make('header','ux-page-header');const headText=make('div','');const subtitle=make('p','ux-page-description');headText.append(heading,subtitle);
  const badge=make('span','ux-test-badge','正在连接服务');head.append(headText,badge);
  const context=make('section','ux-context');context.setAttribute('aria-label','当前制作批次');
  const product=make('div','ux-current-product');const productName=make('strong','','未选择产品');product.append(make('span','ux-label','当前产品'),productName);
  const imageTextTitle = r.it?.fields?.title;
  const edit=make('button','ux-text-button','修改');
  edit.onclick=()=>{
    if (r.photos && !r.pub.hidden && !r.photos.node.hidden) { r.photos.focus(); return; }
    if (imageTextTitle && !r.it.hidden) { imageTextTitle.focus(); return; }
    r.show('pg'); r.pgTitle.focus();
  };
  product.append(edit);
  const marketField=r.mktSel.closest('.field');marketField.classList.add('ux-context-market');marketField.querySelector('label').textContent='本批国家';
  const country=window.WorkbenchMarkets.get(r.mktSel.value);
  const batchHint=make('span','ux-context-hint',country ? country.tz : '先选择发布国家，再导入商品或制作视频。');
  product.hidden=!country;
  context.append(marketField,batchHint,product);
  r.main.prepend(head,context);
  const settings=make('div','ux-page ux-settings-page');settings.id='ux-page-settings';settings.hidden=true;
  const privacy=window.workbenchPrivacy;
  const training=make('section','card ux-training');
  training.append(make('h2','','培训展示'),make('p','muted','以下选择保存在当前浏览器。'));
  const choices=make('div','ux-privacy-options');
  const privacyChoice=(id,title)=>{
    const label=make('label','ux-privacy-choice');
    const input=make('input');input.type='checkbox';input.id=id;
    label.append(input,document.createTextNode(title));choices.append(label);return input;
  };
  const products=privacyChoice('privacy-hide-products','在数据复盘中隐藏产品名称');
  const accounts=privacyChoice('privacy-hide-accounts','隐藏账号');
  const syncChoices=()=>{products.checked=privacy.hideProducts;accounts.checked=privacy.hideAccounts;};
  syncChoices();
  choices.addEventListener('change',()=>privacy.setOptions(products.checked,accounts.checked));
  window.addEventListener('workbench-privacy-change',syncChoices);
  training.append(choices);
  const intro=make('section','ux-settings-notice');intro.append(make('h2','','服务连接'),make('p','','正在读取本地服务状态。'));
  const videoKeys=byId('key').closest('.card');videoKeys.querySelector('h2').textContent='视频与配音服务';
  const providerRow=byId('provider').closest('.row');
  const generator=r.gen.querySelector('#model').closest('.card');generator.querySelector('h2').textContent='视频生成设置';
  const providerField=byId('provider').closest('.field');providerField.classList.add('ux-provider-field');
  generator.querySelector('.row').prepend(providerField);
  providerRow.remove();byId('providerState').hidden=true;
  r.textCard.querySelector('h2').textContent='文本模型';
  function addKeyInvitation(input, provider, url) {
    const link = make('a', 'ux-key-invite');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.setAttribute('aria-label', '获取密钥（' + provider + '，在新标签页打开）');
    link.append(make('span', 'ux-key-invite-button', '获取密钥'), make('span', 'ux-key-invite-url', url));
    input.after(link);
  }
  addKeyInvitation(byId('khKey'), '看海', 'https://yioapp.top/?ref=KH32132FB988');
  addKeyInvitation(r.textCard.querySelector('input[type=password]'), 'OOAPI', 'https://api.ooapi.cc/register?aff=ZM7X4XS6BX78');
  addKeyInvitation(r.keyCard.querySelector('input[type=password]'), '灵途发布', 'https://app.ailingtu.com/i/JJNf4hNS');
  intro.append(make('p','ux-channel-note','这套工具和渠道信息仅作个人非商业化分享，工具免费使用。已有自己的渠道，可以直接用自己的，无需通过邀请链接注册。下方链接含邀请参数，第三方服务可能收费。'));
  settings.append(training,intro,videoKeys,r.textCard,r.keyCard,r.geelarkCard);
  if (r.caseKeyCard) settings.append(r.caseKeyCard);
  r.main.append(settings);
  const settingControls=[...settings.querySelectorAll('input[type=password]'),...Array.from(settings.querySelectorAll('button')).filter(button=>/保存|同步模型/.test(button.textContent))].map(node=>({node,disabled:node.disabled,placeholder:node.placeholder,title:node.title}));
  const marketCard=byId('market').closest('.card');marketCard.hidden=true;
  const wrapCard=(card,title)=>{const details=make('details','ux-fold card');const summary=make('summary','',title);card.before(details);card.classList.remove('card');details.append(summary,card);card.querySelector('h2')?.remove();return details;};
  const foldBetween=(card,prefix,endPrefix,title)=>{
    const nodes=Array.from(card.children);const start=nodes.findIndex(n=>n.tagName==='P'&&n.textContent.startsWith(prefix));if(start<0)return;
    let end=endPrefix?nodes.findIndex((n,i)=>i>start&&n.tagName==='P'&&n.textContent.startsWith(endPrefix)):nodes.length;if(end<0)end=nodes.length;
    const fold=make('details','ux-fold');fold.append(make('summary','',title));nodes[start].before(fold);nodes.slice(start+1,end).forEach(n=>fold.append(n));nodes[start].remove();return fold;
  };
  foldBetween(r.pgInfoCard,'从实拍视频抽帧',null,'从实拍视频提取参考图');
  foldBetween(r.pgInfoCard,'从原图裁素材',null,'手动裁剪参考图');
  // Move extraction out of the manual-crop disclosure so tools remain independently discoverable.
  const toolFolds=Array.from(r.pgInfoCard.querySelectorAll('details.ux-fold'));if(toolFolds.length>1){const extract=toolFolds.find(x=>x.firstChild.textContent==='从实拍视频提取参考图');if(extract)r.pgInfoCard.append(extract);}
  const firstCrop=Array.from(r.pgInfoCard.children).find(n=>n.tagName==='P'&&n.textContent.startsWith('规划裁图'));
  if(firstCrop){const fold=make('details','ux-fold');fold.append(make('summary','','智能裁图与素材归档'));firstCrop.before(fold);let n=firstCrop.nextSibling;firstCrop.remove();while(n&&n.tagName!=='DETAILS'){const next=n.nextSibling;fold.append(n);n=next;}}
  r.pgInfoCard.querySelector('h2').textContent='产品与参考图';
  const productRow=r.pgTitle.closest('.row');const productCode=r.pgPid.closest('.field');const sendButton=Array.from(productRow.querySelectorAll('button'))[0];
  const productDetails=make('details','ux-fold');productDetails.append(make('summary','','挂车商品信息（可选）'),productCode);if(sendButton){sendButton.textContent='同步到排期发布';productDetails.append(sendButton);}
  const importDetails=wrapCard(r.pgProdCard,'从店铺导入产品（可选）');
  importDetails.classList.remove('card');
  productRow.before(importDetails, productDetails);
  wrapCard(r.pgChatCard,'自由对话与改稿');
  const basic=r.pgSec.closest('.row');const actions=r.pgGo.closest('.row');const voice=r.pgVoice.closest('.field');
  const advanced=make('details','ux-fold ux-advanced');advanced.append(make('summary','','创意与高级选项'));
  const paramChildren=Array.from(r.pgParamCard.children);
  paramChildren.forEach(n=>{if(n.tagName!=='H2'&&n!==r.pgModeFields&&n!==basic&&n!==actions&&n!==r.pgGenState&&n!==r.mktHint)advanced.append(n);});
  voice.querySelector('label').textContent='人物声音';voice.style.minWidth='0';basic.append(voice);if(r.pgPace){const pace=r.pgPace.closest('.field');if(pace){pace.querySelector('label').textContent='节奏';pace.style.minWidth='0';basic.append(pace);}}if(r.pgQuickBench){const qb=r.pgQuickBench.closest('.field');if(qb){qb.querySelector('label').textContent='快捷母版（定点对标）';qb.style.minWidth='0';basic.append(qb);}}r.mktHint.hidden=true;
  const requirementsTitle = r.pgParamCard.querySelector('h2');
  requirementsTitle.textContent = '制作要求';
  const aim = make('p','ux-card-intro','选好时长和数量，其他创意可以交给模型。');
  const options = make('div','ux-requirement-options');
  options.append(requirementsTitle, aim, r.pgModeFields, basic, advanced);
  r.pgParamCard.classList.add('ux-requirements');
  actions.classList.add('ux-primary-action');
  r.pgParamCard.append(options, actions, r.pgGenState);
  r.pgThumbs.classList.add('ux-reference-thumbs');
  const draftGrid=make('div','ux-script-grid');r.pgInfoCard.before(draftGrid);draftGrid.append(r.pgInfoCard,r.pgParamCard);
  new ResizeObserver(() => {
    draftGrid.style.setProperty('--ux-context-height', context.offsetHeight + 'px');
  }).observe(context);
  r.pgOutCard.querySelector('h2').textContent='脚本与历史记录';
  r.pgHookCard.querySelector('h2').textContent='编辑成片';
  const hookIntro=r.pgHookCard.querySelector(':scope > p');const statsIntro=r.stCard.querySelector(':scope > p');
  r.hkLoadBtn.textContent='读取待编辑成片';r.hkPrevBtn.textContent='先出预览图';r.hkApplyBtn.textContent='确认应用到成片';
  r.draftCard.querySelector('h2').textContent='检查并发布';
  r.pgCfgState.classList.add('ux-config-state');
  const helpParagraphs=[...settings.querySelectorAll('p.muted'),...r.pg.querySelectorAll('p.muted'),...r.fx.querySelectorAll('p.muted'),...r.pub.querySelectorAll('p.muted')];
  helpParagraphs.forEach(p=>{if(p.textContent.length>145&&!p.id&&!p.querySelector('input,select,button')&&p!==r.pgGenState&&p!==r.pgCfgState&&p!==r.mktHint){const more=make('details','ux-help');more.append(make('summary','','操作说明'));p.before(more);more.append(p);}});
  byId('histSize').value='10';byId('histSize').dispatchEvent(new Event('change'));
  byId('histNote').style.opacity='1';byId('pCode').classList.add('ux-secondary-tool');
  byId('openDirTop').hidden=false;
  const model=byId('model');const modelSearch=make('input','ux-model-search');modelSearch.type='search';modelSearch.placeholder='搜索模型';modelSearch.setAttribute('aria-label','搜索视频模型');
  model.parentNode.before(modelSearch);
  const filterModels = () => {
    const query = modelSearch.value.trim().toLowerCase();
    for (const option of model.options) option.hidden = !!query && !option.textContent.toLowerCase().includes(query);
  };
  modelSearch.addEventListener('input', filterModels);
  model.addEventListener('modelpriceschange', filterModels);
  const empty=make('div','ux-results-hint','生成的脚本会出现在这里，可继续修改或带入视频生成。');r.pgOutCard.querySelector('h2').after(empty);
  const sample=make('button','ux-sample-button','载入示例产品');sample.onclick=()=>{r.pgTitle.value='示例 · 轻便折叠伞';r.pgDesc.value='适合通勤随身携带的折叠伞。展示收纳、快速展开和雨天使用场景；不编造未经验证的防风等级。';r.pgTitle.dispatchEvent(new Event('input',{bubbles:true}));r.pgDesc.dispatchEvent(new Event('input',{bubbles:true}));r.pgTitle.focus();};
  sample.hidden=true;r.pgInfoCard.querySelector('h2').append(sample);
  let activeMode=null;
  const batchKey=()=>(activeMode==='mock'?'uiSandboxBatch':'uiRealBatch')+'.'+r.mktSel.value;
  const persist=()=>{if(activeMode===null||!country)return;try{localStorage.setItem(batchKey(),JSON.stringify({title:r.pgTitle.value,desc:r.pgDesc.value,pid:r.pgPid.value}));}catch{}};
  r.pgPid.addEventListener('input',persist);
  const updateBatch=()=>{
    const field = imageTextTitle && !r.it.hidden ? imageTextTitle : r.pgTitle;
    const title=r.photos && !r.pub.hidden && !r.photos.node.hidden ? r.photos.getProduct() : field.value.trim();
    const shown=r.stats.hidden ? title : privacy.product(title);
    productName.textContent=shown || '未选择产品';
    productName.title=productName.textContent;
  };
  imageTextTitle?.addEventListener('input',updateBatch);
  window.addEventListener('workbench-privacy-change',updateBatch);
  r.pgTitle.addEventListener('input',()=>{updateBatch();persist();if(!r.pgAssetName.value)r.pgAssetName.value=r.pgTitle.value.trim();});r.pgDesc.addEventListener('input',persist);
  r.main.addEventListener('change',updateBatch);updateBatch();
  const applyMode=()=>{
    if(typeof window.sandboxMode!=='boolean')return;
    const mock=window.sandboxMode;const nextMode=mock?'mock':'real';
    if(activeMode===nextMode)return;
    activeMode=nextMode;
    document.title=mock?'视频工作台 · 界面测试版':'视频工作台';
    badge.textContent=mock?'界面测试版 · 模拟数据':'本地项目 · 真实服务';
    environmentLabel.textContent=mock?'独立模拟环境':'本地项目';
    serviceLabel.textContent=(mock?'本地模拟服务':'真实服务')+' · '+location.port;
    intro.querySelector('h2').textContent=mock?'本轮使用模拟服务':'服务配置';
    intro.querySelector('p').textContent=mock?'这里集中展示视频、文本、配音和发布服务。模拟版无需填写真实密钥，操作只作用于测试数据。':'使用当前项目的服务配置。生成、配音与发布会调用实际服务；文件和设置保存到当前项目。';
    for(const saved of settingControls){
      const node=saved.node;node.disabled=mock||saved.disabled;
      if(node.type==='password'){
        node.placeholder=mock?'模拟服务，无需真实密钥':saved.placeholder;
        if(mock)node.value='';
      }
      node.title=mock?'模拟版固定使用本地模拟服务':saved.title;
    }
    hookIntro.textContent='读取已审核成片，或批量上传其他渠道的视频。上传时按本批国家和当前产品归档，每条成片都会显示编号和原文件名。'+(mock?'本页操作保存在测试项目。':'勾选成片即可批量编辑，缺少产品信息时可在卡片上补记。');
    r.hkPrevBtn.textContent=mock?'模拟预览':'先出预览图';
    r.hkApplyBtn.textContent=mock?'模拟应用到成片':'确认应用到成片';
    statsIntro.textContent=mock?'当前显示模拟数据。可按平均播放、互动率和发布时间排序，比较不同脚本的表现。':'读取当前项目的发布记录与统计。可按平均播放、互动率和发布时间排序，比较不同脚本的表现。';
    r.draftCard.querySelector('h2').textContent=mock?'检查并模拟发布':'检查并发布';
    byId('openDirTop').hidden=mock;sample.hidden=!mock;
    // A simulated sample product must not become the product for a real request.
    r.pgTitle.value='';r.pgDesc.value='';
    try{const saved=JSON.parse(localStorage.getItem(batchKey())||'null');if(saved){r.pgTitle.value=String(saved.title||'');r.pgDesc.value=String(saved.desc||'');r.pgPid.value=String(saved.pid||'');}}catch{}
    if (country) {
      const oldKey=mock?'uiSandboxBatch':'uiRealBatch';
      try {
        const previous=JSON.parse(localStorage.getItem(oldKey)||'null');
        if ((previous?.title || previous?.desc) && !localStorage.getItem(batchKey())) {
          const recover=make('button','ux-text-button','带入旧版产品草稿');
          recover.onclick=()=>{
            if (!confirm('将旧版未标国家的产品资料带入'+country.name+'？当前产品名称和说明会被替换。')) return;
            r.pgTitle.value=String(previous.title||'');
            r.pgDesc.value=String(previous.desc||'');
            r.pgPid.value='';
            r.pgTitle.dispatchEvent(new Event('input',{bubbles:true}));
            recover.remove();
          };
          r.pgInfoCard.querySelector('h2').append(recover);
        }
      } catch {}
    }
    updateBatch();
  };
  window.addEventListener('workspace-mode',applyMode);applyMode();
  return {show(tab){settings.hidden=tab!=='settings';const i=keys.indexOf(tab);heading.textContent=i<0?'设置':titles[i];subtitle.textContent=i<0?'服务连接集中管理，制作页面只保留常用操作。':(!country && (i<4||i===5) ? '选择本批国家后，即可按当地语言制作视频并安排发布。' : descriptions[i]);
    r.buttons.forEach((b,j)=>{if(j===i)b.setAttribute('aria-current','step');else b.removeAttribute('aria-current');});settingButton.classList.toggle('on',tab==='settings');updateBatch();
    // A result button can live in the page that has just become hidden. Move focus
    // before scrolling so the browser cannot scroll back to that stale control.
    heading.focus({preventScroll:true});
    const toTop=()=>{if(document.scrollingElement)document.scrollingElement.scrollTop=0;window.scrollTo({top:0,left:0,behavior:'instant'});};
    toTop();requestAnimationFrame(toTop);
    window.dispatchEvent(new Event('workbench-page-change'));
  },updateBatch};
};
