@echo off
chcp 65001 >nul
setlocal
set "ROOT=%~dp0.."
set "OLLAMA_MODELS=%ROOT%\tools\ollama-models"

if not exist "%ROOT%\tools\ollama\ollama.exe" (
    echo 缺少 tools\ollama\ollama.exe，请确认文件已放到 tools\ 下
    pause
    exit /b 1
)

set "PORT_OPEN="
for /f %%P in ('powershell -NoProfile -Command "(Test-NetConnection 127.0.0.1 -Port 11434 -WarningAction SilentlyContinue).TcpTestSucceeded"') do set "PORT_OPEN=%%P"
if /i "%PORT_OPEN%"=="True" (
    echo 本机模型服务已在运行
) else (
    start "" /min "%ROOT%\tools\ollama\ollama.exe" serve
    echo 本机模型服务已在本机 11434 端口启动（窗口已最小化，请勿关闭）
)

powershell -NoProfile -Command "Start-Sleep -Seconds 3" >nul
endlocal
exit /b 0
