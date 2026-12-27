# ai视频分工助手

双击 06 启动本地工作台。先检查账号、市场和商品规格，再决定是否提交付费任务。详见[视频指南](../../../references/video.md)。

| 文件 | 用途 |
| --- | --- |
| [account-market.js](account-market.js) | 匹配工作台账号与市场 |
| [account-schedule.js](account-schedule.js) | 展示各账号的排期和可用时段 |
| [archive.ts](archive.ts) | 记录素材、稿件与成片的归档信息 |
| [carousel-plan.ts](carousel-plan.ts) | 校验多图轮播的页序与图片计划 |
| [fx-batch-voice.js](fx-batch-voice.js) | 处理批量配音和后期选项 |
| [image-download.ts](image-download.ts) | 下载并保存在工作台生成的图片 |
| [image-drafts.ts](image-drafts.ts) | 校验并保存各市场的图文草稿 |
| [image-post-form.js](image-post-form.js) | 组织图文发布表单和输入项 |
| [image-publish.js](image-publish.js) | 处理图文发布界面与结果反馈 |
| [imagegen.ts](imagegen.ts) | 读取绘图服务设置并处理图片生成 |
| [imagetext.js](imagetext.js) | 组织工作台的图文编辑流程 |
| [index.html](index.html) | 视频和图文工作台页面入口 |
| [labels.ts](labels.ts) | 保存提示词标签与标识 |
| [launch.mjs](launch.mjs) | 检查端口并启动本地 Bun 服务 |
| [lingtu-case-config.ts](lingtu-case-config.ts) | 管理灵途案例服务的本机配置 |
| [lingtu-case-pages.ts](lingtu-case-pages.ts) | 管理案例相册、分页和图片文件 |
| [lingtu-inspirations.ts](lingtu-inspirations.ts) | 读取灵途提供的参考案例 |
| [miaoshou_image.ts](miaoshou_image.ts) | 从妙手读取并整理商品图片 |
| [model-pricing.js](model-pricing.js) | 在工作台展示模型费用信息 |
| [product-context.ts](product-context.ts) | 清理并核对随任务传递的商品上下文 |
| [prompt-management.mjs](prompt-management.mjs) | 读取和管理工作台的提示词目录 |
| [promptgen.ts](promptgen.ts) | 组合脚本、配音和字幕生成请求 |
| [pub.js](pub.js) | 管理发布页面、任务查询和操作反馈 |
| [publisher.ts](publisher.ts) | 校验素材、账号和时区，连接发布平台 |
| [scripts/post_fx.py](scripts/post_fx.py) | 调用本地媒体工具完成视频后期处理 |
| [server.ts](server.ts) | 提供本机接口、任务执行与结果查询 |
| [speech.ts](speech.ts) | 配置语音服务并生成配音 |
| [ux.css](ux.css) | 定义工作台布局、颜色和响应式样式 |
| [ux.js](ux.js) | 处理工作台设置、素材选择与制作交互 |
| [video-import.ts](video-import.ts) | 校验并导入外部视频素材 |
| [workbench-markets.js](workbench-markets.js) | 定义工作台可用市场和对应选项 |

[查看 Skill 指令](../../../SKILL.md)
