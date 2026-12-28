@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
set "PYTHONUTF8=1"
set "PYTHONDONTWRITEBYTECODE=1"
set "py_bin=%~dp0配套\tools\python\python.exe"
set "entry=%~dp0配套\scripts\talk.py"
if not exist "%entry%" goto incomplete
if exist "%py_bin%" goto ready
where.exe python.exe >nul 2>nul
if errorlevel 1 goto incomplete
set "py_bin=python.exe"
:ready
if "%~1"=="" goto daily
"%py_bin%" -B -X utf8 "%entry%" %*
exit /b %errorlevel%
:daily
echo 正在打开视频工作台和妙手工作台，请稍候。
"%py_bin%" -B -X utf8 "%entry%" open
if errorlevel 1 goto failed
exit /b 0
:incomplete
echo 找不到完整程序或便携运行环境。请将整个 Windows 压缩包解压到普通文件夹后重试。
goto failed
:failed
echo 请保留以上提示。需要反馈请前往 GitHub Issues，先遮住账号、路径和密钥。
if "%~1"=="" pause
exit /b 1
