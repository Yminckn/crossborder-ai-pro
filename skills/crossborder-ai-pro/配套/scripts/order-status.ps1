# 只读取指定订单的官方详情页，不从列表、链接文字或进度条猜测状态。
function Test-OrderAddress {
    param([string]$Address, [string]$Number)
    if ($Number -cnotmatch '^[0-9]{1,30}\z') { return $false }
    $text = $Address.Trim()
    # 地址栏有时省略 https://。只允许两个完整站点与路径，禁止模糊域名或其他页面。
    if ($text -cnotmatch '^(?:https://)?(?:air\.1688\.com/app/ctf-page/trade-order-detail/index\.html|trade\.1688\.com/order/new_step_order_detail\.htm)\?([^#\s\\]+)(?:#[^\s\\]*)?\z') {
        return $false
    }
    $pairs = $Matches[1].Split('&')
    $seen = $false
    foreach ($pair in $pairs) {
        if ($pair -cnotmatch '^([A-Za-z0-9_.-]+)(?:=[^;]*)?\z') { return $false }
        if ($Matches[1] -ieq 'orderId') {
            if ($seen -or $pair -cne ('orderId=' + $Number)) { return $false }
            $seen = $true
        }
    }
    return $seen
}

function New-OrderResult {
    param([string]$Number, [string]$State, [string]$Note, [string]$Shipped = '')
    $now = [DateTimeOffset]::UtcNow.ToOffset([TimeSpan]::FromHours(8))
    [pscustomobject][ordered]@{
        '1688订单号' = $Number
        '当前状态' = $State
        '发货时间（页面原文）' = $Shipped
        '核对时间（北京时间）' = $now.ToString('yyyy-MM-dd HH:mm:ss')
        '核对说明' = $Note
    }
}

function Resolve-OrderStatus {
    param([string]$Number, [string[]]$Lines, [switch]$RequireLabel)
    if ($Number -cnotmatch '^[0-9]{1,30}\z') { throw '订单号只能是 1 至 30 位数字。' }
    $text = @($Lines | ForEach-Object { if ($_ -and $_.Trim()) { $_.Trim() } })
    if ($text -match '订单数据错误|订单不存在|无权查看该订单|没有权限查看|未找到该订单') {
        return New-OrderResult $Number '未核实' '平台未返回订单。请从买家订单页复制完整单号，核对登录账号'
    }
    if ($text -match '^(?:请先登录|登录后查看|请登录后查看订单|请完成安全验证|验证码登录|访问受限)[。！]?$') {
        return New-OrderResult $Number '未核实' '请在 Chrome 核对登录、访问权限和订单号'
    }
    # Chrome 可能把字段名、冒号、字段值拆成相邻节点。只连接直接相邻的值。
    $labels = '当前订单状态|订单当前状态|订单状态|当前状态'
    $idLabel = '(?:1688\s*)?订单(?:编号|号码|号)'
    $ids = @()
    $states = @()
    $incompleteId = $false
    $unknownState = $false
    for ($i = 0; $i -lt $text.Count; $i++) {
        $line = $text[$i]
        if ($line -match "^($idLabel|$labels)\s*[:：]?\s*$") {
            $j = $i + 1
            if ($j -lt $text.Count -and $text[$j] -match '^[:：]$') { $j++ }
            $label = $text[$i] -replace '[:：\s]+$', ''
            $value = if ($j -lt $text.Count) { $text[$j] -replace '^[:：]\s*', '' } else { '' }
            $line = $label + '：' + $value
        }
        if ($line -match "^$idLabel\s*[:：]?\s*([0-9]{1,30})$") {
            $ids += $Matches[1]
            continue
        }
        if ($line -match "^$idLabel\s*[:：]") { $incompleteId = $true; continue }
        $line = $line -replace '\s+', '' -replace '[。！]$', ''
        $marked = $line -match "^($labels)[:：]"
        if ($marked) { $line = $line -replace "^($labels)[:：]", '' }
        # “交易成功”等步骤也出现在未付款的页面。短状态仅在明确标记后有效。
        switch -Regex ($line) {
            '^订单已提交[，,]等待买家付款$'           { $states += '待付款' }
            '^买家已付款[，,]等待卖家发货$'           { $states += '待发货' }
            '^卖家已部分发货[，,]等待买家确认收货$'    { $states += '部分发货' }
            '^卖家已发货[，,]等待买家确认收货$'        { $states += '已发货' }
            '^交易已?成功$'                         { if ($marked) { $states += '交易成功' } }
            '^交易已?关闭$'                         { if ($marked) { $states += '交易关闭' } }
            '^(?:待付款|待发货|部分发货|已发货)$'       { if ($marked) { $states += $line } }
            default                                { if ($marked) { $unknownState = $true } }
        }
    }
    $ids = @($ids | Select-Object -Unique)
    if ($incompleteId -or ($ids.Count -gt 0 -and ($ids.Count -ne 1 -or $ids[0] -cne $Number)) -or
        ($ids.Count -eq 0 -and ($RequireLabel -or $text -cnotcontains $Number))) {
        return New-OrderResult $Number '未核实' '页面订单号缺失或不一致'
    }
    $states = @($states | Select-Object -Unique)
    if ($unknownState -or $states.Count -ne 1) {
        return New-OrderResult $Number '未核实' '已核对订单号，当前状态缺失或相互冲突'
    }
    $state = $states[0]
    $stamp = ''
    $note = '已匹配详情页订单号和当前状态'
    if ($state -in @('已发货', '部分发货', '交易成功')) {
        $times = @($text | ForEach-Object {
            if ($_ -match '^((?:\d{4}年)?\d{1,2}月\d{1,2}日\s+\d{1,2}:\d{2}(?::\d{2})?)\s*已发货$') {
                $Matches[1] -replace '\s+', ' '
            }
        } | Select-Object -Unique)
        if ($times.Count -eq 1) { $stamp = $times[0] }
        elseif ($times.Count -gt 1) { $note = '存在多个发货时间，请按包裹核对' }
        else { $note = '订单状态已核实，发货时间未核实' }
    }
    return New-OrderResult $Number $state $note $stamp
}

function ConvertTo-OrderList {
    param([string[]]$Raw)
    $seen = @{}
    foreach ($line in $Raw) {
        foreach ($item in ($line -split '[,，、;\s；]+')) {
            if (!$item) { continue }
            if ($item -notmatch '^[0-9]{1,30}$') { throw '订单号只能是 1 至 30 位数字。多个订单号用空格或逗号分隔。' }
            if (!$seen.ContainsKey($item)) {
                $seen[$item] = $true
                $item
            }
        }
    }
}

function Save-OrderReport {
    param([object[]]$Rows, [string]$Folder)
    if (!$Rows.Count) { throw '没有可保存的结果。' }
    $null = New-Item -ItemType Directory -Force -Path $Folder
    $filename = '采购状态-' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '.tsv'
    $file = Join-Path $Folder $filename
    $lines = @($Rows[0].PSObject.Properties.Name -join [char]9)
    foreach ($row in $Rows) {
        $fields = @($row.PSObject.Properties | ForEach-Object { [string]$_.Value })
        if ($fields.Count -ne 5 -or $fields[0] -notmatch '^[0-9]{1,30}$' -or
            ($fields -match '^[\s]*[=+@-]|[\r\n\t]')) { throw '不能保存格式异常的查询结果。' }
        $lines += $fields -join [char]9
    }
    $lines | Out-File -LiteralPath $file -Encoding utf8 -NoClobber
    return $file
}
