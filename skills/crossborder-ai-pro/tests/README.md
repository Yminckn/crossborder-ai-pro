# 离线复验

只在从发行包新解压的目录里运行。示例使用虚构资料。请保留现有项目和业务目录。下面以 Windows PowerShell 为例，目录应能看到 `配套` 和 `AI项目`。

```powershell
.\启动工作台.cmd check
.\启动工作台.cmd verify --full
.\启动工作台.cmd ops demo
.\启动工作台.cmd order --demo
```

开发时使用与便携包匹配的系统 Python 及 [依赖](../第三方组件.md) 运行 unittest。将 Node.js、Bun、FFmpeg、FFprobe 加到当前终端的 PATH，或用完整包中的程序。测试只使用临时副本和模拟接口。

```powershell
$env:CB_NATIVE_VERIFY = '1'
$env:CB_VIDEO_PORT = '28787'
$env:PATH = "$PWD\配套\tools\node;$PWD\配套\tools\bun;$PWD\配套\tools\ffmpeg\bin;$env:PATH"
python -B -X utf8 -m unittest discover -s tests
node tests/monitor.cjs
node tests/batch.mjs
node tests/operations.mjs
powershell.exe -NoProfile -NonInteractive -File .\tests\orders.tests.ps1
```

- Python 覆盖工作区、店铺权限、模板、任务预检、素材处理、四站合款、统计及异常。
- Node.js 测试近 6 小时增长 10 件和 11 件的确认边界、普通与确认商品的复查间隔、模拟出片与中断处理、多账号排期和挂车回查。还会从视频工作台取出 20 大类、86 个钩子子类，用模拟接口逐个核对脚本请求。
- Windows PowerShell 测试 1688 页面匹配、冲突状态、中文日期及导出。此套件不打开真实订单。

请在测试后关闭这个终端。离线通过不代表用户已有平台权限，真实账号请另做最小范围、可核对的测试。
