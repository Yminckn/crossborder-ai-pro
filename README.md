# 跨境 AI 总控 · 商业完整版

给做 TikTok Shop 美区的运营团队。用一条商品记录串起选品、同款核对、上架、视频审核和多账号排期，随时按原任务号查进度。

**这套工具和渠道信息仅作个人非商业化分享，工具免费使用。** 抖音搜索 **硬核羊群主**（`Yminckn`），[有问题反馈或需要定制，加微信](#反馈与定制)。

[下载 Windows 完整包](https://github.com/Yminckn/crossborder-ai-pro/releases/download/v1.0.1/crossborder-ai-pro-1.0.1-windows.zip)　·　[下载独立 Skill](https://github.com/Yminckn/crossborder-ai-pro/releases/download/v1.0.1/crossborder-ai-pro-1.0.1.skill)　·　[查看全部版本和校验值](https://github.com/Yminckn/crossborder-ai-pro/releases)

## 先跑一次模拟店铺

1. 下载 **Windows 完整包**，全部解压后打开 `开始使用.html`。先看磁吸补光灯的 15 秒样片，再打开审阅页，看系统怎样从不同规格中选出暖白光单只装的图片。查看样片无需登录。
2. 想亲自跑一遍，准备 Windows 10 或 11、Python 3.10+ 和 Pillow。双击 `02-环境检查.cmd`，再双击 `01-体验模拟店铺.cmd`。生成 MP4 还需要 FFmpeg。
3. 用 Codex 或 Claude Code 的用户，双击 `安装Skill.cmd`，输入 `1` 或 `2`。安装器只复制 Skill，遇到同名目录会停止。打开新对话，试试下面这句话。

> 请用 $crossborder-ai-pro 跑一次模拟店铺，给我看选中的商品图、样片和排期。只做本地演练，不连接真实店铺。

演练使用虚构商品和模拟账号，不调用付费模型，不提交线上订单。已有其他版本时先备份，业务工作区和 Skill 安装目录分开保存。

## 可以交给它的工作

| 环节 | 可以这样说 | 核对结果 |
| --- | --- | --- |
| 选品 | 帮我看这件商品过去 6 小时的销量变化。 | 先核对采集时间和销量基线，数据不足就标明缺口。 |
| 店铺 | 对照本店在售商品查同款，只给我报告。 | 查看同款候选、图片和待确认项，确认后再安排妙手采集或上架。 |
| 资料与视频 | 只做暖白单只装，保留商品原图，先给我审稿。 | 按规格核对原图、商品原文和脚本。付费生成需要单独授权。 |
| 分发 | 查上次那批视频的排期和发布结果，不要重发。 | 按原任务号区分已排期、已发布、失败和待核实。 |

## 反馈与定制

**有问题反馈，加微信。** 扫下方微信二维码，备注「问题反馈」。请告诉我你点了哪一步、预期看到什么、实际发生了什么。附上版本号和打码后的报错截图，方便定位。

如果你希望按自己的店铺规则查重、对接现有飞书表格，或让不同账号走不同的审核流程，可以加微信说明需求。如需另外委托开发，再单独沟通范围、验收方式和费用。

| 微信 · 有问题反馈，加微信 | 抖音 · @硬核羊群主 |
| :---: | :---: |
| [<img src="skills/crossborder-ai-pro/assets/contact/wechat.jpg" alt="微信好友二维码，点击查看原图" width="235">](skills/crossborder-ai-pro/assets/contact/wechat.jpg) | [<img src="skills/crossborder-ai-pro/assets/contact/douyin.jpg" alt="抖音硬核羊群主，点击查看抖音码原图" width="200">](skills/crossborder-ai-pro/assets/contact/douyin.jpg) |
| 备注「问题反馈」或「跨境 AI 定制」 | 抖音号 `Yminckn` |

点击图片可查看原图。手机上也可以保存图片，在对应应用的扫一扫里从相册识别。

发来需求时可以照着填，也可以直接说最费时间的那一步。

> 我做的站点是____，有____家店，现在用____。每天要手动处理____，希望系统能____，其中____需要我确认。

请勿发送账号密码、验证码、Cookie、密钥或未脱敏的客户数据。请勿在公开 Issue 中粘贴店铺资料。

## 接入自己的店铺

先双击 `03-初始化商业工作区.cmd`，再按[首次接入指南](skills/crossborder-ai-pro/references/setup.md)配置用到的模块。工作区位于 `%LOCALAPPDATA%\CrossborderAI\Pro\workspace`，请始终保存在本机。真实服务需要自备账号及权限，模型和第三方平台可能另行收费。

- [选品、妙手和飞书](skills/crossborder-ai-pro/references/store.md)　按需启动 `04` 和 `05` 号程序。飞书同步需要匹配表格结构。
- [视频制作与分发](skills/crossborder-ai-pro/references/video.md)　用 `06` 号程序启动视频工作台。按指南准备写稿、生成和分发服务。
- 初始关闭飞书同步、真实上架和促销、付费出片、平台发布。广告投放与达人建联不在这个版本内。

## 看海与文本模型 API

| 用途 | 邀请链接 | 在视频工作台填写的位置 |
| --- | --- | --- |
| 视频生成 | [看海 · 注册与获取密钥](https://yioapp.top/?ref=KH32132FB988) | 设置 → 视频与配音服务 → 看海密钥 |
| 标题和提示词 | [OOAPI · 注册文本模型 API](https://api.ooapi.cc/register?aff=ZM7X4XS6BX78) | 设置 → 文本模型 → 接口地址、API Key、型号 ID |

**已有自己的渠道，可以直接用自己的，无需通过邀请链接注册。** 以上是可选的邀请链接，第三方服务可能收费。本地演练无需注册。接口地址请按服务商后台说明填写，别把注册链接粘到接口地址栏。密钥只在自己的电脑上填写。

## 单独安装 Skill

已有支持 `gh skill` 的 GitHub CLI 时，可在 PowerShell 中任选一条执行。

~~~powershell
# Codex
gh skill install Yminckn/crossborder-ai-pro crossborder-ai-pro@v1.0.1 --agent codex --scope user

# Claude Code
gh skill install Yminckn/crossborder-ai-pro crossborder-ai-pro@v1.0.1 --agent claude-code --scope user
~~~

也可将下载的 `.skill` 文件副本改为 `.zip` 后解压，把含有 `SKILL.md` 的整个 `crossborder-ai-pro` 文件夹放到 `%USERPROFILE%\.agents\skills`（Codex）或 `%USERPROFILE%\.claude\skills`（Claude Code）。安装后新开对话。独立 Skill 包含运行文件、[演练说明](skills/crossborder-ai-pro/references/demo.md)和两张联系原图。需要双击启动和预览样片时，请下载 Windows 完整包。
