@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title 跨境 AI 总控 · 用模拟店铺体验选图、样片和排期
echo 使用虚构商品演练全流程，不连接真实店铺。
echo.
set "PYTHONUTF8=1"
set "PYTHONDONTWRITEBYTECODE=1"
python -B -X utf8 "skills\crossborder-ai-pro\scripts\demo.py" run --open
set "cb_result=%errorlevel%"
if not "%cb_result%"=="0" echo 操作未完成，请检查上方提示。
pause
exit /b %cb_result%
