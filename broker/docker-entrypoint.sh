#!/bin/sh
set -eu

if ! node --input-type=module -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 13)) process.exit(1)'; then
  echo "Node.js >=22.13 is required" >&2
  exit 78
fi

if ! node --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; if (typeof DatabaseSync !== "function") process.exit(1)'; then
  echo "node:sqlite DatabaseSync is required" >&2
  exit 78
fi

CONFIG_PATH=/app/broker/config.yaml
HAS_CONFIG_ARG=0
EXPECT_CONFIG_PATH=0
for arg in "$@"; do
  if [ "$EXPECT_CONFIG_PATH" -eq 1 ]; then
    CONFIG_PATH=$arg
    HAS_CONFIG_ARG=1
    EXPECT_CONFIG_PATH=0
    break
  fi
  if [ "$arg" = "--config" ]; then
    EXPECT_CONFIG_PATH=1
  fi
done
if [ "$EXPECT_CONFIG_PATH" -eq 1 ]; then
  echo "--config requires a path" >&2
  exit 78
fi

if [ "$HAS_CONFIG_ARG" -eq 0 ] && [ -f /app/config.yaml ]; then
  if [ ! -f "$CONFIG_PATH" ] || grep -q CHANGE_ME_RUN_SETUP_INIT "$CONFIG_PATH"; then
    CONFIG_PATH=/app/config.yaml
  fi
fi
if [ ! -f "$CONFIG_PATH" ]; then
  echo "broker config not found: $CONFIG_PATH" >&2
  exit 78
fi
# Preserve the pre-relayout /app/config.yaml plus /app/data mount used by old Compose files.
if [ "$CONFIG_PATH" = /app/config.yaml ] &&
    [ -d /app/data ] && [ ! -e /app/broker/data ]; then
  ln -s /app/data /app/broker/data
fi

# BSD sed requires an explicit empty suffix; GNU and BusyBox sed do not.
sed_in_place() {
  case "$(uname -s)" in
    Darwin) sed -i '' "$@" ;;
    *) sed -i "$@" ;;
  esac
}

if [ -n "${RELAY_HOST:-}" ]; then
  case "$RELAY_HOST" in
    *[!A-Za-z0-9:._-]*)
      echo "RELAY_HOST contains unsupported characters" >&2
      exit 78
      ;;
  esac
  escaped_host=$(printf '%s' "$RELAY_HOST" | sed 's/[&/\\]/\\&/g')
  sed_in_place "s/^  host: .*/  host: $escaped_host/" "$CONFIG_PATH"
fi

if grep -q CHANGE_ME_RUN_SETUP_INIT "$CONFIG_PATH"; then
  if [ -z "${RELAY_SECRET:-}" ]; then
    echo "RELAY_SECRET is required when config.yaml still contains the setup placeholder" >&2
    exit 78
  fi
  if [ "$RELAY_SECRET" = CHANGE_ME_RUN_SETUP_INIT ]; then
    echo "RELAY_SECRET must not be the setup placeholder" >&2
    exit 78
  fi
  case "$RELAY_SECRET" in
    *[![:print:]]*|*#*|*\"*|*\'*|*\[*|*\]*|[[:space:]]*|*[[:space:]])
      echo "RELAY_SECRET contains unsupported YAML scalar characters" >&2
      exit 78
      ;;
  esac
  # Escape sed metacharacters after validating the value is a single-line YAML scalar.
  escaped=$(printf '%s' "$RELAY_SECRET" | sed 's/[&/\]/\\&/g')
  sed_in_place "s/CHANGE_ME_RUN_SETUP_INIT/$escaped/" "$CONFIG_PATH"
fi

if [ "$HAS_CONFIG_ARG" -eq 0 ]; then
  set -- --config "$CONFIG_PATH" "$@"
fi

exec node /app/broker/src/index.js "$@"
