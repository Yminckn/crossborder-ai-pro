// 产品信息随脚本、任务和成片保存；页面当前选中的产品不能覆盖已保存的归属。
export type ProductContext = { title: string; desc: string };

export function cleanProductContext(value: unknown, fallbackTitle = ''): ProductContext | null {
  const obj = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const titleOf = (v: unknown) => {
    const title = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300) : '';
    return title === '未命名产品' || title === '未分类' ? '' : title;
  };
  const ownTitle = titleOf(obj?.title);
  const title = ownTitle || titleOf(fallbackTitle);
  if (!title) return null;
  // 旧记录只有名称时不猜说明；无标题的对象也不能把说明嫁接给另一个名称。
  const desc = ownTitle && typeof obj?.desc === 'string'
    ? obj.desc.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 8000)
    : '';
  return { title, desc };
}
