# ArtForgeAI 模型下载脚本
# 用法: 在 artforgeai-web 目录下运行 powershell -ExecutionPolicy Bypass -File scripts\download-models.ps1
# 下载的模型会放在 public/models/rembg/ 和 public/models/rmbg/ 目录下
# 浏览器使用时会优先从本地加载，无需联网

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$rembgDir = Join-Path $root "public\models\rembg"
$rmbgDir = Join-Path $root "public\models\rmbg"

# 创建目录
New-Item -ItemType Directory -Force -Path $rembgDir | Out-Null
New-Item -ItemType Directory -Force -Path $rmbgDir | Out-Null

Write-Host "=== ArtForgeAI 模型下载脚本 ===" -ForegroundColor Cyan
Write-Host ""

# RembgWeb 模型列表
$rembgModels = @(
    @{ name = "u2netp"; size = "~4.7MB" }
    @{ name = "silueta"; size = "~43MB" }
    @{ name = "u2net"; size = "~176MB" }
    @{ name = "u2net_human_seg"; size = "~176MB" }
    @{ name = "isnet-anime"; size = "~178MB" }
)

# 镜像列表（按优先级排列）
$mirrors = @(
    "https://gh-proxy.com/https://github.com/bunn-io/rembg-web/releases/download/base-models"
    "https://ghproxy.net/https://github.com/bunn-io/rembg-web/releases/download/base-models"
    "https://mirror.ghproxy.com/https://github.com/bunn-io/rembg-web/releases/download/base-models"
    "https://github.com/bunn-io/rembg-web/releases/download/base-models"
)

Write-Host "RembgWeb ONNX 模型 (下载到 public/models/rembg/):" -ForegroundColor Yellow
Write-Host ""

foreach ($model in $rembgModels) {
    $fileName = "$($model.name).onnx"
    $filePath = Join-Path $rembgDir $fileName

    # 检查是否已存在
    if (Test-Path $filePath) {
        $fileSize = (Get-Item $filePath).Length
        if ($fileSize -gt 1000000) {
            Write-Host "  [已存在] $($model.name) ($($model.size)) - 跳过" -ForegroundColor Green
            continue
        }
    }

    Write-Host "  [下载中] $($model.name) ($($model.size))..." -ForegroundColor Cyan

    $downloaded = $false
    foreach ($mirror in $mirrors) {
        $url = "$mirror/$fileName"
        try {
            Write-Host "    尝试: $url" -ForegroundColor DarkGray
            curl.exe -L -o $filePath $url --connect-timeout 10 --max-time 600 -s
            if ($LASTEXITCODE -eq 0 -and (Test-Path $filePath) -and (Get-Item $filePath).Length -gt 1000000) {
                $downloaded = $true
                Write-Host "    [成功] $($model.name)" -ForegroundColor Green
                break
            }
        } catch {
            Write-Host "    [失败] $mirror" -ForegroundColor Red
        }
    }

    if (-not $downloaded) {
        Write-Host "    [失败] $($model.name) - 所有镜像均不可用" -ForegroundColor Red
    }
}

Write-Host ""
Write-Host "提示: RMBG-1.4 (transformers.js) 模型需要从 hf-mirror.com 下载" -ForegroundColor Yellow
Write-Host "  请手动访问: https://hf-mirror.com/briaai/RMBG-1.4/tree/main" -ForegroundColor DarkGray
Write-Host "  下载所有文件放到 public/models/rmbg/briaai/RMBG-1.4/" -ForegroundColor DarkGray
Write-Host ""
Write-Host "下载完成!" -ForegroundColor Green
