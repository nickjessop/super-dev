#!/usr/bin/env bash
# Installer for Super Dev (CLI + Agent Skills + optional Lean MCP server).
# Works both from a local clone (`./install.sh`) and via:
#   curl -fsSL https://raw.githubusercontent.com/nickjessop/super-dev/main/install.sh | bash
# Pass flags like `--all`, `--no-skills`, or `--skills spec-plan,code-review`:
#   curl -fsSL https://raw.githubusercontent.com/nickjessop/super-dev/main/install.sh | bash -s -- --all
set -euo pipefail

REPO_URL="${SUPER_DEV_REPO_URL:-https://github.com/nickjessop/super-dev.git}"
DEFAULT_INSTALL_DIR="${SUPER_DEV_INSTALL_DIR:-$HOME/.super-dev/src}"

# Ensure common Node/Homebrew/local bin locations are on PATH
for p in "$HOME/.local/node/bin" "$HOME/.local/bin" /opt/homebrew/bin /usr/local/bin; do
  [ -d "$p" ] && case ":$PATH:" in *":$p:"*) ;; *) PATH="$p:$PATH" ;; esac
done
export PATH

# Source nvm / fnm / volta if present
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" --no-use 2>/dev/null || true
[ -s "$NVM_DIR/nvm.sh" ] && nvm use default --silent >/dev/null 2>&1 || true
if command -v fnm >/dev/null 2>&1; then
  eval "$(fnm env)" 2>/dev/null || true
elif [ -d "$HOME/.local/share/fnm" ]; then
  export PATH="$HOME/.local/share/fnm:$PATH"
  eval "$(fnm env)" 2>/dev/null || true
fi
[ -d "$HOME/.volta/bin" ] && export PATH="$HOME/.volta/bin:$PATH"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js is required (v20+ recommended) but was not found on PATH." >&2
  exit 1
fi

# Detect whether we are running inside a local super-dev checkout or via curl | bash
INSTALL_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [ -f "$SCRIPT_DIR/cli.sh" ] && [ -f "$SCRIPT_DIR/package.json" ]; then
    INSTALL_DIR="$SCRIPT_DIR"
  fi
fi

if [ -z "$INSTALL_DIR" ]; then
  if ! command -v git >/dev/null 2>&1; then
    echo "Error: git is required to clone super-dev." >&2
    exit 1
  fi
  INSTALL_DIR="$DEFAULT_INSTALL_DIR"
  if [ -d "$INSTALL_DIR/.git" ]; then
    echo "Updating existing checkout at $INSTALL_DIR..."
    git -C "$INSTALL_DIR" pull --ff-only
  else
    echo "Cloning super-dev into $INSTALL_DIR..."
    mkdir -p "$(dirname "$INSTALL_DIR")"
    git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
  fi
fi

echo "Building super-dev in $INSTALL_DIR..."
(cd "$INSTALL_DIR" && npm install --no-audit --no-fund)

echo ""
# When piped (`curl ... | bash`) in an interactive terminal with no explicit flags,
# reattach stdin to /dev/tty so the interactive skill picker works seamlessly.
if [ "$#" -eq 0 ] && [ -t 1 ] && [ ! -t 0 ] && [ -r /dev/tty ]; then
  node "$INSTALL_DIR/dist/cli.js" install < /dev/tty
else
  node "$INSTALL_DIR/dist/cli.js" install "$@"
fi

cat <<EOF

Next steps:
  super-dev --help        # Explore CLI commands
  super-dev install       # Reconfigure selected skills anytime
  super-dev update        # Pull latest, rebuild, and re-sync selected skills
  super-dev uninstall     # Remove CLI and skill symlinks

Optional — Lean MCP server (only needed for arch_view & voice_mode):
  Claude Code:  claude mcp add super-dev -- "$INSTALL_DIR/run.sh"
  Zed:          add "$INSTALL_DIR/run.sh" under context_servers in settings.json
EOF
