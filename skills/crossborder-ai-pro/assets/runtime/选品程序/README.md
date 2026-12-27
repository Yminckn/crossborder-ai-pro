# 选品程序

双击 04 启动看板。新工作区没有预填的监控对象，请添加自己有权查看的商品或店铺。详见[选品指南](../../../references/store.md)。

| 文件 | 用途 |
| --- | --- |
| [collector/lib.js](collector/lib.js) | 启动本地采集环境并打开目标页面 |
| [collector/login.js](collector/login.js) | 打开需要使用者自行登录的窗口 |
| [collector/runner.js](collector/runner.js) | 调度店铺采集和商品记录更新 |
| [collector/schedule.js](collector/schedule.js) | 安排采集阶段、时间间隔与失败重试 |
| [collector/scrape.js](collector/scrape.js) | 从页面提取商品卡片与销量数据 |
| [collector/store.js](collector/store.js) | 读取店铺数据并安全保存采集结果 |
| [collector/targets.js](collector/targets.js) | 管理目标链接、监控列表和确认记录 |
| [dashboard.css](dashboard.css) | 定义看板布局和状态样式 |
| [dashboard.js](dashboard.js) | 展示店铺、商品、采集进度与确认操作 |
| [data/shop-samples.js](data/shop-samples.js) | 提供空的店铺样本入口 |
| [index.html](index.html) | 选品看板页面入口 |
| [records.js](records.js) | 提供新工作区的空记录入口 |
| [sales-metrics.js](sales-metrics.js) | 按可比较的采集快照计算销量变化 |
| [shops.js](shops.js) | 提供看板店铺配置入口 |

[查看 Skill 指令](../../../SKILL.md)
