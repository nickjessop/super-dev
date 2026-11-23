#!/bin/bash
# Wrapper to launch super-dev with the correct node version.
# Works regardless of nvm/fnm/volta setup, even when launched from a GUI app.
# NOTE: stdout is the MCP JSON-RPC channel. Anything else must go to stderr.
DIR="$(cd "$(dirname "$0")" && pwd)"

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

# Volta manages PATH automatically via ~/.volta/bin, just ensure it's there
[ -d "$HOME/.volta/bin" ] && export PATH="$HOME/.volta/bin:$PATH"

if ! command -v node >/dev/null 2>&1; then
  echo "[super-dev] node not found on PATH ($PATH)" >&2
  exit 1
fi

# Fresh clone: install deps and build before first launch
if [ ! -d "$DIR/node_modules" ]; then
  echo "[super-dev] node_modules/ missing, running npm ci (also builds via prepare)..." >&2
  (cd "$DIR" && npm ci --no-audit --no-fund 1>&2) || {
    echo "[super-dev] npm ci failed" >&2
    exit 1
  }
fi
if [ ! -f "$DIR/dist/index.js" ]; then
  echo "[super-dev] dist/ missing, running npm run build..." >&2
  (cd "$DIR" && npm run build 1>&2) || {
    echo "[super-dev] build failed" >&2
    exit 1
  }
fi

exec node "$DIR/dist/index.js"
