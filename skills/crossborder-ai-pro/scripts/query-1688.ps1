[CmdletBinding()]
param(
    [string[]]$OrderId,
    [switch]$Demo,
    [switch]$Export
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
. (Join-Path $PSScriptRoot 'order-status.ps1')

function Get-DetailAddress {
    param($Doc, $Window, $EditKind)
    $vp = $null
    if ($Doc.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
        if ($vp.Current.Value) { return $vp.Current.Value }
    }
    # 无文档 URL 时仅查看浏览器地址栏，跳过网页内的输入框。
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    foreach ($edit in $Window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $EditKind)) {
        if ($edit.Current.Name -notmatch '^(?:地址栏和搜索栏|地址和搜索栏|Address and search bar|Address bar)$') { continue }
        $parent = $walker.GetParent($edit)
        while ($parent -and $parent.Current.ControlType -ne [System.Windows.Automation.ControlType]::Document) {
            if ([System.Windows.Automation.Automation]::Compare($parent, $Window)) {
                $vp = $null
                if ($edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
                    return $vp.Current.Value
                }
                break
            }
            $parent = $walker.GetParent($parent)
        }
    }
    return ''
}

function Get-OrderWindow {
    param([string]$Number, [string]$Chrome)
    $ae = [System.Windows.Automation.AutomationElement]
    $scope = [System.Windows.Automation.TreeScope]
    $desktop = $ae::RootElement
    $windowKind = [System.Windows.Automation.PropertyCondition]::new($ae::ClassNameProperty, 'Chrome_WidgetWin_1')
    $docKind = [System.Windows.Automation.PropertyCondition]::new(
        $ae::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
    $editKind = [System.Windows.Automation.PropertyCondition]::new(
        $ae::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
    $before = @($desktop.FindAll($scope::Children, $windowKind) | ForEach-Object { $_.Current.NativeWindowHandle })
    $url = 'https://air.1688.com/app/ctf-page/trade-order-detail/index.html?orderId=' + $Number
    Start-Process -FilePath $Chrome -ArgumentList '--new-window', $url -WindowStyle Normal
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    $fallback = New-OrderResult $Number '未核实' '未发现新的 Chrome 订单详情窗口，请确认使用本人买家账号并保留详情页'
    $lastGood = ''
    do {
        Start-Sleep -Milliseconds 700
        foreach ($window in $desktop.FindAll($scope::Children, $windowKind)) {
            try {
                if ($window.Current.NativeWindowHandle -in $before -or $window.Current.Name -notmatch '订单详情') { continue }
                $proc = Get-Process -Id $window.Current.ProcessId -ErrorAction SilentlyContinue
                if (!$proc -or $proc.ProcessName -ne 'chrome') { continue }
                # Chrome 可能同时报告侧栏等多个 TabItem。以当前文档及其精确地址为准。
                $doc = $window.FindFirst($scope::Descendants, $docKind)
                if (!$doc -or $doc.Current.Name -notmatch '订单详情') { continue }
                $address = Get-DetailAddress $doc $window $editKind
                if (!(Test-OrderAddress $address $Number)) {
                    $fallback = New-OrderResult $Number '未核实' '网址未匹配到指定订单，请核对 1688 详情页'
                    continue
                }
                $lines = @($doc.FindAll($scope::Descendants, [System.Windows.Automation.Condition]::TrueCondition) |
                    ForEach-Object { $_.Current.Name })
                if (!(Test-OrderAddress (Get-DetailAddress $doc $window $editKind) $Number)) {
                    $lastGood = ''
                    $fallback = New-OrderResult $Number '未核实' '读取中页面发生切换，请停留在当前订单'
                    continue
                }
                $result = Resolve-OrderStatus $Number $lines -RequireLabel
                if ($result.'当前状态' -eq '未核实') {
                    $lastGood = ''
                    $fallback = $result
                    if ($result.'核对说明' -like '平台未返回订单*') { return $result }
                    continue
                }
                # 等待页面异步加载。同一窗口两次核对一致才交付结果。
                $key = [string]$window.Current.NativeWindowHandle + '|' + $result.'当前状态' + '|' +
                    $result.'发货时间（页面原文）' + '|' + $result.'核对说明'
                if ($lastGood -ceq $key) { return $result }
                $lastGood = $key
                $fallback = New-OrderResult $Number '未核实' '页面仍在变化，请等待加载完成后重试'
            } catch [System.Windows.Automation.ElementNotAvailableException] { $lastGood = ''; continue }
            catch [System.InvalidOperationException] { $lastGood = ''; continue }
        }
    } while ([datetime]::UtcNow -lt $deadline)
    return $fallback
}

function Invoke-OrderLookup {
    $interactive = !$OrderId -and !$Demo
    $examples = $Demo.IsPresent
    $inputNumbers = $OrderId
    if ($interactive) {
        Write-Host '只读查询自己的 1688 采购订单。请先在普通 Chrome 登录买家账号。'
        Write-Host '请复制完整单号，不要用表格的科学计数法。每单新开一个窗口，请保留详情页。'
        $answer = Read-Host '粘贴订单号（多个用逗号或空格隔开），输入 D 看离线示例，按回车退出'
        if (!$answer.Trim()) { return 0 }
        $examples = ($answer.Trim() -eq 'D')
        $inputNumbers = @($answer)
    }
    if ($examples) {
        Write-Host '离线演练，以下均为虚构订单。没有打开浏览器。'
        $rows = @(
            Resolve-OrderStatus '000001' @('订单编号：000001','买家已付款，等待卖家发货','已发货','交易成功')
            Resolve-OrderStatus '000002' @('000002','卖家已部分发货，等待买家确认收货','01月02日 09:30:00 已发货')
            Resolve-OrderStatus '000003' @('000003','已发货','交易成功')
        )
    } else {
        $numbers = @(ConvertTo-OrderList $inputNumbers)
        if (!$numbers.Count) { throw '请输入有效订单号。' }
        if ($numbers.Count -gt 10) { throw '每个单号会打开一个窗口。请分批输入，每次最多 10 个。' }
        $chrome = @(
            "$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
            "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe"
            "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
        ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
        if (!$chrome) { throw '没有找到本机 Google Chrome。请先在 Chrome 打开并登录本人 1688 买家账号。' }
        Add-Type -AssemblyName UIAutomationClient
        Add-Type -AssemblyName UIAutomationTypes
        $rows = @(foreach ($number in $numbers) {
            Write-Host ('正在核对订单 ' + $number)
            try { Get-OrderWindow $number $chrome }
            catch { New-OrderResult $number '未核实' '读取详情失败，请人工核对浏览器中的订单' }
        })
    }
    $rows | Format-List | Out-Host
    $save = $Export.IsPresent
    if ($interactive -and !$examples) {
        $save = ((Read-Host '把上面五列保存到本机请输入 Y，直接回车跳过') -eq 'Y')
    }
    if ($save -and !$examples) {
        $path = Save-OrderReport $rows (Join-Path $env:LOCALAPPDATA 'CrossborderAI\Pro\订单查询')
        Write-Host ('结果已保存到 ' + $path)
        Write-Host '用记事本打开，跳过表头复制到采购跟踪表 A 至 E 列。确认订单号按文本保留。'
    }
    if (!$examples -and ($rows.'当前状态' -contains '未核实')) { return 2 }
    return 0
}

try { $resultCode = Invoke-OrderLookup }
catch { Write-Host ('查询停止。' + $_.Exception.Message); exit 1 }
exit $resultCode
