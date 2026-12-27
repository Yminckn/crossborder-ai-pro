@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title 跨境 AI 总控 · 导入自己的飞书副本，预览美区和欧盟四国 SKU
echo 手动导入选 1。欧盟第 2 行是虚构抱枕示例，从第 3 行填写真实商品。
echo.
set "PYTHONUTF8=1"
set "PYTHONDONTWRITEBYTECODE=1"
python -B -X utf8 "skills\crossborder-ai-pro\scripts\feishu.py" menu
set "cb_result=%errorlevel%"
if not "%cb_result%"=="0" echo 操作未完成，请检查上方提示。
pause
exit /b %cb_result%
