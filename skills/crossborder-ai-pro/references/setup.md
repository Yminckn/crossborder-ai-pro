# 首次接入

1. 推荐使用 Windows 10 或 11。先准备 Python 3.10 或更高版本和 Pillow。运行 `python -m pip install Pillow` 可补装图片处理库。演示优先使用系统 FFmpeg 生成 MP4，无 FFmpeg 时输出动态样片。
2. 在 Skill 目录运行 `python -B -X utf8 scripts/pro.py init`，再运行 `python -B -X utf8 scripts/pro.py check`。首次初始化仅在本机创建空工作区。工作区在 `%LOCALAPPDATA%\CrossborderAI\Pro\workspace`。执行 `python -B -X utf8 scripts/pro.py settings` 可打开该目录。再次 init 会保留原设置。配置文件用 UTF-8 保存，编号保留为字符串。
3. 在工作区用记事本打开「本机设置.json」。按用到的模块填写店铺和账号范围。新模板直接使用 07，旧版表格字段留空即可。四个写入或费用开关初始都关闭。确认要做某一项时才改为 true，任务完毕可以改回 false。只在各自设置页输入自己的 API 凭据。不要分享初始化后的工作区。
4. 下表的命令均从 Skill 目录执行。每个服务用一个终端，保留窗口，另开浏览器访问表中地址。按 Ctrl+C 停止自己打开的服务。若端口被占用，请先确认现有服务归属，勿复用另一份总控的服务。

| 使用场景 | 依赖和命令 | 操作 |
|---|---|---|
| 销量监控 | Node.js 24 或更新、Chrome 和 Playwright。执行 `python scripts/pro.py start watch` | 打开 http://127.0.0.1:8796/ 。首次启动暂停，未填入任何监控对象。若缺少浏览器依赖，在工作区的「选品程序」目录执行 `npm install --no-save playwright`。 |
| 妙手 | 执行 `python scripts/pro.py start erp` | 打开 http://127.0.0.1:18791/ ，在自己的电脑上保存密钥并测试连接。仅处理有权使用的店铺。 |
| 妙手店铺页面 | 上述密钥与店铺页面授权分别配置 | 需要页面数据时，经使用者同意，运行 `python scripts/pro.py erp-login`，由本人在专用窗口登录妙手。明确同意关联当前账号后运行 `python scripts/pro.py --confirm erp-sync erp-sync`。关闭该专用窗口。会话资料仅保存在当前 Windows 用户下，过期后需本人重新登录。 |
| 飞书通用模板 | [导入和检查指南](feishu.md) | 可直接手动导入 XLSX。运行 07 或用 <code>python scripts/feishu.py menu</code> 自动导入时需本机已登录的 lark-cli。 |
| 1688 采购 | [只读查询指南](orders.md) | 使用 Windows PowerShell 和普通 Chrome。先用 08 的 D 选项体验。 |
| 旧版美区飞书同步 | 需能从终端调用并已登录的 lark-cli | 在设置里填入目标表格 Token 和工作表 ID。先核对「选品和店铺操作」中的表结构。无需飞书时保持关闭。 |
| 写稿 | Node.js 和已登录的 Antigravity CLI（agy） | 先用 `agy models` 查本机可用型号，把实际 ID 按优先顺序填入工作区「ai视频分发助手/agy写稿模型顺序.json」的 JSON 数组。不预设第三方账号或模型。 |
| 视频和分发 | Node.js、Bun、FFmpeg、FFprobe。执行 `python scripts/pro.py start video` | 打开 http://127.0.0.1:8787/ 。按需在工作台配置生成渠道和灵途，核实账号市场。缺少服务时使用本地演示。 |

## 看海与文本模型 API

| 用途 | 邀请链接 | 在视频工作台填写的位置 |
| --- | --- | --- |
| 视频生成 | [看海 · 注册与获取密钥](https://yioapp.top/?ref=KH32132FB988) | 设置 → 视频与配音服务 → 看海密钥 |
| 标题和提示词 | [OOAPI · 注册文本模型 API](https://api.ooapi.cc/register?aff=ZM7X4XS6BX78) | 设置 → 文本模型 → 接口地址、API Key、型号 ID |

这套工具和渠道信息仅作个人非商业化分享，工具免费使用。 **已有自己的渠道，可以直接用自己的，无需通过邀请链接注册。** 以上是可选的邀请链接，第三方服务可能收费。本地演练无需注册。接口地址请按服务商后台说明填写，别把注册链接粘到接口地址栏。密钥只在自己的电脑上填写。

## 核对边界

- 演示不依赖本机设置。正式版同时有配套程序和 Skill 命令。命令的确认选项只约束该入口，勿把它当成账号权限系统。直接使用第三方后台或工作台其他功能可能产生额外调用费。
- 仅供使用者本机操作。首次在空目录验收，正式操作前核对服务指向和店铺身份。不要在公共电脑上配置。若需迁移，先备份业务目录并重新授权，当前版本没有自动迁移和联网激活。
- 广告投放与达人建联没有随包提供可独立执行的工具。连接外部平台后，实际可用性取决于账号权限、余额、客户端版本和平台接口。

