# 跨境 AI 总控

**用视频工作台做内容，用妙手工作台接店铺，其他工作在本机对话里完成。** 支持 TikTok Shop 选品、1688 查单、飞书利润表、视频批量制作和多账号排期。公开包从空白账号开始。

[**下载 Windows 完整包**](https://github.com/Yminckn/crossborder-ai-pro/releases/download/v2.1.3/crossborder-ai-pro-2.1.3-windows.zip)　[使用说明](skills/crossborder-ai-pro/使用说明.md)　[查看功能和文件](文件说明.md)　[问题反馈](https://github.com/Yminckn/crossborder-ai-pro/issues)

## 一句话下载

把下面这句话复制给能联网、能操作本机文件的 Codex 或其他 AI 助手（Windows 10/11 x64）。

```text
请从 https://github.com/Yminckn/crossborder-ai-pro/releases/latest
下载跨境 AI 总控的 Windows 完整包，用同版 SHA256SUMS.txt 校验，
通过后解压到新文件夹，告诉我「启动工作台.cmd」的完整路径，先别运行。
```

<details>
<summary>已安装 GitHub CLI？也可以用一行命令下载</summary>

登录 `gh` 后，在空文件夹里打开终端，运行下面这行命令。它只下载最新版 Windows 完整包和校验文件。

```shell
gh release download -R Yminckn/crossborder-ai-pro -p "*-windows.zip" -p SHA256SUMS.txt
```

</details>

## 第一次使用

1. 如果拿到的是 ZIP 文件，先解压到新的可写目录，保留旧版目录。已解压的用户可直接双击 **启动工作台.cmd**，浏览器会打开视频工作台和妙手工作台。
2. 在能操作本地文件、执行命令的 Codex 或兼容助手中打开解压目录。可以直接说 **“检查当前环境，跑一遍离线示例。不要联网或操作店铺。”** 本机将生成 12 份示例结果。普通网页聊天无法直接访问你的硬盘。
3. 按需在本机填写自己的账号和密钥。在视频工作台的「设置」里配置需要的服务，在妙手页面填写 AppKey 和 AppSecret。先查看自己的店铺，再决定是否授权写入。

> 不需要一次接好所有平台。可以先用模拟商品和本地素材练习。视频页的「内置规则」提供结构，生成脚本仍需文本模型。真实采集、查单、飞书、模型和发布需要对应客户端、账号权限或服务额度。项目免费分享，可自选兼容的服务商，第三方费用按实际使用结算。

![视频工作台的脚本与素材页](界面/视频工作台.png)

## 选品和视频规则

| 功能 | 默认规则 |
| --- | --- |
| 自动选品 | 近 6 小时销量增长超过 10 件，自动加入已确认新品。增长 10 件不触发，11 件触发。 |
| 监控策略 | 普通商品每 30 分钟复查，已确认新品每 10 分钟复查。 |
| 爆款钩子库 | 内置 20 个大类、86 个子类，可在视频工作台选择。 |
| AI 视频提示词 | 内置完整的脚本生成规则。生成脚本时使用你配置的文本模型。 |

上述频率在开启采集后生效。普通商品连续 10 天没有销量增长时改为每天复查，恢复增长后回到每 30 分钟。已保存的自定义门槛和手工排除项继续生效。

## 可以直接在对话里说

| 你想做什么 | 试着这样说 |
| --- | --- |
| 选品 | 打开选品观察台，按近六小时销量列出已确认新品，标出采样不足的商品。 |
| 妙手 | 只读核对我的美区店铺，检查选中的新品是否已经上过架，先别采集。 |
| 采购 | 查我提供的 1688 订单是否已发货，无法确认的单独列出。 |
| 飞书 | 预览这款抱枕在德法意西四个市场的利润表，先不写入。 |
| 制作 | 用这组原图和商品原文整理德语视频任务，先交接，不付费出片。 |
| 发布与复盘 | 按各账号的当地时间生成排期草案，检查挂车和重复作品，不提交。 |

<details>
<summary>查看妙手与选品观察台</summary>

![妙手首次配置页](界面/妙手工作台.png)

下图使用虚构商品展示销量和采集状态。新安装时没有任何店铺或商品，采集默认暂停。

![选品观察台虚构数据](界面/选品观察台-虚构示例.png)

</details>

## 选择下载内容

| 文件 | 用途 |
| --- | --- |
| [Windows 完整包](https://github.com/Yminckn/crossborder-ai-pro/releases/download/v2.1.3/crossborder-ai-pro-2.1.3-windows.zip) | 推荐新用户，内含 Python、Node.js、Bun、FFmpeg 和基础库 |
| [Skill 源码包](https://github.com/Yminckn/crossborder-ai-pro/releases/download/v2.1.3/crossborder-ai-pro-2.1.3.skill) | 供兼容客户端或开发者使用，含原工作台源码和任务模板，需补齐运行环境 |
| [飞书模板](https://github.com/Yminckn/crossborder-ai-pro/releases/download/v2.1.3/crossborder-ai-pro-2.1.3-feishu.xlsx) | 可独立导入。欧盟第 2 行有一个虚构抱枕示例 |
| [校验值](https://github.com/Yminckn/crossborder-ai-pro/releases/download/v2.1.3/SHA256SUMS.txt) | 验证以上三个文件 |
| [之前的版本](https://github.com/Yminckn/crossborder-ai-pro/releases) | 查阅版本记录或单独下载旧版 |

从绿色 Code 按钮下载的是源码。请先阅读 [运行环境和账号](skills/crossborder-ai-pro/使用说明.md)。如需开发或复验，请查看 [离线测试说明](skills/crossborder-ai-pro/tests/README.md)。

## 可选服务

<details>
<summary>查看视频生成、文本模型和发布服务的邀请链接</summary>

本项目免费使用。以下邀请链接仅作个人非商业分享，已有渠道可以继续使用自己的，无需注册这些服务。第三方服务可能收费，请先查看对应平台的价格和条款。

| 用途 | 邀请链接 |
| --- | --- |
| 视频生成 | [看海](https://yioapp.top/?ref=KH32132FB988) |
| 文本模型 API | [OOAPI](https://api.ooapi.cc/register?aff=ZM7X4XS6BX78) |
| 多账号发布 | [灵途](https://app.ailingtu.com/i/JJNf4hNS) |

密钥只填在自己电脑的工作台设置里。请勿把密钥发给他人或贴到公开问题中。

</details>

## 反馈问题

使用问题请在 [GitHub Issues](https://github.com/Yminckn/crossborder-ai-pro/issues) 反馈。请写明版本、操作步骤、期望和实际结果。公开截图前遮住账号、店铺、订单、路径和密钥。请勿上传已使用过的工作目录、登录资料或配置文件。

## 联系作者

[抖音主页 · @硬核羊群主](https://www.douyin.com/user/MS4wLjABAAAA25fjBY08xoPm4ufuVuzXYJ3VR9OqJBKu3CPAWj-WdqQ)（`Yminckn`）<br>
Gmail [yminckn2@gmail.com](mailto:yminckn2@gmail.com)

<details>
<summary>展开查看微信二维码和抖音码</summary>

<p>
<a href="界面/wechat.jpg"><img src="界面/wechat.jpg" height="198" alt="微信二维码，点开查看原图"></a>
<a href="界面/douyin.jpg"><img src="界面/douyin.jpg" height="198" alt="抖音主页码，点开查看原图"></a>
</p>

点击图片可查看和保存原图。

</details>
