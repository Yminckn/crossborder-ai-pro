# 妙手自动化

双击 05 打开本机设置。接口授权和页面登录分别管理。详见[选品和店铺操作](../../../references/store.md)。1688 采购状态请走独立的 [08 查询](../../../references/orders.md)。

| 文件 | 用途 |
| --- | --- |
| [collect_detail.py](collect_detail.py) | 获取采集箱明细并校验页面结果 |
| [miaoshou.py](miaoshou.py) | 在本机保存授权信息并请求妙手开放平台 |
| [product_detail.py](product_detail.py) | 读取在售商品或采集箱的图文资料 |
| [scripts/cdp_browser.py](scripts/cdp_browser.py) | 连接当前使用者专用的本地浏览器窗口 |
| [scripts/ui_api.py](scripts/ui_api.py) | 管理本人授权的妙手页面会话 |
| [server.py](server.py) | 提供本机设置和连接测试服务 |
| [web/app.js](web/app.js) | 处理设置页表单、状态显示与测试操作 |
| [web/index.html](web/index.html) | 妙手连接设置页面 |
| [web/style.css](web/style.css) | 设置页表单与消息样式 |

[查看 Skill 指令](../../../SKILL.md)
