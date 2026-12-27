@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title 跨境 AI 总控 · 启动视频工作台，制作、审核和安排发布
echo 工作台地址为 http://127.0.0.1:8787/ ，付费生成与发布需另行确认。
echo.
set "PYTHONUTF8=1"
set "PYTHONDONTWRITEBYTECODE=1"
python -B -X utf8 "skills\crossborder-ai-pro\scripts\pro.py" start video
set "cb_result=%errorlevel%"
if not "%cb_result%"=="0" echo 操作未完成，请检查上方提示。
pause
exit /b %cb_result%
