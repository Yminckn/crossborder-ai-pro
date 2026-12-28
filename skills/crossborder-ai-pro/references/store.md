# 美区履约参数

每个来源商品号使用独立资料。先将 SOURCE 换成美区 19 位来源商品号。

在工作目录的「AI项目/总控/.sync-cache/us-listing/fulfillment/SOURCE.json」保存经核实的参数。把文件名中的 SOURCE、示例中的空值和规格键全部换成实际值。规格键使用采集草稿的实际 skuMap 键。重量和尺寸遵循妙手该店铺对应字段的单位。库存填实际可售数量。下例故意留空，无法作为真实依据。

~~~json
{
  "sourceId": "",
  "shopId": "",
  "excludedSkuKeys": [],
  "skus": {
    "实际规格键": {
      "warehouseId": "", "stock": "", "weight": "",
      "packageLength": "", "packageWidth": "", "packageHeight": "",
      "evidence": "", "shippingUSD": "", "shippingEvidence": "",
      "costUSD": "", "feeUSD": "", "costEvidence": ""
    }
  }
}
~~~

分别填写实际含履约的成本 costUSD、其余费用 feeUSD 和依据 costEvidence。勿重复计算同一费用。「最低单件利润USD」是本机利润下限，任务中的 minMarginUSD 不能低于它。

不同规格包装不同，另需在顶层填写 productPackage 对象，包含 weight、packageLength、packageWidth、packageHeight 和 evidence。缺少实证时停在采集箱。不得套用预置库存和别人的运费模板。
