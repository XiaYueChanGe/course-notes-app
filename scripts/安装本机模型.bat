@echo off
chcp 65001 >nul
setlocal
set "ROOT=%~dp0.."
cd /d "%ROOT%"
set "OLLAMA_MODELS=%ROOT%\tools\ollama-models"
set "OLLAMA_ZIP_URL=https://github.com/ollama/ollama/releases/latest/download/ollama-windows-amd64.zip"

if /i "%~1"=="--seven-b" (
    set "MODEL_ID=qwen3:7b-instruct-q4_K_M"
    set "MODEL_FILE=Qwen3-7B-Instruct-2507.Q4_K_M.gguf"
    set "MODEL_SIZE=约 4.7GB"
    set "MODEL_URL=https://huggingface.co/Qwen/Qwen3-7B-Instruct-2507/resolve/main/Qwen3-7B-Instruct-2507.Q4_K_M.gguf"
) else (
    set "MODEL_ID=qwen3:4b-instruct-q4_K_M"
    set "MODEL_FILE=Qwen3-4B-Instruct-2507.Q4_K_M.gguf"
    set "MODEL_SIZE=约 2.5GB"
    set "MODEL_URL=https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507/resolve/main/Qwen3-4B-Instruct-2507.Q4_K_M.gguf"
)

if not exist "tools\ollama" mkdir "tools\ollama"
if not exist "tools\ollama-models" mkdir "tools\ollama-models"

if not exist "%ROOT%\tools\ollama\ollama.exe" (
    echo 未检测到 Ollama，开始下载官方 Windows 便携包…
    powershell -NoProfile -Command "$url = '%OLLAMA_ZIP_URL%'; $zip = '%ROOT%\tools\ollama.zip'; $timer = [Diagnostics.Stopwatch]::StartNew(); Invoke-WebRequest -Uri $url -OutFile $zip; Expand-Archive -Path $zip -DestinationPath '%ROOT%\tools\ollama' -Force; $timer.Stop(); Write-Host ('Ollama 下载并解压完成，耗时 {0:N1} 秒' -f $timer.Elapsed.TotalSeconds)"
    if errorlevel 1 (
        echo 下载或解压 Ollama 失败。请手动打开 https://github.com/ollama/ollama/releases/latest 下载 Windows 便携包，并解压到 tools\ollama\。
        pause
        exit /b 1
    )
    if exist "%ROOT%\tools\ollama.zip" del /q "%ROOT%\tools\ollama.zip"
)

if not exist "%ROOT%\tools\ollama-models\%MODEL_FILE%" (
    echo 未检测到模型 %MODEL_ID%，开始下载 %MODEL_SIZE%，请耐心等待，不要关窗口…
    powershell -NoProfile -Command "$url = '%MODEL_URL%'; $target = '%ROOT%\tools\ollama-models\%MODEL_FILE%'; $timer = [Diagnostics.Stopwatch]::StartNew(); Invoke-WebRequest -Uri $url -OutFile $target; $timer.Stop(); $size = (Get-Item $target).Length; Write-Host ('模型下载完成：{0} 字节，耗时 {1:N1} 秒' -f $size, $timer.Elapsed.TotalSeconds)"
    if errorlevel 1 (
        echo 模型下载失败。请手动打开 %MODEL_URL%，保存到 tools\ollama-models\%MODEL_FILE%。
        pause
        exit /b 1
    )
)

set "PORT_OPEN="
for /f %%P in ('powershell -NoProfile -Command "(Test-NetConnection 127.0.0.1 -Port 11434 -WarningAction SilentlyContinue).TcpTestSucceeded"') do set "PORT_OPEN=%%P"
if /i not "%PORT_OPEN%"=="True" (
    echo 正在启动本机模型服务，请稍候…
    start "" /min "%ROOT%\tools\ollama\ollama.exe" serve
)

set /a TRIES=0
:wait_for_port
set "PORT_OPEN="
for /f %%P in ('powershell -NoProfile -Command "(Test-NetConnection 127.0.0.1 -Port 11434 -WarningAction SilentlyContinue).TcpTestSucceeded"') do set "PORT_OPEN=%%P"
if /i "%PORT_OPEN%"=="True" goto port_ready
set /a TRIES+=1
if %TRIES% geq 30 goto port_failed
powershell -NoProfile -Command "Start-Sleep -Seconds 1" >nul
goto wait_for_port

:port_failed
echo 本机模型服务启动失败：30 秒内未能监听 127.0.0.1:11434。
echo 请查看日志：%LOCALAPPDATA%\Ollama\server.log
pause
exit /b 1

:port_ready
powershell -NoProfile -Command "$lines = @('FROM ./tools/ollama-models/%MODEL_FILE%', 'PARAMETER num_ctx 8192', 'PARAMETER temperature 0.3'); $encoding = [System.Text.UTF8Encoding]::new($false); [System.IO.File]::WriteAllLines('%ROOT%\tools\ollama-models\Modelfile', $lines, $encoding); [System.IO.File]::WriteAllLines('%ROOT%\Modelfile', $lines, $encoding)"
if errorlevel 1 (
    echo 生成 Modelfile 失败，请检查 tools\ollama-models 是否可写。
    pause
    exit /b 1
)

echo 首次导入需要复制模型文件，请耐心等待几分钟，不要关窗口
"%ROOT%\tools\ollama\ollama.exe" create "%MODEL_ID%" -f "%ROOT%\Modelfile"
set "CREATE_ERROR=%ERRORLEVEL%"
if exist "%ROOT%\Modelfile" del /q "%ROOT%\Modelfile"
if not "%CREATE_ERROR%"=="0" (
    echo 模型导入失败，请查看上方错误信息及日志：%LOCALAPPDATA%\Ollama\server.log
    pause
    exit /b 1
)

"%ROOT%\tools\ollama\ollama.exe" list
if errorlevel 1 (
    echo 模型已导入，但 ollama list 自检失败。
    pause
    exit /b 1
)
curl -s http://127.0.0.1:11434/api/tags
if errorlevel 1 (
    echo 模型已导入，但 api/tags 自检失败。
    pause
    exit /b 1
)
echo.
echo 安装完成。以后每天只需双击『启动本机模型.bat』。现在可以关闭本窗口。
pause
endlocal
exit /b 0
