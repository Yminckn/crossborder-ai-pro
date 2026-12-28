@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title 跨境 AI 总控 · 只读查询 1688 订单状态和发货时间
echo 输入 D 可离线体验。真实查询只读取本人订单，不操作交易。
echo 请从 1688 买家页复制完整订单号，保留所有重复数字。不要粘贴运单号。
echo.
powershell.exe -NoProfile -File "%~dp0skills\crossborder-ai-pro\scripts\query-1688.ps1"
set "cb_result=%errorlevel%"
if "%cb_result%"=="2" echo 有订单未核实，请查看上方说明。
if not "%cb_result%"=="0" if not "%cb_result%"=="2" echo 请检查系统提示和 1688 查询指南。
pause
exit /b %cb_result%
