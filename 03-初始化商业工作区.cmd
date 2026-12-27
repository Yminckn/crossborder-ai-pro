@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title 跨境 AI 总控 · 创建独立工作区并打开本机设置
echo 重复运行保留已有设置，账号、商品和任务记录留在本机。
echo.
set "PYTHONUTF8=1"
set "PYTHONDONTWRITEBYTECODE=1"
python -B -X utf8 "skills\crossborder-ai-pro\scripts\pro.py" init && python -B -X utf8 "skills\crossborder-ai-pro\scripts\pro.py" settings
set "cb_result=%errorlevel%"
if not "%cb_result%"=="0" echo 操作未完成，请检查上方提示。
pause
exit /b %cb_result%
