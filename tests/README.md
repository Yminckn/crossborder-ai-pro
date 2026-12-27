# 离线检查

在完整仓库或 Windows 完整包的根目录打开 PowerShell。需要 Python 3.10 及以上、Pillow 和 Windows PowerShell 5.1 或更新版本。

~~~powershell
python -B -X utf8 tests/test_feishu.py -v
powershell.exe -NoProfile -File .\tests\orders.tests.ps1
~~~

- [飞书测试](test_feishu.py) 读取包内工作簿，使用两套虚构的工作表编号。覆盖示例利润、批量导入、只读预览、重复商品、带图写入、部分回执和写入前目标变化。
- [1688 测试](orders.tests.ps1) 用本地状态句和虚构单号验证地址、当前状态、包裹时间、冲突和 TSV 导出。

这些检查不连接用户账号，不发起真实订单请求。实际账号授权、浏览器页面和云端导入结果需要在使用者的环境中核对。
