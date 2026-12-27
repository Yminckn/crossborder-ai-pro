# ai视频分发助手

读取[视频制作与分发指南](../../../references/video.md)。先用原批次号查进度，获得授权后再调用付费服务或提交排期。

| 文件 | 用途 |
| --- | --- |
| [agy-writer.mjs](agy-writer.mjs) | 把商品原文、图片与写稿要求交给本机 agy |
| [batch-options.mjs](batch-options.mjs) | 检查批量任务的市场、生成参数和限制 |
| [batch-report.mjs](batch-report.mjs) | 汇总批次状态、成片位置和核对记录 |
| [catalog.mjs](catalog.mjs) | 扫描脚本章节，建立稿件与参考图索引 |
| [content.mjs](content.mjs) | 按目标渠道调整文案中的购物提示 |
| [dispatch.mjs](dispatch.mjs) | 解析任务指令，串联选稿、制作、核验和分发 |
| [generation-choice.mjs](generation-choice.mjs) | 检查候选生成方案并记录实际生成结果 |
| [hook-media.mjs](hook-media.mjs) | 核验并准备已提供的开场素材和可选音频 |
| [ledger.mjs](ledger.mjs) | 管理运行目录、批次记录与任务回执 |
| [live-check.mjs](live-check.mjs) | 按已有任务标识向发布服务核实进度 |
| [prefs.mjs](prefs.mjs) | 读取偏好、检查配置并生成发布标题 |
| [production.mjs](production.mjs) | 调用视频工作台，保存制作过程与结果 |
| [publisher-adapter.mjs](publisher-adapter.mjs) | 对接发布服务，检查账号与提交回执 |
| [routing.mjs](routing.mjs) | 按时区、账号和时间间隔分配候选档期 |
| [verify-final.mjs](verify-final.mjs) | 发布前复查目标成片 |
| [workflow-copy.mjs](workflow-copy.mjs) | 隔离工作流副本，支持离线演练 |
| [writer.mjs](writer.mjs) | 读取写稿模型顺序，检查写稿任务和稿件位置 |

[查看 Skill 指令](../../../SKILL.md)
