$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$desktop = [Environment]::GetFolderPath("Desktop")
$shortcutPath = Join-Path $desktop "拾页.lnk"
$shell = New-Object -ComObject WScript.Shell
Write-Output "将覆盖已有的拾页快捷方式。"
if (Test-Path $shortcutPath) { Remove-Item $shortcutPath -Force }
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = Join-Path $projectRoot "启动拾页.vbs"
$shortcut.WorkingDirectory = $projectRoot
$shortcut.Description = "拾页 · 网络课程笔记助手"
$shortcut.Save()

foreach ($legacyName in @("一键启动.lnk", "启动拾页（测试版）.lnk")) {
    $legacyPath = Join-Path $desktop $legacyName
    if (Test-Path $legacyPath) {
        Remove-Item $legacyPath -Force
        Write-Output "已删除旧快捷方式：$legacyPath"
    }
}

Write-Output "已创建桌面快捷方式：$shortcutPath"
Write-Output "目标：$($shortcut.TargetPath)"
Write-Output "图标未刷新时可重启资源管理器或重新登录。"
