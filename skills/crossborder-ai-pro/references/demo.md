
# 跨境 AI 总控 · 演练

从 Skill 根目录运行命令，路径含空格时使用引号。先执行 `python -B -X utf8 scripts/demo.py check`，缺少依赖时说明具体缺项。只操作虚构商品，不连接用户的店铺、工作台、飞书或发布账号。

## 运行哪条命令

- 直接体验、看成片或看排期时执行 `python -B -X utf8 scripts/demo.py run`。要在本机打开审阅页可加 `--open`。
- 想先看选图或自己改稿时执行 `python -B -X utf8 scripts/demo.py review`。把审阅页交给用户，等用户明确同意后再继续。
- 用户要继续上次任务时执行 `python -B -X utf8 scripts/demo.py list`，按编号匹配原批次。无法唯一确定时询问编号。续跑命令中的 BATCH 替换为返回的 batch 值。

| 当前阶段 | 已确认的动作 | 续跑 |
|---|---|---|
| review-crop | 选图通过 | `python -B -X utf8 scripts/demo.py resume --batch BATCH --accept crop` |
| review-script | 想换方向 | `python -B -X utf8 scripts/demo.py resume --batch BATCH --direction 2`，可选 1 至 3 |
| review-script | 脚本通过 | `python -B -X utf8 scripts/demo.py resume --batch BATCH --accept script` |

## 怎么验收

核对商品为暖白单只装，候选图 3 张。完成时读取返回的 reviewPage、videoPath 和批次目录里的演练回执。确认 stage 为 complete、submittedToLive 为 false 且文件存在。说明使用本地样例和模拟账号，给出可点击的审阅页与样片链接。等待审核的阶段只报告已经完成的步骤。异常时保留原目录，避免把模拟结果说成线上订单、模型出片或实际发布。

