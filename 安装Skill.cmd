@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title 跨境 AI 总控 · 选择安装到 Codex 或 Claude Code
echo 仅安装 Skill，按回车取消。已安装的同名目录会保留。
echo.
set "PYTHONUTF8=1"
set "PYTHONDONTWRITEBYTECODE=1"
python -B -X utf8 install.py
set "cb_result=%errorlevel%"
if not "%cb_result%"=="0" echo 操作未完成，请检查上方提示。
pause
exit /b %cb_result%
