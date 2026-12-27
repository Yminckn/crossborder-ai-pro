# 视频制作与分发

命令从 Skill 目录运行。先按 [接入指南](setup.md) 检查相关服务。REQUEST、WRITE、JOB 需替换成实际稳定编号，每个新任务使用独立编号。S_ID 使用选稿清单中的完整 S 编号。模型名、标题、价格和账号均需核实。

这套工具和渠道信息仅作个人非商业化分享，工具免费使用。已有自己的渠道，可以直接用自己的，无需通过邀请链接注册。视频工作台可按需使用以下邀请链接 [看海视频生成](https://yioapp.top/?ref=KH32132FB988) 和 [OOAPI 文本模型 API](https://api.ooapi.cc/register?aff=ZM7X4XS6BX78)。在「设置」里按[接入指南](setup.md)配置。链接仅用于注册，服务费按平台计费。分发助手的 agy 写稿另行配置。

## 从商品到定稿

1. 获取原件。示例为美国站 15 秒竖屏。将 PRODUCT 换成明确的商品号，用用户原话替换引号中的文字。可用 `--source-json "原始商品.json"` 指定原文，附加多张图时逐张重复 `--image "路径"`，保留全部原件和来源顺序。
   
   `python scripts/pro.py product PRODUCT --request REQUEST --market US --platform "美国 TikTok Business" --seconds 15 --requirements "用户原话"`

2. 交给分发助手。将 TASK 替换成上一步返回的 task 相对路径。确认本机 agy 及候选模型顺序。首次试写前说明模型用量，获得授权后执行以下命令。
   
   `python scripts/pro.py --confirm write dispatch write --task TASK --request WRITE --trial`
   
   由 agy 读取商品原文、逐张看图、核实 SKU、选择参考图并写稿。若候选均失败，则保存回执并停止，不自行替写。用户只想改稿时保留原稿。中断时沿用原批次、任务路径和试写状态。
3. 交付试稿、实际模型、时间和费用。首次使用的模型经明确确认后执行 `python scripts/pro.py --confirm approve-writer dispatch approve-writer --request WRITE --reason "用户实际答复"`。批量使用新编号、按任务逐个 write，不带 --trial。确认试稿已入库时直接取其编号，避免重复写稿。
4. 用 `python scripts/pro.py dispatch list` 查稿件，用 `python scripts/pro.py dispatch choices S_ID` 检查缺项。需要演练时用 `python scripts/pro.py dispatch rehearse S_ID`。演练在独立目录使用模拟结果，查看 dry_run_passed、lookupVerified 和回执中的 realSubmission，不将演练片当成 AI 生成成片。

## 生成、审核与发布

- 在工作台配置使用者自己的渠道。用 `--candidate kanhai:MODEL_ID` 或 `--candidate autonimbus:MODEL_ID` 指定实际模型，可按授权顺序提供多个候选。费用不明时先核实。默认不配乐，美区 Business 不挂车，每号每日最多 3 条，洛杉矶时间 09:00 至 22:00，间隔至少 90 分钟。
- **只生成送审**　先确认本次付费授权并启用「允许付费出片」。执行 `python scripts/pro.py --confirm generate dispatch generate S_ID --request JOB --candidate kanhai:MODEL_ID`。对账后交付可播放文件、脚本号和 LT 编号，核对 SKU、画面和音频。停止等待，不运行 publish。
- **正式发布**　仅在用户授权指定成片、账号范围和排期后进行。在「允许发布的美区账号」数组中写入实际用户名，启用「允许平台发布」，核对灵途授权地区、可用时段和已占用计划。针对已经生成的同一成片，使用同一 JOB、同一 S_ID，执行 `python scripts/pro.py --confirm publish dispatch publish S_ID --request JOB`。已有成片时关闭付费出片开关可防止意外新生成。若没有原任务，此命令可能同时涉及付费生成，未获两项授权禁止执行。
- **进度回查**　用 `python scripts/pro.py dispatch lookup LT_ID` 查本地记录。需要查已提交任务的远端状态时用 `python scripts/pro.py dispatch status LT_ID`。核对本地 runs 记账和平台回执，区分未提交、定时排期、已发布及失败。状态未知不得用新编号重发。
- **挂车或改变默认设置**　仅按用户明确的长期选择，在工作区「ai视频分发助手/preferences.json」的 products 中按完整商品名设置 channel 为 shop，product 包含 productId、source（SHOP 或 SHOWCASE）和不超过 30 字的 title。核对挂车来源、本店在售号与授权，重新运行 choices。不要覆盖 sourceDir、workbenchRoot 和原有历史。

