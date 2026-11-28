#!/usr/bin/env bash
# Build the meme plugin and install it into LearnHarness (macOS).
# Usage: ./plugin-sync.sh [--force] [--restart]
#   --force    replace an existing installation
#   --restart  quit LearnHarness gracefully and start it again, so the new code loads
set -euo pipefail

cd "$(dirname "$0")"

# The plugin id from manifest.json: the folder install:local writes to.
plugin_id="$(node -p 'require("./manifest.json").id')"
plugins_dir="$HOME/Library/Application Support/LearnHarness/data/plugins"
path="$plugins_dir/$plugin_id"
app="${LEARNHARNESS_APP:-/Applications/LearnHarness.app}"

force=false
restart=false
for arg in "$@"; do
  case "$arg" in
    --force) force=true ;;
    --restart) restart=true ;;
    *)
      echo "Unknown argument: $arg"
      echo "Usage: $0 [--force] [--restart]"
      exit 1
      ;;
  esac
done

echo "Preparing installation: $plugin_id"

if [[ -e "$path" ]]; then
  if [[ "$force" == true ]]; then
    echo "Removing existing installation: $path"
    rm -rf -- "$path"
  else
    echo "Error: $path already exists. Use --force to overwrite."
    exit 1
  fi
fi

echo "Installing dependencies..."
npm ci

echo "Building $plugin_id..."
npm run build

echo "Installing $plugin_id to $path..."
mkdir -p "$plugins_dir"
npm run install:local -- "$plugins_dir"

echo "$plugin_id installed successfully!"

[[ "$restart" == true ]] || exit 0

# Restart: graceful quit only (never force-kill), wait up to 30 s, then start again.
if [[ ! -e "$app" ]]; then
  echo "LearnHarness was not found at $app. Set LEARNHARNESS_APP and run again."
  exit 1
fi

if pgrep -x LearnHarness >/dev/null; then
  echo "Quitting LearnHarness..."
  osascript -e 'tell application "LearnHarness" to quit' >/dev/null || true
  for _ in $(seq 60); do
    pgrep -x LearnHarness >/dev/null || break
    sleep 0.5
  done
  if pgrep -x LearnHarness >/dev/null; then
    echo "LearnHarness did not quit within 30 seconds. Nothing was force-closed; close it yourself and start it again."
    exit 1
  fi
fi

echo "Starting LearnHarness..."
open -a "$app"
echo "LearnHarness started with the new $plugin_id code."
