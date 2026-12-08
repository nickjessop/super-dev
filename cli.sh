#!/bin/bash
# Node-version-independent launcher for the super-dev CLI.
# Safe to symlink from ~/.local/bin/super-dev even across nvm/fnm/volta switches
# or GUI-launched agents with minimal PATH.
# NOTE: All bootstrap chatter goes to stderr so stdout stays clean (especially for --json).

SOURCE="$0"
while [ -L "$SOURCE" ]; do
  TARGET="$(readlink "$SOURCE")"
  case "$TARGET" in
    /*) SOURCE="$TARGET" ;;
    *) SOURCE="$(dirname "$SOURCE")/$TARGET" ;;
  esac
done
DIR="$(cd "$(dirname "$SOURCE")" && pwd)"

# Common install locations that GUI-launched apps don't have on PATH
for p in "$HOME/.local/node/bin" "$HOME/.local/bin" /opt/homebrew/bin /usr/local/bin; do
  [ -d "$p" ] && case ":$PATH:" in *":$p:"*) ;; *) PATH="$p:$PATH" ;; esac
done
export PATH

# Source nvm if available
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" --no-use 2>/dev/null
[ -s "$NVM_DIR/nvm.sh" ] && nvm use default --silent >/dev/null 2>&1

# Source fnm if available
if command -v fnm >/dev/null 2>&1; then
  eval "$(fnm env)" 2>/dev/null
elif [ -d "$HOME/.local/share/fnm" ]; then
  export PATH="$HOME/.local/share/fnm:$PATH"
  eval "$(fnm env)" 2>/dev/null
fi

# Volta manages PATH automatically via ~/.volta/bin
[ -d "$HOME/.volta/bin" ] && export PATH="$HOME/.volta/bin:$PATH"

if ! command -v node >/dev/null 2>&1; then
  echo "[super-dev] node not found on PATH ($PATH)" >&2
  exit 1
fi

# Fresh clone: install deps and build before first launch
if [ ! -d "$DIR/node_modules" ]; then
  echo "[super-dev] node_modules/ missing, running npm ci..." >&2
  (cd "$DIR" && npm ci --no-audit --no-fund 1>&2) || {
    echo "[super-dev] npm ci failed" >&2
    exit 1
  }
fi
if [ ! -f "$DIR/dist/cli.js" ]; then
  echo "[super-dev] dist/cli.js missing, running npm run build..." >&2
  (cd "$DIR" && npm run build 1>&2) || {
    echo "[super-dev] build failed" >&2
    exit 1
  }
fi

exec node "$DIR/dist/cli.js" "$@"
