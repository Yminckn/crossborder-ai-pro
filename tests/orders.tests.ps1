# 纯本地测试。只调用解析与导出函数，不启动浏览器。
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\skills\crossborder-ai-pro\scripts\order-status.ps1')
$script:checks = 0
function Assert-Result {
    param([bool]$Passed, [string]$Case)
    if (!$Passed) { throw "测试失败 $Case" }
    $script:checks++
}

$id = ('0' * 19) + '1'
$address = 'https://trade.1688.com/order/new_step_order_detail.htm?orderId=' + $id
Assert-Result (Test-OrderAddress $address $id) '网址与单号一致'
Assert-Result (Test-OrderAddress ($address + '&view=1') $id) '附加参数'
Assert-Result (!(Test-OrderAddress ($address + '2') $id)) '错误单号'
Assert-Result (!(Test-OrderAddress ($address + '&orderId=2') $id)) '重复单号参数'
Assert-Result (!(Test-OrderAddress ($address.Replace('1688.com', '1688.com.example.org')) $id)) '其他站点'
Assert-Result (!(Test-OrderAddress ($address.Replace('https:', 'http:')) $id)) '明文网址'

foreach ($pair in @(
    @('订单已提交，等待买家付款','待付款'),
    @('买家已付款, 等待卖家发货','待发货'),
    @('卖家已部分发货，等待买家确认收货','部分发货'),
    @('卖家已发货，等待买家确认收货','已发货'),
    @('当前订单状态：交易成功','交易成功'),
    @('订单状态: 交易关闭','交易关闭'),
    @('订单状态：待发货','待发货'),
    @('交易成功','未核实'),
    @('已发货','未核实'),
    @('请登录后查看订单','未核实')
)) {
    $row = Resolve-OrderStatus $id @("订单编号：$id", $pair[0], '已付款', '已发货', '交易关闭')
    Assert-Result ($row.'当前状态' -eq $pair[1]) $pair[0]
}
$sentence = '卖家已发货，等待买家确认收货'
foreach ($group in @(
    @('订单号：0002', $id, $sentence),
    @($id, '验证码登录', $sentence),
    @('其它商品', $sentence),
    @($id, '买家已付款，等待卖家发货', $sentence)
)) {
    $row = Resolve-OrderStatus $id $group
    Assert-Result ($row.'当前状态' -eq '未核实') '缺少身份、需登录或状态冲突'
}
$one = Resolve-OrderStatus $id @($id, $sentence, $sentence, '1月3日 10:28:59 已发货')
Assert-Result ($one.'发货时间（页面原文）' -eq '1月3日 10:28:59') '单个发货时间'
$two = Resolve-OrderStatus $id @($id, $sentence, '1月3日 10:28:59 已发货', '1月4日 06:09:10 已发货')
Assert-Result (!$two.'发货时间（页面原文）' -and $two.'核对说明' -match '多个') '多个包裹'
Assert-Result ((@(ConvertTo-OrderList @("0001，0002 0001", '0003')) -join '|') -eq '0001|0002|0003') '去重及前导零'
$rejected = $false
try { $null = ConvertTo-OrderList @('123 abc') } catch { $rejected = $true }
Assert-Result $rejected '非数字单号'
$dest = Join-Path ([System.IO.Path]::GetTempPath()) ('cb-order-test-' + [guid]::NewGuid().ToString('N'))
$path = Save-OrderReport @($one, $two) $dest
$lines = Get-Content -LiteralPath $path -Encoding UTF8
Assert-Result ($lines.Count -eq 3 -and $lines[1].StartsWith($id + [char]9)) 'TSV 保留完整单号'
Assert-Result ((($lines[0] -split [char]9).Count -eq 5) -and $lines[2].Contains([string][char]9 + [char]9)) '五列及空时间'
if ((Split-Path -Parent $path) -eq $dest -and (Split-Path -Leaf $path) -like '采购状态-*.tsv') {
    Remove-Item -LiteralPath $path
    [System.IO.Directory]::Delete($dest, $false)
}

# 模拟浏览器的分段节点，不使用真实订单号或客户资料。
$newId = ('0' * 16) + '123'
$air = 'https://air.1688.com/app/ctf-page/trade-order-detail/index.html?orderId=' + $newId
Assert-Result (Test-OrderAddress $air $newId) '现行详情页与长单号'
Assert-Result (Test-OrderAddress ($air.Substring(8)) $newId) '地址栏省略协议'
Assert-Result (Test-OrderAddress ($air + '&view=1#top') $newId) '合法附加参数与片段'
foreach ($bad in @(
    $air.Replace('https:', 'http:'),
    $air.Replace('air.1688.com', 'air.1688.com.example.org'),
    $air.Replace('air.1688.com', 'air.1688.com@other.example'),
    $air.Replace('orderId=', 'orderID='),
    $air.Replace('index.html?', 'index.html/other?'),
    $air.Replace('orderId=', 'other='),
    $air.Replace('trade-order-detail', 'trade-order-list'),
    $air.Substring(0, $air.Length - 1),
    ($air + '&orderId=' + $newId),
    ($air + '&OrderId=1'),
    ($air + '&%6frderId=2'),
    ($air + ';orderId=3'),
    ($air + '0')
)) {
    Assert-Result (!(Test-OrderAddress $bad $newId)) '拒绝不匹配或不明确的订单地址'
}
$steps = @('等待买家付款','等待卖家发货','等待买家确认收货','交易成功')
$current = @('当前订单状态：','交易已成功','交易成功，请给卖家','评价')
$identity = @('订单号：', $newId)
$stamp = '2月03日 12:34:56已发货'
$example = Resolve-OrderStatus $newId ($steps + $current + $identity + @($stamp,'已确认收货')) -RequireLabel
Assert-Result ($example.'当前状态' -eq '交易成功') '分段当前订单状态及成功文案'
Assert-Result ($example.'发货时间（页面原文）' -eq '2月03日 12:34:56') '时间和已发货相连'
Assert-Result ($example.'1688订单号' -ceq $newId) '19 位文本原样保留'
$pending = Resolve-OrderStatus $newId ($steps + @('当前订单状态', '：', '买家已付款，等待卖家发货', '订单号', '：', $newId, $stamp)) -RequireLabel
Assert-Result ($pending.'当前状态' -eq '待发货' -and !$pending.'发货时间（页面原文）') '进度条和历史时间不能覆盖明确状态'
$closed = Resolve-OrderStatus $newId @('订单当前状态：交易已关闭', "订单编号：$newId") -RequireLabel
Assert-Result ($closed.'当前状态' -eq '交易关闭') '已关闭文案'
$notFound = Resolve-OrderStatus $newId @('订单数据错误，请返回重试。', "订单编号：$newId", '订单状态：交易成功') -RequireLabel
Assert-Result ($notFound.'当前状态' -eq '未核实' -and $notFound.'核对说明' -match '完整单号') '平台错误时提示核对原始单号'
foreach ($badLines in @(
    ($steps + $identity),
    ($identity + @('交易已成功','已确认收货')),
    ($current + @($newId)),
    ($current + @('订单号：','0000', $newId)),
    ($current + $identity + @('订单号：0000')),
    ($current + @('订单号：', '0123', '其他编号', $newId)),
    ($current + @("订单号：$newId" + '0')),
    ($current + @('订单号：', '1.23E+18', $newId)),
    ($identity + @('当前订单状态：','状态更新中','交易已成功')),
    ($identity + @('当前订单状态：','状态更新中','买家已付款，等待卖家发货')),
    ($current + $identity + @('当前状态：交易已关闭')),
    ($current + $identity + @('请完成安全验证'))
)) {
    $invalid = Resolve-OrderStatus $newId $badLines -RequireLabel
    Assert-Result ($invalid.'当前状态' -eq '未核实' -and !$invalid.'发货时间（页面原文）') '拒绝错单、冲突与步骤标签'
}

Write-Host "通过 $script:checks 项离线检查。"
