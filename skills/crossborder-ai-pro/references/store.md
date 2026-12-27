# 选品和店铺操作

从 [首次接入](setup.md) 准备需要的服务。以下 SOURCE 是 19 位美区来源商品号，SHOP 是妙手内部店铺编号。切勿把来源号、采集箱号、本店在售号或平台店铺编号互换。

## 从监控到同款核对

1. 在选品看板粘贴自己有权查看的美国站商品或店铺公开链接，点击「添加并采集」。需要持续跟踪时再启动采集。没有销量基线时，不能将累计销量当作最近 6 小时的增量。可手动确认新品。
2. 在「本机设置.json」填入「妙手店铺编号」「平台店铺编号」「平台店铺名称」。三项要对应同一家已授权美区店铺。进入表格、上架或视频业务前核实目标市场。
3. 先运行 `python scripts/pro.py listing SOURCE`，仅比对和生成本地报告。检查报告的 stage、同款候选与实图，待核结果不视作新品。报告在工作区「总控/.sync-cache/us-listing/runs」。同款跳过，复用原始任务。
4. 若明确回复为新品，运行 `python scripts/pro.py --confirm decision decision SOURCE --review-id REVIEW --reply-ref "答复出处"`。确认同款则另加 `--same 本店在售号`。REVIEW 和答复出处必须来自实际记录，禁止猜测。

## 分清三种授权

- 只核对，继续使用默认的 listing 命令。
- 只采集到妙手，经明确授权执行 `python scripts/pro.py --confirm collect listing SOURCE --collect-only --shop SHOP`。跳过发布、促销和写表。
- 正式上架涉及采集、认领、修改草稿、发布和促销。先说明本版定价逻辑，美区同规格的商品价加买家运费，减去 0.50 美元后再扣本店买家运费作为目标成交价，展示价为成交价的两倍，配合五折促销。核对成本、库存、包裹、品牌和实际运费，取得授权再启用「允许真实上架和促销」。执行 `python scripts/pro.py --confirm listing listing SOURCE --apply --shop SHOP`。若另已同意飞书写入且开关打开，同次会执行同步。
- 续原采集单时沿用相同来源号，先查看原报告，按原授权和范围加 `--resume`。出现不确定状态先查平台原始记录。命令返回并不表示上架成功，需核对平台商品号、各 SKU、价格和状态。

## 履约参数

在工作区「总控/.sync-cache/us-listing/fulfillment/SOURCE.json」保存经核实的参数。把文件名中的 SOURCE、示例中的空值和规格键全部换成实际值。规格键使用采集草稿的实际 skuMap 键。重量和尺寸遵循妙手该店铺对应字段的单位。库存填实际可售数量。下例故意留空，无法作为真实依据。

~~~json
{
  "sourceId": "",
  "shopId": "",
  "excludedSkuKeys": [],
  "skus": {
    "实际规格键": {
      "warehouseId": "", "stock": "", "weight": "",
      "packageLength": "", "packageWidth": "", "packageHeight": "",
      "evidence": "", "shippingUSD": "", "shippingEvidence": ""
    }
  }
}
~~~

不同规格包装不同，另需在顶层填写 productPackage 对象，包含 weight、packageLength、packageWidth、packageHeight 和 evidence。缺少实证时停在采集箱。不得套用预置库存和别人的运费模板。

## 新版飞书利润表和 1688 采购

用 [07 飞书建表](feishu.md) 将模板导入当前用户的账号。美国每个 SKU 一行，欧盟每个 SKU 四行。用 [08 订单查询](orders.md) 核实 1688 当前状态。两项都可独立使用。

## 旧版美区专用同步

本节仅适用于已经使用旧计算表的团队。新版模板请走 07，不要填写到旧版「本机设置.json」。

沿用美区直邮计算表结构。工作表名须为「美国直邮计算表2」，A1「产品名」、B1「产品图片」、E1「价格已核对」、J1「采购成本(¥)」，商品区下方 A 列「京东渠道」作为分界。其余列需保留原模板的公式、合并和空行规则。只有表头的空白表无法保证通过核验。本包不含私人旧表。使用者没有匹配模板时保持「启用飞书同步」关闭。接通后核实实际写入行、图片和待核成本标记。

