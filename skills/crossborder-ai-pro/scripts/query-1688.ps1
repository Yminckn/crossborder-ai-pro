[CmdletBinding()]
param(
    [string[]]$OrderId,
    [switch]$Demo,
    [switch]$Export
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
. (Join-Path $PSScriptRoot 'order-status.ps1')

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
    $tabKind = [System.Windows.Automation.PropertyCondition]::new(
        $ae::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)
    $before = @($desktop.FindAll($scope::Children, $windowKind) | ForEach-Object { $_.Current.NativeWindowHandle })
    $url = 'https://trade.1688.com/order/new_step_order_detail.htm?orderId=' + $Number
    Start-Process -FilePath $Chrome -ArgumentList '--new-window', $url -WindowStyle Normal
    $deadline = [DateTime]::UtcNow.AddSeconds(25)
    $fallback = New-OrderResult $Number '未核实' '请检查 Chrome 登录、详情页地址和读取权限'
    do {
        Start-Sleep -Milliseconds 700
        foreach ($window in $desktop.FindAll($scope::Children, $windowKind)) {
            try {
                if ($window.Current.NativeWindowHandle -in $before -or $window.Current.Name -notmatch '订单详情') { continue }
                $proc = Get-Process -Id $window.Current.ProcessId -ErrorAction SilentlyContinue
                if (!$proc -or $proc.ProcessName -ne 'chrome') { continue }
                if ($window.FindAll($scope::Descendants, $tabKind).Count -ne 1) { continue }
                $doc = $window.FindFirst($scope::Descendants, $docKind)
                if (!$doc -or $doc.Current.Name -notmatch '订单详情') { continue }
                # 先匹配新窗口的订单网址。只在文档没有返回网址时检查浏览器工具栏的地址栏。
                $urlPattern = $null
                $address = ''
                if ($doc.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$urlPattern)) {
                    $address = $urlPattern.Current.Value
                }
                if (!$address) {
                    foreach ($edit in $window.FindAll($scope::Descendants, $editKind)) {
                        if ($edit.Current.Name -notmatch '^(?:地址栏和搜索栏|地址和搜索栏|Address and search bar|Address bar)$') { continue }
                        $vp = $null
                        if ($edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
                            $address = $vp.Current.Value
                            break
                        }
                    }
                }
                if (!(Test-OrderAddress $address $Number)) { continue }
                $lines = @($doc.FindAll($scope::Descendants, [System.Windows.Automation.Condition]::TrueCondition) |
                        ForEach-Object { $_.Current.Name })
                $result = Resolve-OrderStatus $Number $lines
                if ($result.'当前状态' -ne '未核实') { return $result }
                $fallback = $result
            } catch [System.Windows.Automation.ElementNotAvailableException] { continue }
            catch [System.InvalidOperationException] { continue }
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
        Write-Host '每个订单会打开一个新窗口，请保留在详情页。不会点击付款、收货或关闭交易。'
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
