#!/usr/bin/env bash
# Cross-platform launcher for Linux/macOS/Git Bash on Windows.
# - Avoids zsh-only features and lsof hard dependency.
# - On Windows, attempts to install ripgrep (rg) with confirmation if missing.
set -euo pipefail

PORT=${PORT:-8000}
echo "[start] Building/serving at http://localhost:$PORT"

# Detect platform (Linux/Darwin/WSL/MinGW/MSYS/Cygwin)
UNAME=$(uname -s 2>/dev/null || echo "")
IS_DARWIN=0; IS_LINUX=0; IS_WINDOWS_SH=0
case "$UNAME" in
  Darwin) IS_DARWIN=1 ;;
  Linux) IS_LINUX=1 ;;
  MINGW*|MSYS*|CYGWIN*) IS_WINDOWS_SH=1 ;;
esac

# Helper: find a Python interpreter cross-platform
PYTHON_BIN=""
if command -v python3 >/dev/null 2>&1; then
  PYTHON_BIN="python3"
elif command -v python >/dev/null 2>&1; then
  PYTHON_BIN="python"
elif command -v py >/dev/null 2>&1; then
  PYTHON_BIN="py -3"
else
  echo "[start][error] Python not found. Please install Python 3.9+ and re-run."
  exit 1
fi

# Check if port is in use by attempting a TCP connect.
# This avoids false positives when previous sockets are in TIME_WAIT.
# We avoid auto-kill on Windows for safety/portability; prompt to change port instead.
if "$PYTHON_BIN" - "$PORT" <<'PY'
import socket, sys
port=int(sys.argv[1])
try:
    with socket.create_connection(("127.0.0.1", port), timeout=0.5):
        pass
except OSError:
    # Connection failed (likely ECONNREFUSED) -> no listener; port is free
    sys.exit(0)
else:
    # Connected -> listener present; port in use
    sys.exit(1)
PY
then
  : # free
else
  echo "[start] Port $PORT appears to be in use."
  if command -v lsof >/dev/null 2>&1 && [ $IS_WINDOWS_SH -eq 0 ]; then
    # POSIX-only best-effort: show PIDs and offer to kill.
    PIDS=$(lsof -ti tcp:$PORT -sTCP:LISTEN 2>/dev/null || true)
    if [ -n "${PIDS:-}" ]; then
      echo "[start] Listener PID(s): $PIDS"
      read -r -p "[start] Kill these process(es)? [y/N] " answer
      case "$answer" in
        y|Y|yes|YES)
          kill -TERM $PIDS 2>/dev/null || true
          sleep 1
          if lsof -ti tcp:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
            kill -KILL $PIDS 2>/dev/null || true
          fi
          ;;
        *)
          echo "[start] Choose a different port with \"PORT=xxxx ./start.sh\" or stop the process."
          exit 1
          ;;
      esac
    else
      echo "[start] Unable to resolve PIDs. Choose a different port via PORT=xxxx."
      exit 1
    fi
  else
    echo "[start] On this platform, auto-kill is disabled. Set a different port: PORT=xxxx ./start.sh"
    exit 1
  fi
fi

# Prefer ripgrep for performance; on Windows, try to install if missing (with confirmation)
if [ $IS_WINDOWS_SH -eq 1 ] && ! command -v rg >/dev/null 2>&1; then
  echo "[start] ripgrep (rg) not found. It's recommended for fast search."
  read -r -p "[start] Attempt to install rg now via winget/choco/scoop (if available)? [y/N] " doinst
  case "$doinst" in
    y|Y|yes|YES)
      if command -v winget >/dev/null 2>&1; then
        echo "[start] Installing rg via winget..."
        winget install --id BurntSushi.ripgrep -e --source winget || true
      elif command -v choco >/dev/null 2>&1; then
        echo "[start] Installing rg via chocolatey..."
        choco install -y ripgrep || true
      elif command -v scoop >/dev/null 2>&1; then
        echo "[start] Installing rg via scoop..."
        scoop install ripgrep || true
      else
        echo "[start] No Windows package manager detected (winget/choco/scoop). Please install rg manually: https://github.com/BurntSushi/ripgrep"
      fi
      ;;
    *) ;;
  esac
fi

# Launch server
exec $PYTHON_BIN -m server.main "$@"
