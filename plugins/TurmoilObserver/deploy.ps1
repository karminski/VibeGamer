# Build VibeGamer.Turmoil.Observer and copy into the game BepInEx plugins folder.
# If Turmoil is running (DLL locked), prompt to quit and retry.

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Resolve-Path (Join-Path $ScriptDir "..\..")
$Project = Join-Path $ScriptDir "TurmoilObserver.csproj"
$Config = if ($args -contains "-Debug") { "Debug" } else { "Release" }

$GameDir = Join-Path $RepoRoot "game\Turmoil"
$PluginOutDir = Join-Path $GameDir "BepInEx\plugins"
$DllName = "VibeGamer.Turmoil.Observer.dll"
$DestDll = Join-Path $PluginOutDir $DllName
$BuiltDll = Join-Path $ScriptDir "bin\$Config\$DllName"

function Get-TurmoilProcesses {
  # Primary game process only (ignore UnityCrashHandler64 etc.).
  Get-Process -Name "Turmoil" -ErrorAction SilentlyContinue
}

function Test-FileLocked([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) {
    return $false
  }
  try {
    $stream = [System.IO.File]::Open(
      $Path,
      [System.IO.FileMode]::Open,
      [System.IO.FileAccess]::ReadWrite,
      [System.IO.FileShare]::None
    )
    $stream.Close()
    return $false
  } catch {
    return $true
  }
}

function Wait-UntilGameClosed {
  while ($true) {
    $procs = @(Get-TurmoilProcesses)
    $locked = Test-FileLocked $DestDll

    if ($procs.Count -eq 0 -and -not $locked) {
      return
    }

    Write-Host ""
    Write-Host "无法替换插件 DLL — 游戏正在运行或目标文件被占用。" -ForegroundColor Yellow
    if ($procs.Count -gt 0) {
      Write-Host "检测到进程:" -ForegroundColor Yellow
      $procs | ForEach-Object {
        $path = if ($_.Path) { $_.Path } else { "(path unknown)" }
        Write-Host ("  - PID {0}  {1}  {2}" -f $_.Id, $_.ProcessName, $path)
      }
    } elseif ($locked) {
      Write-Host "  目标文件被锁定: $DestDll" -ForegroundColor Yellow
    }
    Write-Host ""
    Write-Host "请先完全退出 Turmoil，然后按 Enter 重试。" -ForegroundColor Cyan
    Write-Host "输入 Q 再按 Enter 可取消。" -ForegroundColor DarkGray
    $answer = Read-Host
    if ($answer -match '^[Qq]$') {
      Write-Host "已取消。" -ForegroundColor Red
      exit 1
    }
  }
}

Write-Host "==> Building TurmoilObserver ($Config) ..." -ForegroundColor Cyan
dotnet build $Project -c $Config -p:SkipPluginCopy=true
if ($LASTEXITCODE -ne 0) {
  Write-Host "构建失败。" -ForegroundColor Red
  exit $LASTEXITCODE
}

if (-not (Test-Path -LiteralPath $BuiltDll)) {
  Write-Host "找不到构建产物: $BuiltDll" -ForegroundColor Red
  exit 1
}

Wait-UntilGameClosed

if (-not (Test-Path -LiteralPath $PluginOutDir)) {
  New-Item -ItemType Directory -Path $PluginOutDir -Force | Out-Null
}

Write-Host "==> 复制插件到 $DestDll" -ForegroundColor Cyan
Copy-Item -LiteralPath $BuiltDll -Destination $DestDll -Force

$src = Get-Item -LiteralPath $BuiltDll
$dst = Get-Item -LiteralPath $DestDll
if ($src.Length -ne $dst.Length) {
  Write-Host "复制校验失败（文件大小不一致）。" -ForegroundColor Red
  exit 1
}

Write-Host ""
Write-Host "完成。" -ForegroundColor Green
Write-Host ("  构建 : {0}  ({1} bytes, {2})" -f $BuiltDll, $src.Length, $src.LastWriteTime)
Write-Host ("  部署 : {0}  ({1} bytes, {2})" -f $DestDll, $dst.Length, $dst.LastWriteTime)
Write-Host "请重启 Turmoil 以加载新插件。" -ForegroundColor DarkGray
