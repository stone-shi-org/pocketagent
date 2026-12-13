#!/usr/bin/env bash
# Install PocketAgent on macOS as a per-user LaunchAgent.
#
#   scripts/macos/pocketagent-launchagent.sh install [--keep-awake]
#   scripts/macos/pocketagent-launchagent.sh uninstall
#   scripts/macos/pocketagent-launchagent.sh restart | status | logs
#   scripts/macos/pocketagent-launchagent.sh render [--keep-awake]   # print the plist only
#   scripts/macos/pocketagent-launchagent.sh holder install | uninstall | restart | status | logs | render
#
# The optional second LaunchAgent (`com.pocketagent.holder`, PA-289) supervises
# `pa-holder` independently from `com.pocketagent.server` so restarting
# PocketAgent leaves held coding agents running. Stopping the server does NOT
# stop held agents; stop the holder too (`holder uninstall`) to stop everything.
#
# macOS TCC caveat: if anything TCC-sensitive is ever spawned under `pa-holder`,
# `pa-holder` becomes the responsible process rather than `node`. The Desktop
# MCP helper stays under `node`, never under the holder.
#
# Why a LaunchAgent in the `gui/<uid>` domain and not a LaunchDaemon:
#
# - A LaunchDaemon runs outside any login session. It cannot see the desktop
#   (no screenshots, no input, no Accessibility or Screen Recording permission
#   can ever be granted to it), and it runs as root or a service user whose
#   $HOME has none of the agents' logins (~/.claude, ~/.codex, ...), so every
#   agent would read as signed out and no history would be found.
# - A LaunchAgent runs as you, in your logged-in GUI (Aqua) session, with your
#   $HOME and keychain. That is what the agents need today, and what desktop
#   control will need later. `LimitLoadToSessionType=Aqua` pins it there.
#
# The cost: it runs only while you are logged in at the console. For an
# always-on Mac (a Mac mini in a closet), turn on automatic login, and pass
# --keep-awake (or set Energy settings) so idle sleep does not take the host
# offline.
#
# The supervisor contract (see README "Running it as a service"): the server
# exits 75 to restart itself after a drain, and a SIGTERM exits 0. KeepAlive is
# `true`, so launchd brings it back in both cases; `launchctl bootout` (what
# `uninstall` does) is the way to stop it for good. Never stop it with a
# pattern like `pkill -f dist/server.js`: that matches every PocketAgent this
# user runs, in every checkout.

set -euo pipefail

LABEL="${PA_LAUNCHAGENT_LABEL:-com.pocketagent.server}"
HOLDER_LABEL="${PA_HOLDER_LAUNCHAGENT_LABEL:-com.pocketagent.holder}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
REPO="${PA_REPO:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
PLIST="${PA_PLIST:-$HOME/Library/LaunchAgents/$LABEL.plist}"
HOLDER_PLIST="${PA_HOLDER_PLIST:-$HOME/Library/LaunchAgents/$HOLDER_LABEL.plist}"
LOG_DIR="${PA_LOG_DIR:-$HOME/Library/Logs/PocketAgent}"
LOG_FILE="$LOG_DIR/server.log"
HOLDER_LOG_FILE="$LOG_DIR/holder.log"
HOLDER_SOCKET="${PA_HOLDER_SOCKET:-$HOME/Library/Application Support/PocketAgent/holder.sock}"
DOMAIN="gui/$(id -u)"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
warn() { printf 'warning: %s\n' "$*" >&2; }
info() { printf '%s\n' "$*"; }

# sed rather than ${s//&/&amp;}: bash 5.2 reads `&` in a replacement as "the
# match", while macOS's /bin/bash 3.2 does not, so the parameter-expansion form
# escapes differently depending on which bash runs this.
xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

# The PATH a login shell would have. launchd hands an agent a bare
# /usr/bin:/bin:/usr/sbin:/sbin, which has no Homebrew node, git or tmux, and
# no ~/.local/bin where `claude` installs. The server re-applies its own agent
# search order on top (agents/registry.ts), so this only has to be the user's
# ordinary PATH.
login_path() {
  if [[ -n "${PA_PATH:-}" ]]; then printf '%s' "$PA_PATH"; return; fi
  local shell=${SHELL:-/bin/zsh} p
  p=$("$shell" -lc 'printf %s "$PATH"' 2>/dev/null || true)
  [[ -n "$p" ]] || p="/usr/bin:/bin:/usr/sbin:/sbin"
  local d
  for d in "$HOME/.local/bin" /usr/local/bin /opt/homebrew/bin; do
    case ":$p:" in *":$d:"*) ;; *) p="$d:$p" ;; esac
  done
  printf '%s' "$p"
}

find_node() {
  if [[ -n "${PA_NODE:-}" ]]; then printf '%s' "$PA_NODE"; return; fi
  PATH="$(login_path)" command -v node || true
}

# Reads KEY from the checkout's .env (the file the server itself loads).
env_value() {
  local key=$1 file="$REPO/.env"
  [[ -f "$file" ]] || return 0
  # `|| true`: a key that is absent is not an error. Under `set -e -o pipefail`
  # grep's exit 1 would otherwise abort the caller's `x=$(env_value KEY)` with
  # no message at all (which is how `install` once exited silently).
  { grep -E "^[[:space:]]*${key}=" "$file" || true; } | tail -n 1 | sed -E "s/^[[:space:]]*${key}=//; s/^['\"]//; s/['\"][[:space:]]*\$//"
}

render() {
  local keep_awake=$1 node path shell lang
  node=$(find_node)
  [[ -n "$node" ]] || die "node not found on your login-shell PATH. Install Node 22+ (e.g. brew install node@22) or set PA_NODE."
  path=$(login_path)
  shell=${PA_SHELL:-${SHELL:-/bin/zsh}}
  lang=${LANG:-en_US.UTF-8}

  # PA-279: Always launch `node` directly as the launchd job (never wrap `node`
  # in `/usr/bin/caffeinate`). macOS TCC attributes Screen Recording and
  # Accessibility grants to the responsible process launchd starts; wrapping in
  # `caffeinate` would make `/usr/bin/caffeinate` the responsible process instead
  # of `node`. With `--keep-awake`, setting `POCKETAGENT_KEEP_AWAKE=1` tells
  # `server.js` to spawn `/usr/bin/caffeinate -i -w <node pid>` as a child,
  # keeping `node` as the responsible process and releasing the assertion on exit.
  local keep_awake_env=""
  if [[ "$keep_awake" == 1 ]]; then
    keep_awake_env="
    <key>POCKETAGENT_KEEP_AWAKE</key>
    <string>1</string>"
  fi

  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Generated by scripts/macos/pocketagent-launchagent.sh. Re-run "install" after
     moving the checkout or changing Node; edit .env for server settings. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$(xml_escape "$LABEL")</string>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "$REPO")</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$node")</string>
    <string>apps/server/dist/server.js</string>
  </array>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$LOG_FILE")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$LOG_FILE")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NODE_ENV</key>
    <string>production</string>
    <key>PATH</key>
    <string>$(xml_escape "$path")</string>
    <key>SHELL</key>
    <string>$(xml_escape "$shell")</string>
    <key>LANG</key>
    <string>$(xml_escape "$lang")</string>${keep_awake_env}
  </dict>
</dict>
</plist>
EOF
}

require_macos() {
  [[ "$(uname -s)" == "Darwin" ]] || die "this script is for macOS. On Linux use the systemd unit in the README."
}

loaded() { launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; }

preflight() {
  # The gui/<uid> domain exists only while this user is logged in at the
  # console (or via Screen Sharing). Over plain SSH with nobody logged in there
  # is nowhere to load a LaunchAgent.
  launchctl print "$DOMAIN" >/dev/null 2>&1 ||
    die "no GUI login session for $(id -un). Log in on the Mac once (or enable automatic login), then re-run."

  [[ -f "$REPO/apps/server/dist/server.js" ]] ||
    die "$REPO/apps/server/dist/server.js not found. Run: pnpm install && pnpm build"
  [[ -f "$REPO/.env" ]] ||
    die "$REPO/.env not found. Run: pnpm generate-token (then set POCKETAGENT_WORKSPACE_ROOTS)"
  [[ -n "$(env_value POCKETAGENT_AUTH_TOKEN)" ]] ||
    die "POCKETAGENT_AUTH_TOKEN is not set in $REPO/.env. Run: pnpm generate-token"

  local node major
  node=$(find_node)
  [[ -n "$node" ]] || die "node not found on your login-shell PATH. Install Node 22+ or set PA_NODE."
  major=$("$node" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
  (( major >= 22 )) || die "$node is Node $major; PocketAgent needs Node 22 or later."
  case "$node" in
    */.nvm/*|*/.fnm/*|*/.volta/*)
      warn "node resolves to a version-manager path ($node). Switching versions will break the agent; re-run install afterwards." ;;
  esac

  local host
  host=$(env_value HOST)
  case "${host:-127.0.0.1}" in
    127.0.0.1|localhost|::1)
      warn "HOST is loopback, so a Hub on another machine cannot reach this Mac. Set HOST to this Mac's Tailscale or LAN address in .env (see README \"Adding a Mac to a Hub\")." ;;
  esac
}

cmd_install() {
  require_macos
  local keep_awake=$1
  preflight
  mkdir -p "$(dirname "$PLIST")" "$LOG_DIR"
  local tmp
  tmp=$(mktemp "${TMPDIR:-/tmp}/pocketagent-plist.XXXXXX")
  render "$keep_awake" >"$tmp"
  plutil -lint "$tmp" >/dev/null || { rm -f "$tmp"; die "generated plist failed plutil -lint"; }
  if loaded; then
    info "Stopping the running $LABEL..."
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  fi
  mv "$tmp" "$PLIST"
  chmod 644 "$PLIST"
  launchctl enable "$DOMAIN/$LABEL" 2>/dev/null || true
  launchctl bootstrap "$DOMAIN" "$PLIST"
  info "Installed $PLIST"
  info "Logs: $LOG_FILE"
  info "Check it with: $0 status"
}

cmd_uninstall() {
  require_macos
  if loaded; then launchctl bootout "$DOMAIN/$LABEL" || true; fi
  rm -f "$PLIST"
  info "Removed $LABEL. Logs are left in $LOG_DIR."
}

cmd_restart() {
  require_macos
  loaded || die "$LABEL is not loaded. Run: $0 install"
  launchctl kickstart -k "$DOMAIN/$LABEL"
  info "Restarted $LABEL."
}

cmd_status() {
  require_macos
  if ! loaded; then info "$LABEL: not loaded"; exit 1; fi
  launchctl print "$DOMAIN/$LABEL" | grep -E '^\s*(state|pid|last exit code|runs) =' || true
  local host port
  host=$(env_value HOST); host=${host:-127.0.0.1}
  port=$(env_value PORT); port=${port:-8787}
  [[ "$host" == "0.0.0.0" || "$host" == "::" ]] && host=127.0.0.1
  [[ "$host" == *:* ]] && host="[$host]"
  if curl -fsS --max-time 3 "http://$host:$port/health"; then echo; else warn "http://$host:$port/health did not answer"; fi
}

cmd_logs() { exec tail -n 200 -F "$LOG_FILE"; }

find_holder_bin() {
  if [[ -n "${PA_HOLDER_BIN:-}" ]]; then printf '%s' "$PA_HOLDER_BIN"; return; fi
  local candidate
  for candidate in "$HOME/.local/bin/pa-holder" "$REPO/holder/target/release/pa-holder"; do
    if [[ -x "$candidate" ]]; then printf '%s' "$candidate"; return; fi
  done
  PATH="$(login_path)" command -v pa-holder || true
}

holder_loaded() { launchctl print "$DOMAIN/$HOLDER_LABEL" >/dev/null 2>&1; }

render_holder() {
  local holder_bin path shell lang
  holder_bin=$(find_holder_bin)
  [[ -n "$holder_bin" ]] || die "pa-holder binary not found. Run: pnpm holder:install (or set PA_HOLDER_BIN)."
  path=$(login_path)
  shell=${PA_SHELL:-${SHELL:-/bin/zsh}}
  lang=${LANG:-en_US.UTF-8}

  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Generated by scripts/macos/pocketagent-launchagent.sh holder install (PA-289).
     Kept independent of com.pocketagent.server so restarting PocketAgent leaves held agents running.
     TCC caveat: any TCC-sensitive process spawned under pa-holder inherits pa-holder as its
     responsible process. The Desktop MCP helper remains under node, not the holder. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$(xml_escape "$HOLDER_LABEL")</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$holder_bin")</string>
    <string>--socket</string>
    <string>$(xml_escape "$HOLDER_SOCKET")</string>
    <string>--buffer-bytes</string>
    <string>${PA_HOLDER_BUFFER_BYTES:-8388608}</string>
    <string>--exit-retention-secs</string>
    <string>${PA_HOLDER_EXIT_RETENTION_SECS:-86400}</string>
    <string>--max-processes</string>
    <string>${PA_HOLDER_MAX_PROCESSES:-64}</string>
    <string>--log-level</string>
    <string>${PA_HOLDER_LOG_LEVEL:-info}</string>
  </array>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$HOLDER_LOG_FILE")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$HOLDER_LOG_FILE")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml_escape "$path")</string>
    <key>SHELL</key>
    <string>$(xml_escape "$shell")</string>
    <key>LANG</key>
    <string>$(xml_escape "$lang")</string>
  </dict>
</dict>
</plist>
EOF
}

cmd_holder_install() {
  require_macos
  launchctl print "$DOMAIN" >/dev/null 2>&1 ||
    die "no GUI login session for $(id -un). Log in on the Mac once (or enable automatic login), then re-run."
  local holder_bin
  holder_bin=$(find_holder_bin)
  [[ -n "$holder_bin" && -x "$holder_bin" ]] ||
    die "pa-holder binary not found or not executable. Run: pnpm holder:install"
  mkdir -p "$(dirname "$HOLDER_PLIST")" "$LOG_DIR"
  local tmp
  tmp=$(mktemp "${TMPDIR:-/tmp}/pocketagent-holder-plist.XXXXXX")
  render_holder >"$tmp"
  plutil -lint "$tmp" >/dev/null || { rm -f "$tmp"; die "generated holder plist failed plutil -lint"; }
  if holder_loaded; then
    info "Stopping the running $HOLDER_LABEL..."
    launchctl bootout "$DOMAIN/$HOLDER_LABEL" 2>/dev/null || true
  fi
  mv "$tmp" "$HOLDER_PLIST"
  chmod 644 "$HOLDER_PLIST"
  launchctl enable "$DOMAIN/$HOLDER_LABEL" 2>/dev/null || true
  launchctl bootstrap "$DOMAIN" "$HOLDER_PLIST"
  info "Installed $HOLDER_PLIST"
  info "Socket: $HOLDER_SOCKET"
  info "Logs: $HOLDER_LOG_FILE"
  info "Note: stopping $LABEL does NOT stop held agents; run '$0 holder uninstall' to stop the holder too."
}

cmd_holder_uninstall() {
  require_macos
  if holder_loaded; then launchctl bootout "$DOMAIN/$HOLDER_LABEL" || true; fi
  rm -f "$HOLDER_PLIST"
  info "Removed $HOLDER_LABEL. Logs are left in $LOG_DIR."
}

cmd_holder_restart() {
  require_macos
  holder_loaded || die "$HOLDER_LABEL is not loaded. Run: $0 holder install"
  launchctl kickstart -k "$DOMAIN/$HOLDER_LABEL"
  info "Restarted $HOLDER_LABEL (held child processes were terminated)."
}

cmd_holder_status() {
  require_macos
  if ! holder_loaded; then info "$HOLDER_LABEL: not loaded"; exit 1; fi
  launchctl print "$DOMAIN/$HOLDER_LABEL" | grep -E '^\s*(state|pid|last exit code|runs) =' || true
  if [[ -S "$HOLDER_SOCKET" ]]; then
    info "Socket present: $HOLDER_SOCKET"
  else
    warn "Socket not found at $HOLDER_SOCKET"
  fi
}

cmd_holder_logs() { exec tail -n 200 -F "$HOLDER_LOG_FILE"; }

main() {
  local cmd=${1:-}; shift || true
  if [[ "$cmd" == "holder" ]]; then
    local subcmd=${1:-}; shift || true
    case "$subcmd" in
      install) cmd_holder_install ;;
      uninstall) cmd_holder_uninstall ;;
      restart) cmd_holder_restart ;;
      status) cmd_holder_status ;;
      logs) cmd_holder_logs ;;
      render) render_holder ;;
      *) echo "Usage: $0 holder install | uninstall | restart | status | logs | render" >&2; exit 2 ;;
    esac
    return
  fi
  local keep_awake=0 arg
  for arg in "$@"; do
    case "$arg" in
      --keep-awake) keep_awake=1 ;;
      *) die "unknown option: $arg" ;;
    esac
  done
  case "$cmd" in
    install) cmd_install "$keep_awake" ;;
    uninstall) cmd_uninstall ;;
    restart) cmd_restart ;;
    status)
      cmd_status
      if [[ -f "$HOLDER_PLIST" ]] || holder_loaded; then
        echo
        info "--- Session Holder ($HOLDER_LABEL) ---"
        cmd_holder_status || true
      fi
      ;;
    logs) cmd_logs ;;
    render) render "$keep_awake" ;;
    *) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
  esac
}

[[ "${PA_LAUNCHAGENT_SOURCE_ONLY:-}" == 1 ]] || main "$@"
