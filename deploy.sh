#!/usr/bin/env bash
# Deploys the PocketAgent server from this checkout: pull, install, build,
# restart, verify — as one atomic step so a build is never left running against
# a stale index.html.
#
#   ./deploy.sh             # pull, install, build, restart/install service, verify
#   ./deploy.sh --no-pull   # deploy what is already checked out
#
# Works on Linux (systemd user unit `pocketagent`, override via PA_SYSTEMD_UNIT)
# and macOS (LaunchAgent `com.pocketagent.server`, managed via
# scripts/macos/pocketagent-launchagent.sh). On Windows use deploy.ps1.
#
# Why this exists: the server reads index.html once at boot (apps/server/src/app.ts)
# and never again, so a rebuild without an immediate restart serves stale asset
# hashes (404 -> SPA fallback -> "Expected a JavaScript module, got text/html").
# `set -euo pipefail` aborts before touching the running service if any build
# step fails, and the post-restart check confirms /health and the served JS
# asset hash against apps/web/dist/index.html.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }

env_value() {
  local key=$1 file="${PA_ENV_FILE:-$REPO_ROOT/.env}"
  [[ -f "$file" ]] || return 0
  { grep -E "^[[:space:]]*${key}[[:space:]]*=" "$file" || true; } \
    | tail -n 1 \
    | tr -d '\r' \
    | sed -E "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//; s/[[:space:]]*\$//; s/^['\"]//; s/['\"]\$//"
}

resolve_base_url() {
  local host port
  host=$(env_value HOST); host=${host:-127.0.0.1}
  port=$(env_value PORT); port=${port:-8787}
  [[ "$host" == "0.0.0.0" || "$host" == "::" ]] && host=127.0.0.1
  [[ "$host" == *:* && "$host" != \[*\] ]] && host="[$host]"
  printf 'http://%s:%s' "$host" "$port"
}

add_path_if_missing() {
  local dir=$1
  if [ -d "$dir" ]; then
    case ":$PATH:" in
      *":$dir:"*) ;;
      *) PATH="$PATH:$dir" ;;
    esac
  fi
}

main() {
  local pull=1 arg
  for arg in "$@"; do
    case "$arg" in
      --no-pull) pull=0 ;;
      -h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
      *) echo "unknown option: $arg" >&2; exit 2 ;;
    esac
  done

  cd "$REPO_ROOT"

  add_path_if_missing "$HOME/.local/bin"
  add_path_if_missing "$HOME/.local/share/pnpm"
  add_path_if_missing "/opt/homebrew/bin"
  add_path_if_missing "/usr/local/bin"
  export PATH

  local os
  os="$(uname -s)"
  case "$os" in
    Darwin)
      local launchagent="$REPO_ROOT/scripts/macos/pocketagent-launchagent.sh"
      PA_LAUNCHAGENT_SOURCE_ONLY=1 source "$launchagent"
      require_macos
      svc_label() { printf '%s' "$LABEL"; }
      svc_restart_or_install() {
        if loaded; then
          "$launchagent" restart
        elif [ -f "$PLIST" ]; then
          launchctl print "$DOMAIN" >/dev/null 2>&1 ||
            die "no GUI login session for $(id -un). Log in on the Mac once (or enable automatic login), then re-run."
          launchctl enable "$DOMAIN/$LABEL" 2>/dev/null || true
          launchctl bootstrap "$DOMAIN" "$PLIST"
        else
          "$launchagent" install
        fi
      }
      svc_status() { "$launchagent" status; }
      svc_logs_hint() { echo "Check logs with: $launchagent logs"; }
      ;;
    Linux)
      if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then
        export XDG_RUNTIME_DIR="/run/user/$(id -u)"
      fi
      if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -S "${XDG_RUNTIME_DIR:-}/bus" ]; then
        export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
      fi
      local unit="${PA_SYSTEMD_UNIT:-pocketagent}"
      svc_label() { printf '%s.service' "$unit"; }
      svc_restart_or_install() {
        if ! systemctl --user cat "$unit" >/dev/null 2>&1 && [ ! -f "$HOME/.config/systemd/user/$unit.service" ]; then
          die "systemd user unit '$unit.service' is not installed. Create ~/.config/systemd/user/$unit.service (see README.md \"Running it as a service\"), then re-run."
        fi
        systemctl --user restart "$unit"
      }
      svc_status() {
        systemctl --user status "$unit" --no-pager | awk 'NR<=5 {print}'
      }
      svc_logs_hint() {
        echo "Check status/logs with: systemctl --user status $unit && journalctl --user -u $unit -n 100 --no-pager"
      }
      ;;
    MINGW*|MSYS*|CYGWIN*)
      die "Use deploy.ps1 on Windows: pwsh -NoProfile -File .\\deploy.ps1"
      ;;
    *)
      die "Unsupported OS: $os"
      ;;
  esac

  if [ "$pull" = 1 ]; then
    echo "==> git pull"
    git pull --ff-only
  fi

  echo "==> pnpm install"
  pnpm install

  echo "==> pnpm build"
  pnpm build

  echo "==> restart $(svc_label)"
  svc_restart_or_install

  local base_url web_dist
  base_url=$(resolve_base_url)
  web_dist=$(env_value POCKETAGENT_WEB_DIST)
  web_dist=${web_dist:-apps/web/dist}
  web_dist=${web_dist%/}

  echo "==> waiting for the service to come back up ($base_url)"
  local ready=0
  for _ in $(seq 1 30); do
    if curl --noproxy '*' -fsS --max-time 2 -o /dev/null "$base_url/health"; then
      ready=1
      break
    fi
    sleep 1
  done

  if [ "$ready" != 1 ]; then
    echo "FAILED: $base_url/health did not answer within 30s." >&2
    svc_logs_hint >&2
    exit 1
  fi

  echo "==> verifying served index.html matches the assets on disk"
  local expected_js served_js asset_file
  expected_js=$(grep -o '/assets/index-[^"]*\.js' "$web_dist/index.html" | head -n 1 || true)
  served_js=$(curl --noproxy '*' -fsS --max-time 3 "$base_url/" | grep -o '/assets/index-[^"]*\.js' | head -n 1 || true)
  if [ -z "$served_js" ]; then
    echo "FAILED: could not fetch index.html from $base_url/" >&2
    svc_logs_hint >&2
    exit 1
  fi

  asset_file="${web_dist}${served_js}"
  if [ ! -f "$asset_file" ]; then
    echo "FAILED: server is serving $served_js but $asset_file does not exist on disk." >&2
    echo "The restart did not pick up the new build. Retry after checking the service." >&2
    svc_logs_hint >&2
    exit 1
  fi

  if [ -n "$expected_js" ] && [ "$served_js" != "$expected_js" ]; then
    echo "FAILED: server is serving $served_js but $web_dist/index.html expects $expected_js." >&2
    echo "The restart did not pick up the new build. Retry after checking the service." >&2
    svc_logs_hint >&2
    exit 1
  fi

  echo "==> OK: deployed and serving $served_js"
  svc_status
}

[[ "${PA_DEPLOY_SOURCE_ONLY:-}" == 1 ]] || main "$@"
