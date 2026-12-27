@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title 跨境 AI 总控 · 检查 Python、视频工具和本机工作区
echo 检查依赖和本机设置，不发起登录或业务请求。
echo.
set "PYTHONUTF8=1"
set "PYTHONDONTWRITEBYTECODE=1"
python -B -X utf8 "skills\crossborder-ai-pro\scripts\pro.py" check
set "cb_result=%errorlevel%"
if not "%cb_result%"=="0" echo 操作未完成，请检查上方提示。
pause
exit /b %cb_result%
