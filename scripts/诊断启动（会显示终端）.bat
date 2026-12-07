chcp 65001 >nul
@echo off
title 拾页 - 诊断模式（会显示终端）
cd /d "%~dp0.."
node scripts\start.mjs --diagnostic
set "SHIYE_EXIT=%ERRORLEVEL%"
if not "%SHIYE_EXIT%"=="0" (
    echo.
    echo 拾页启动失败，退出码 %SHIYE_EXIT%。请查看 data\launch-error.txt 与日志。
    pause
    exit /b %SHIYE_EXIT%
)
pause
exit /b 0
