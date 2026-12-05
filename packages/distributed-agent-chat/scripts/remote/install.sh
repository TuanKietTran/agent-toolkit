#!/usr/bin/env bash
# Installs the `dac` command on a machine you want to drive remotely (Linux or macOS), from this checkout.
# The result is a self-contained copy, so editing the source does not disturb a running service.
set -euo pipefail
cd "$(dirname "$0")/../.."

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' 2>/dev/null ||
  { echo "Node 22 or newer is required." >&2; exit 1; }
if [ ! -d node_modules/esbuild ] || [ ! -d node_modules/@anthropic-ai/claude-agent-sdk ]; then
  npm ci --no-audit --no-fund
fi
node scripts/remote/build.mjs dac >/dev/null

app="${XDG_DATA_HOME:-$HOME/.local/share}/dac/app"
mkdir -p "$app" "$HOME/.local/bin"
cp dist/remote/dac/dac.mjs dist/remote/dac/pi-approval.ts "$app/"
chmod 755 "$app/dac.mjs"
ln -sf "$app/dac.mjs" "$HOME/.local/bin/dac"

echo "Installed $HOME/.local/bin/dac"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "Add $HOME/.local/bin to your PATH." ;; esac
echo "Next: dac rc --server https://agents.example.com (use your coordinator's address) --projects ~/Work"
