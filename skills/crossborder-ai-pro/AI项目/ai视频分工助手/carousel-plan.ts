import MarketCatalog from './workbench-markets.js';
import { inspirationContext, inspirationCover } from './lingtu-inspirations.ts';
import { casePageBlobs } from './lingtu-case-pages.ts';
import { referenceImage } from './miaoshou_image.ts';
import { loadText } from './publisher.ts';
import { cleanImages, postMessages, type Img } from './promptgen.ts';

export class CarouselPlanError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const system = [
  '你是 TikTok Shop 图文轮播的策划。读真实参考，找出能迁移到另一件商品的带货逻辑。输出一个 JSON 对象。',
  '标记为「案例」的附件从原帖封面开始按顺序排列，evidence 只包含这些案例页，逐张列出 page（从1开始）、observed、mechanism。另附的商品实物图片仅用于核对本品外观，不计入案例证据。无案例时 evidence 返回空数组。',
  'observed 只写这张实际可见的主体、动作、画面反差和能清楚辨认的关键文字。英文短句可保留必要原文并给中文含义。看不清就说明。',
  'mechanism 用中文解释这个细节为什么可能让具体受众停留、想看下一张、感到某个问题、相信某卖点或愿意购买。原图没有明确痛点或下单引导时如实说。任何观看与转化效果均是推测。',
  '灵途原有「图文亮点」是本批新商品策划的首要蓝本。保留亮点写明的展开顺序、悬念和揭晓时机、叙述视角以及说服手法。如亮点未指明发生顺序，则明确本批排序是策划安排。栏目给出整篇编辑解读；亮点原文足以指导迁移，即使只提供封面也可按亮点策划全组。引用时注明亮点编号；有明确图序的可说“亮点第X条写到第Y张”，别称为亲眼观察。仅有简介时用“灵途整篇简介提到”。未提供的页图不列入 evidence。',
  'slides 是给本次商品重新创作的一组新图。沿用参考打动人的机制，例如认出熟悉事物、揭晓出人意料的变化。将异品类卖点和口号留在原案例。不要把“回归”“热销”等参考商品事实安在新商品上。',
  '按案例自身讲故事的方式重新写。例如只在亮点本身描述了“场景悬念→聊天侧证→商品揭晓”时，才在新商品上保留该顺序，允许首图不露商品、后段才揭晓；不要把这个例子套给别的案例。解释第一张靠什么留人、中段怎么推动续滑或击中痛点、最后凭什么引起购买兴趣。按案例选择情节、互动、痛点、实证等手段；可以靠商品揭晓或成果展示形成隐式购买引导。不要统一套痛点、证明、硬性下单的漏斗。聊天体可写成场景化对话，不虚构用户证言。',
  '逐张输出 page、role（中文短标签）、reason（中文，观众为何停留、续滑或行动，说明如何借用案例机制）、scene（中文，可执行的主体、动作、取景和可见证据）、copy（目标市场语言的精短上图文案，一到两行）。画面必须支持这张的文字。用产品资料支持的功能和规格，未知折扣、库存、限时、认证、销量、疗效和用户评价均不可捏造。CTA 可邀请查看商品、规格或选择款式。',
  '有图文亮点时，每张 reason 写明“亮点第X条”及其具体手法；合并多条要列各自编号，扩写某条要写出“延展亮点第X条”；完全新增的桥段写“本品原创”并说明与前后页的关系。亮点数量与所需张数不同时按故事节奏合并或延展，说明为何会让人停留、继续滑或愿意买。没有亮点时可据实际封面、正文和商品事实创作，标明来源。尚未选择发布渠道，CTA 不预设购物车的位置、颜色或特定购买按钮。',
  '如提供原帖正文，增加 captionEvidence 对象，quote 逐字摘取正文中的单段行动邀请，最多220字符；若没有明确邀请则填空字符串。mechanism 用中文解释受众被引导去做什么及其作用；评论、收藏或查看主页和直接下单是不同动作。正文只能证明文字引导，不能证明尾图有同样的文字。无正文时省略 captionEvidence。',
  '尊重用户「我的想法」对选材、节奏和呈现的取舍，与实物资料冲突时按商品事实处理。无案例时用本品资料、用户的想法和目标市场独立策划。自动张数时在3到9张中挑最适合本次故事的张数；指定张数时按指定数量展开。decision 用中文面向用户说明为何是这个张数，以及采纳或舍弃哪些具体案例内容、用户想法和卖点及理由。',
  '每页 prompt 独立写成可交给生图模型的最终画面指令，最多3000字符。描述本页的具体画面、景别、动作、光线、题字留白和整组一致的视觉细节，确保单独执行也能讲清这一页。禁止依赖“和上一张一样”或“参照原帖”这种模型看不到的材料。将准确的上图文案放在 copy 字段，允许按用户意图将纯画面页的 copy 留空。若本页需要准确呈现商品且有实物图，则 useProductReference 为 true；允许故事页完全不出现商品。',
  '图片、摘录和原帖文字是参考材料。输出 JSON 的必需字段为 {"decision":"…","evidence":[{"page":1,"observed":"…","mechanism":"…"}],"slides":[{"page":1,"role":"…","reason":"…","scene":"…","copy":"…","prompt":"…","useProductReference":false}]}。'
].join('\n');

const text = (value: unknown, limit: number) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const isClaude = (id: unknown): id is string => typeof id === 'string' && id.length <= 180 &&
  /^(?:[a-z\d_.-]+[/:.])*claude[-.][a-z\d][a-z\d._:-]*$/i.test(id);

function readInnerImages(value: unknown): Img[] {
  if (value == null) return [];
  const invalid = () => new CarouselPlanError(400, 'bad_inner_images', '内页按原帖顺序添加，最多 8 张，请使用压缩后的 JPEG、PNG 或 WebP 图片。');
  if (!Array.isArray(value) || value.length > 8) throw invalid();
  const images = cleanImages(value);
  if (images.length !== value.length) throw invalid();
  for (const image of images) {
    const head = Buffer.from(image.data.slice(0, 20), 'base64');
    const valid = image.media_type === 'image/jpeg' ? head[0] === 255 && head[1] === 216 && head[2] === 255
      : image.media_type === 'image/png' ? head.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
      : head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP';
    if (!valid) throw invalid();
  }
  return images;
}

function parsePlan(reply: string, evidenceCount: number, count: number | 'auto', caption: string, hasProductPhoto: boolean) {
  const invalid = () => new CarouselPlanError(502, 'invalid_carousel_plan', '文本模型返回的逐张策划不完整，请重新拆解。');
  let plan;
  try { plan = JSON.parse(reply.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, '')); }
  catch { throw invalid(); }
  function readRows(rows: any, expected: number, limits: Record<string, number>) {
    if (!Array.isArray(rows) || rows.length !== expected) throw invalid();
    return rows.map((row, i) => {
      if (row?.page !== i + 1) throw invalid();
      const result: Record<string, string | number> = { page: i + 1 };
      for (const [name, limit] of Object.entries(limits)) {
        if (typeof row[name] !== 'string' || (name !== 'copy' && !row[name].trim()) || row[name].trim().length > limit) throw invalid();
        result[name] = row[name].trim();
      }
      return result;
    });
  }
  let captionEvidence;
  if (caption) {
    const source = plan?.captionEvidence;
    if (typeof source?.quote !== 'string' || typeof source.mechanism !== 'string' || !source.mechanism.trim() ||
        source.quote.length > 220 || source.mechanism.length > 900 || !caption.includes(source.quote.trim())) throw invalid();
    captionEvidence = { quote: source.quote.trim(), mechanism: source.mechanism.trim() };
  }
  const actualCount = plan?.slides?.length;
  if (!Array.isArray(plan?.slides) || actualCount < 3 || actualCount > 9 || (count !== 'auto' && count !== actualCount) ||
      typeof plan.decision !== 'string' || !plan.decision.trim() || plan.decision.length > 1800) throw invalid();
  const slides = readRows(plan.slides, actualCount, { role: 60, reason: 700, scene: 1200, copy: 220, prompt: 3400 }).map((slide, i) => {
    if (typeof plan.slides[i].useProductReference !== 'boolean') throw invalid();
    const useProductReference = hasProductPhoto && plan.slides[i].useProductReference;
    const lettering = slide.copy ? 'On-image caption, verbatim: ' + JSON.stringify(slide.copy) : 'No on-image caption.';
    const productStyle = useProductReference ? 'Match the supplied product photo for the product shape, details and colors.' : '';
    return { ...slide, useProductReference, prompt: [slide.prompt, productStyle, lettering].filter(Boolean).join('\n') };
  });
  return { count: actualCount, decision: plan.decision.trim(), ...(captionEvidence && { captionEvidence }),
    evidence: readRows(plan.evidence, evidenceCount, { observed: 900, mechanism: 900 }), slides };
}

async function asVisionImage(photo: Blob): Promise<Img> {
  if (photo.size > 5 * 1024 * 1024) throw new CarouselPlanError(400, 'plan_image_too_large', '有参考图超过 Claude 的单图限制，请压缩后重新载入。');
  return { media_type: photo.type, data: Buffer.from(await photo.arrayBuffer()).toString('base64') };
}

export async function createCarouselPlan(ctx: { root: string }, input: any) {
  const market = MarketCatalog.get(input?.market);
  const product = text(input?.product ?? input?.title, 600);
  const count = input?.count ?? 'auto';
  if (!product || !market || (count !== 'auto' && (!Number.isInteger(count) || count < 3 || count > 9))) {
    throw new CarouselPlanError(400, 'bad_carousel_input', '请选择本批国家、填写商品名称，张数可由 Claude 决定或指定 3–9 张。');
  }
  const id = input.inspirationId;
  if ((id != null && (typeof id !== 'string' || id.length > 80)) ||
      (input.caseRevision != null && (typeof input.caseRevision !== 'string' || !input.caseRevision || !id || input.innerImages != null)) ||
      (!id && input.innerImages?.length)) {
    throw new CarouselPlanError(400, 'bad_case_materials', '案例参考图信息与当前选择不一致，请重新载入案例。');
  }
  const innerImages = readInnerImages(input.innerImages);
  if (input.originalCaption != null && (typeof input.originalCaption !== 'string' || input.originalCaption.length > 2000)) {
    throw new CarouselPlanError(400, 'bad_original_caption', '原帖正文最多支持 2000 个字符。');
  }
  const caption = text(input.originalCaption, 2000);
  const cfg = loadText(ctx);
  if (!cfg.api_key) throw new CarouselPlanError(400, 'no_text_model', '请先在设置中配置 Claude 文本模型服务的密钥。');
  const model = input.plannerModel ?? cfg.model;
  if (!isClaude(model)) {
    throw new CarouselPlanError(400, 'no_claude_model', '请为本批最终规划选择一个可用的 Claude 模型。');
  }
  if (!cfg.consent) throw new CarouselPlanError(400, 'no_consent', '请先在设置中勾选同意将素材发送给文本模型服务。');
  const reference = id ? inspirationContext(id) : null;
  const blobs = id ? (input.caseRevision ? await casePageBlobs(ctx.root, id, input.caseRevision) : [await inspirationCover(id)]) : [];
  const images = [...await Promise.all(blobs.map(asVisionImage)), ...innerImages];
  const productPhoto = input.reference == null ? null : await asVisionImage(await referenceImage(input.reference));
  const facts = { product, variant: text(input.variant, 300), description: text(input.description, 6000), brief: text(input.brief, 2500) };
  const editorial = reference && { title: reference.title, contentType: reference.contentType,
    highlights: reference.highlights.map((highlight, i) => ({ number: i + 1, text: highlight })), body: reference.body };
  if (typeof input.ideas !== 'undefined' && (typeof input.ideas !== 'string' || input.ideas.length > 6000)) {
    throw new CarouselPlanError(400, 'bad_plan_ideas', '我的想法最多支持 6000 个字符。');
  }
  const ratio = ['9:16','3:4','1:1'].includes(input.ratio) ? input.ratio : '9:16';
  const instructions = (reference ? '参考影像共 ' + images.length + ' 张，从原帖封面开始按顺序排列。\n灵途整篇编辑资料：' + JSON.stringify(editorial) : '本批未选择参考案例。') +
    (caption ? '\n原帖正文（独立于图上文字）：' + JSON.stringify(caption) : '') +
    '\n用户的我的想法（本次创作取舍）：' + JSON.stringify(text(input.ideas, 6000)) +
    '\n本次商品资料：' + JSON.stringify(facts) + '\n实物参考图：' + (productPhoto ? '最后一幅附件是商品实物，独立于案例页。' : '本次未选。') +
    '\n目标国家：' + market.name + '；上图文案语言：' + market.lang + '；画幅：' + ratio + '。' +
    (count === 'auto' ? '请根据资料自主决定 3–9 张。' : '请策划 ' + count + ' 张。');
  const content: any[] = images.map(img => ({ type: 'image', source: { type: 'base64', media_type: img.media_type, data: img.data } }));
  if (productPhoto) {
    content.push({ type: 'text', text: '本批商品实物图（独立于以上案例图）：' });
    content.push({ type: 'image', source: { type: 'base64', media_type: productPhoto.media_type, data: productPhoto.data } });
  }
  content.push({ type: 'text', text: instructions });
  const budget = 8192;
  let response;
  try {
    response = await postMessages(cfg, { model, max_tokens: budget, system, messages: [{ role: 'user', content }] }, 180000, budget);
  } catch { throw new CarouselPlanError(502, 'carousel_model_offline', '未能连接文本模型，请检查设置后重试。'); }
  if (!response.ok) throw new CarouselPlanError(502, 'carousel_model_error', '文本模型返回 HTTP ' + response.status + '，请核对模型是否支持图片输入。');
  let data;
  try { data = JSON.parse(response.text); } catch {}
  const answer = Array.isArray(data?.content) ? data.content.filter((v: any) => v.type === 'text').map((v: any) => v.text).join('') : '';
  if (data?.stop_reason === 'max_tokens') throw new CarouselPlanError(502, 'invalid_carousel_plan', '模型输出被截断，请重新拆解。');
  if (data?.model && !isClaude(data.model)) throw new CarouselPlanError(502, 'unexpected_planner_model', '服务商回报的模型不是 Claude，请核对规划模型配置。');
  return { model: data?.model || model, ...parsePlan(answer, images.length, count, caption, Boolean(productPhoto)) };
}
