@echo off
chcp 936 >nul
setlocal
set "ZIP=%~dp0拾页课程笔记助手.zip"
set "DEST=%LOCALAPPDATA%\Programs\拾页课程笔记助手"

if not exist "%ZIP%" (
  echo [错误] 未找到安装包主体：%ZIP%
  pause
  exit /b 1
)

echo 正在安装到：%DEST%
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $dest='%DEST%'; $parent=Split-Path -Parent $dest; New-Item -ItemType Directory -Force -Path $parent | Out-Null; Expand-Archive -LiteralPath '%ZIP%' -DestinationPath $parent -Force"

if errorlevel 1 (
  echo [错误] 安装失败，请检查上方提示。
  pause
  exit /b 1
)

echo.
echo 安装完成。
echo 安装目录：%DEST%
echo.
set "INSTALL_ACTION="
set /p "INSTALL_ACTION=请选择：Y=创建快捷方式并启动 / C=仅创建快捷方式 / S=仅启动 / N=不启动（默认 N）: "
if /i "%INSTALL_ACTION%"=="Y" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%DEST%\scripts\创建桌面快捷方式.ps1"
  if errorlevel 1 (
    echo [ERROR] shortcut creation failed, check scripts
    exit /b 1
  )
  echo 桌面快捷方式：拾页（已创建，目标为启动拾页.vbs，无自定义图标）
) else if /i "%INSTALL_ACTION%"=="C" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%DEST%\scripts\创建桌面快捷方式.ps1"
  if errorlevel 1 (
    echo [ERROR] shortcut creation failed, check scripts
    exit /b 1
  )
  echo 桌面快捷方式：拾页（已创建，目标为启动拾页.vbs，无自定义图标）
) else if /i "%INSTALL_ACTION%"=="N" (
  echo 未创建快捷方式。
) else (
  echo 未创建快捷方式（S=仅启动；如需快捷方式请重跑并选择 Y 或 C）。
)
if /i "%INSTALL_ACTION%"=="Y" start "" "%DEST%\启动拾页.vbs"
if /i "%INSTALL_ACTION%"=="S" start "" "%DEST%\启动拾页.vbs"

endlocal
exit /b 0
