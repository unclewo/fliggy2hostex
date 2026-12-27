# Fliggy2Hostex 一键安装入口（Windows PowerShell）
Set-Location $PSScriptRoot
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "未检测到 Node.js。请先安装 Node.js 18 或更高版本：https://nodejs.org"
    exit 1
}
node setup.mjs @args
exit $LASTEXITCODE
