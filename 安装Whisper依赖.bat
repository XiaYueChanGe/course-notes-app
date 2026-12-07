@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0.."

set "VENV=%~dp0..\whisper-venv"
set "PY=%VENV%\Scripts\python.exe"

set "BASE_PYTHON="
where python >nul 2>nul
if not errorlevel 1 (
  python -c "import sys" >nul 2>nul
  if not errorlevel 1 set "BASE_PYTHON=python"
)
if not defined BASE_PYTHON if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe" (
  set "BASE_PYTHON=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
)
if not defined BASE_PYTHON (
  echo [错误] 未找到可用 Python。请先安装 Python 3.12 并加入 PATH。
  echo 可执行：winget install --id Python.Python.3.12 -e
  pause
  exit /b 1
)

if not exist "%PY%" (
  echo 正在创建 Whisper 虚拟环境：%VENV%
  "%BASE_PYTHON%" -m venv "%VENV%"
  if errorlevel 1 (
    echo [错误] 创建 Whisper 虚拟环境失败，请检查 Python 安装。
    pause
    exit /b 1
  )
)

echo 正在安装 faster-whisper 与 yt-dlp ...
"%PY%" -m pip install --upgrade pip
"%PY%" -m pip install "faster-whisper==1.2.1" "av==18.1.0" yt-dlp requests
"%PY%" -c "import faster_whisper, av; print('ok')"
if errorlevel 1 (
  echo [错误] Whisper 依赖自检失败，请检查上方错误信息。
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "$py='%VENV:\=/%/Scripts/python.exe'; $envPath=Join-Path '%~dp0..' '.env.local'; $example=Join-Path '%~dp0..' '.env.example'; if(!(Test-Path $envPath)){ Copy-Item $example $envPath }; $lines=Get-Content $envPath; $lines=$lines -replace '^WHISPER_PYTHON=.*',('WHISPER_PYTHON='+$py); $lines=$lines -replace '^WHISPER_MODEL=.*','WHISPER_MODEL=small'; Set-Content -Encoding UTF8 -Path $envPath -Value $lines"

where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo.
  echo [提示] 未检测到 ffmpeg。Whisper 需要 ffmpeg，请安装后确保它在 PATH 中：
  echo   https://www.gyan.dev/ffmpeg/builds/
  echo   也可使用：winget install --id Gyan.FFmpeg -e
)

echo.
echo 完成。请启动应用后到“设置”页确认 Whisper Worker 状态。
pause
endlocal
