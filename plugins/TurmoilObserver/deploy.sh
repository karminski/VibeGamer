#!/usr/bin/env bash
# Build VibeGamer.Turmoil.Observer and copy into the game BepInEx plugins folder.
# If Turmoil is running (DLL locked), prompt to quit and retry.
#
# Note: On Git Bash/MSYS, never pass absolute Unix paths (e.g. /z/...) to
# `dotnet build` / MSBuild — leading "/" is parsed as a switch (MSB1001).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
CONFIG="Release"

for arg in "$@"; do
  case "$arg" in
    -Debug|--debug) CONFIG="Debug" ;;
    -h|--help)
      echo "Usage: $0 [--debug]"
      echo "  Build and deploy VibeGamer.Turmoil.Observer.dll into game/Turmoil/BepInEx/plugins/"
      exit 0
      ;;
  esac
done

GAME_DIR="$REPO_ROOT/game/Turmoil"
PLUGIN_OUT_DIR="$GAME_DIR/BepInEx/plugins"
DLL_NAME="VibeGamer.Turmoil.Observer.dll"
DEST_DLL="$PLUGIN_OUT_DIR/$DLL_NAME"
BUILT_DLL="$SCRIPT_DIR/bin/$CONFIG/$DLL_NAME"

is_turmoil_running() {
  # Prefer exact process name; ignore UnityCrashHandler64.
  if command -v pgrep >/dev/null 2>&1; then
    pgrep -x Turmoil >/dev/null 2>&1 && return 0
    pgrep -x Turmoil.exe >/dev/null 2>&1 && return 0
  fi
  # Git Bash / Windows
  if command -v tasklist.exe >/dev/null 2>&1; then
    tasklist.exe //FI "IMAGENAME eq Turmoil.exe" 2>/dev/null | grep -qi "Turmoil.exe" && return 0
  elif command -v tasklist >/dev/null 2>&1; then
    tasklist //FI "IMAGENAME eq Turmoil.exe" 2>/dev/null | grep -qi "Turmoil.exe" && return 0
  fi
  return 1
}

list_turmoil_pids() {
  if command -v pgrep >/dev/null 2>&1; then
    pgrep -ax Turmoil 2>/dev/null || true
    pgrep -ax Turmoil.exe 2>/dev/null || true
  elif command -v tasklist.exe >/dev/null 2>&1; then
    tasklist.exe //FI "IMAGENAME eq Turmoil.exe" 2>/dev/null | grep -i "Turmoil.exe" || true
  elif command -v tasklist >/dev/null 2>&1; then
    tasklist //FI "IMAGENAME eq Turmoil.exe" 2>/dev/null | grep -i "Turmoil.exe" || true
  fi
}

is_file_locked() {
  local path="$1"
  [[ -e "$path" ]] || return 1
  if command -v lsof >/dev/null 2>&1; then
    lsof "$path" >/dev/null 2>&1 && return 0
    return 1
  fi
  # Fallback: try an exclusive rename round-trip (works when nothing holds the file).
  local tmp="${path}.deploy-lock-test.$$"
  if mv "$path" "$tmp" 2>/dev/null; then
    mv "$tmp" "$path"
    return 1
  fi
  return 0
}

wait_until_game_closed() {
  while true; do
    local running=0 locked=0
    if is_turmoil_running; then running=1; fi
    if is_file_locked "$DEST_DLL"; then locked=1; fi

    if [[ "$running" -eq 0 && "$locked" -eq 0 ]]; then
      return 0
    fi

    echo ""
    echo -e "\033[33m无法替换插件 DLL — 游戏正在运行或目标文件被占用。\033[0m"
    if [[ "$running" -eq 1 ]]; then
      echo -e "\033[33m检测到进程:\033[0m"
      list_turmoil_pids | while IFS= read -r line; do
        [[ -n "$line" ]] && echo "  - $line"
      done
    elif [[ "$locked" -eq 1 ]]; then
      echo -e "\033[33m  目标文件被锁定: $DEST_DLL\033[0m"
    fi
    echo ""
    echo -e "\033[36m请先完全退出 Turmoil，然后按 Enter 重试。\033[0m"
    echo -e "\033[90m输入 Q 再按 Enter 可取消。\033[0m"
    read -r answer
    if [[ "$answer" =~ ^[Qq]$ ]]; then
      echo -e "\033[31m已取消。\033[0m"
      exit 1
    fi
  done
}

echo -e "\033[36m==> Building TurmoilObserver ($CONFIG) ...\033[0m"
# Relative project path — MSBuild must not see a leading "/" (MSB1001 on Windows).
(
  cd "$SCRIPT_DIR"
  dotnet build "./TurmoilObserver.csproj" -c "$CONFIG" -p:SkipPluginCopy=true
)
if [[ ! -f "$BUILT_DLL" ]]; then
  echo -e "\033[31m找不到构建产物: $BUILT_DLL\033[0m"
  exit 1
fi

wait_until_game_closed

mkdir -p "$PLUGIN_OUT_DIR"

echo -e "\033[36m==> 复制插件到 $DEST_DLL\033[0m"
cp -f "$BUILT_DLL" "$DEST_DLL"

src_size=$(wc -c < "$BUILT_DLL" | tr -d ' ')
dst_size=$(wc -c < "$DEST_DLL" | tr -d ' ')
if [[ "$src_size" != "$dst_size" ]]; then
  echo -e "\033[31m复制校验失败（文件大小不一致）。\033[0m"
  exit 1
fi

src_mtime=$(date -r "$BUILT_DLL" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || stat -c '%y' "$BUILT_DLL" 2>/dev/null | cut -d. -f1)
dst_mtime=$(date -r "$DEST_DLL" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || stat -c '%y' "$DEST_DLL" 2>/dev/null | cut -d. -f1)

echo ""
echo -e "\033[32m完成。\033[0m"
echo "  构建 : $BUILT_DLL  ($src_size bytes, $src_mtime)"
echo "  部署 : $DEST_DLL  ($dst_size bytes, $dst_mtime)"
echo -e "\033[90m请重启 Turmoil 以加载新插件。\033[0m"
