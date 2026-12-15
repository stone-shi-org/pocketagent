#!/usr/bin/env bash
# Rebuilds pa-holder from this checkout and swaps it in, without killing the
# coding agents it is holding.
#
#   ./deploy-holder.sh                  # pull, build, self-test, install, upgrade
#   ./deploy-holder.sh --no-pull        # build what is already checked out
#   ./deploy-holder.sh --force-restart  # allow a plain restart even with live agents
#
# How the swap happens, in order of preference:
#   1. Holder not installed/running yet -> install the unit and start it.
#   2. Holder idle (0 live processes)  -> restart the service.
#   3. Holder busy                     -> in-place upgrade over the socket
#      (`{"op":"upgrade"}`, PA-292): same PID, children and their pipes survive.
#   4. In-place upgrade refused/failed -> abort, unless --force-restart, because
#      a restart kills every held agent.
# Works on Linux (systemd user unit `pocketagent-holder`) and macOS (LaunchAgent
# `com.pocketagent.holder`, managed by scripts/macos/pocketagent-launchagent.sh).
# `set -e` means a failed build or self-test aborts before the running holder
# is touched. The new binary replaces ~/.local/bin/pa-holder by rename, so the
# running image's inode is never written to.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

PULL=1
FORCE_RESTART=0
for arg in "$@"; do
  case "$arg" in
    --no-pull) PULL=0 ;;
    --force-restart) FORCE_RESTART=1 ;;
    -h|--help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

add_path_if_missing() {
  local dir=$1
  if [ -d "$dir" ]; then
    case ":$PATH:" in
      *":$dir:"*) ;;
      *) PATH="$PATH:$dir" ;;
    esac
  fi
}

env_value() {
  local key=$1 file=".env"
  [[ -f "$file" ]] || return 0
  { grep -E "^[[:space:]]*${key}[[:space:]]*=" "$file" || true; } \
    | tail -n 1 \
    | tr -d '\r' \
    | sed -E "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//; s/[[:space:]]*\$//; s/^['\"]//; s/['\"]\$//"
}

add_path_if_missing "$HOME/.local/bin"
add_path_if_missing "/opt/homebrew/bin"
add_path_if_missing "/usr/local/bin"
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"
export PATH

BIN_DIR="$HOME/.local/bin"
INSTALLED="$BIN_DIR/pa-holder"
BUILT="holder/target/release/pa-holder"
ENV_SOCKET=$(env_value POCKETAGENT_HOLDER_SOCKET)

case "$(uname -s)" in
  Darwin)
    UNIT=com.pocketagent.holder
    SOCKET="${PA_HOLDER_SOCKET:-${ENV_SOCKET:-$HOME/Library/Application Support/PocketAgent/holder.sock}}"
    LA=scripts/macos/pocketagent-launchagent.sh
    svc_installed() { [ -f "$HOME/Library/LaunchAgents/$UNIT.plist" ]; }
    svc_active()    { launchctl print "gui/$(id -u)/$UNIT" 2>/dev/null | grep -q 'state = running'; }
    svc_start()     { PA_HOLDER_SOCKET="$SOCKET" "$LA" holder install >/dev/null; }
    svc_restart()   { "$LA" holder restart >/dev/null; }
    svc_first_install() { node scripts/holder-install.mjs --from-local "$INSTALLED" --socket "$SOCKET" >/dev/null; }
    ;;
  Linux)
    if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then
      export XDG_RUNTIME_DIR="/run/user/$(id -u)"
    fi
    if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -S "${XDG_RUNTIME_DIR:-}/bus" ]; then
      export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
    fi
    UNIT=pocketagent-holder
    SOCKET="${PA_HOLDER_SOCKET:-${ENV_SOCKET:-${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/pocketagent/holder.sock}}"
    svc_installed() { [ -f "$HOME/.config/systemd/user/$UNIT.service" ]; }
    svc_active()    { systemctl --user is-active --quiet "$UNIT"; }
    svc_start()     { systemctl --user start "$UNIT"; }
    svc_restart()   { systemctl --user restart "$UNIT"; }
    svc_first_install() {
      if [ -n "${PA_HOLDER_SOCKET:-$ENV_SOCKET}" ]; then
        node scripts/holder-install.mjs --from-local "$INSTALLED" --socket "$SOCKET" >/dev/null
      else
        node scripts/holder-install.mjs --from-local "$INSTALLED" >/dev/null
      fi
      systemctl --user daemon-reload
      systemctl --user enable --now "$UNIT"
    }
    ;;
  MINGW*|MSYS*|CYGWIN*)
    echo "FAILED: pa-holder is only supported on Linux and macOS." >&2
    exit 1
    ;;
  *)
    echo "FAILED: unsupported OS $(uname -s)" >&2
    exit 1
    ;;
esac

command -v cargo >/dev/null || { echo "FAILED: cargo not found (install rustup first)" >&2; exit 1; }
command -v node >/dev/null || { echo "FAILED: node not found on PATH" >&2; exit 1; }

# Talks NDJSON to the holder socket. Usage: holder_rpc hello | holder_rpc upgrade <path>
holder_rpc() {
  node - "$SOCKET" "$@" <<'EOF'
const net = require('node:net');
const [sock, op, arg] = process.argv.slice(2);
const req = op === 'upgrade' ? { op, binaryPath: arg, reqId: 1 } : { op, reqId: 1 };
const c = net.createConnection(sock);
let buf = '', sawStart = false;
const done = (code, msg) => { if (msg) console.log(msg); c.destroy(); process.exit(code); };
c.setTimeout(op === 'upgrade' ? 60000 : 5000, () => done(3, 'timeout'));
c.on('error', (e) => done(4, `socket error: ${e.code || e.message}`));
c.on('connect', () => c.write(JSON.stringify(req) + '\n'));
c.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const f = JSON.parse(line);
    if (f.type === 'event' && f.event === 'upgrade_starting') {
      sawStart = true;
      console.error(`    upgrade_starting ${f.fromVersion} -> ${f.toVersion}, ${f.processCount} processes`);
    } else if (f.type === 'res') {
      if (!f.ok) done(1, `${f.error.code}: ${f.error.message}`);
      if (op === 'hello') done(0, JSON.stringify(f));
      if (op === 'upgrade') done(0, 'upgraded');
    }
  }
});
// A successful execve closes our socket (FD_CLOEXEC) right after upgrade_starting.
c.on('close', () => done(sawStart ? 0 : 5, sawStart ? 'upgraded' : 'closed without upgrade_starting'));
EOF
}

hello_field() { node -e 'const f=JSON.parse(process.argv[1]); console.log(f[process.argv[2]] ?? "")' "$1" "$2"; }

if [ "$PULL" = 1 ]; then
  echo "==> git pull"
  git pull --ff-only
fi

echo "==> cargo build --release (holder/)"
(cd holder && cargo build --release --locked)

echo "==> self-test"
"$BUILT" --self-test >/dev/null
NEW_VERSION=$("$BUILT" --version)
echo "    built: $NEW_VERSION"

if [ -x "$INSTALLED" ] && cmp -s "$BUILT" "$INSTALLED" && svc_active; then
  echo "==> OK: installed binary is identical and $UNIT is running; nothing to do"
  exit 0
fi

echo "==> install $INSTALLED"
mkdir -p "$BIN_DIR"
install -m 0755 "$BUILT" "$INSTALLED.new"
mv -f "$INSTALLED.new" "$INSTALLED"

if ! svc_installed; then
  echo "==> first install: registering $UNIT and starting it"
  svc_first_install
elif ! svc_active; then
  echo "==> $UNIT not running; starting it"
  svc_start
else
  HELLO=$(holder_rpc hello) || { echo "FAILED: holder running but not answering on $SOCKET: $HELLO" >&2; exit 1; }
  OLD_PID=$(hello_field "$HELLO" pid)
  LIVE=$(hello_field "$HELLO" processCount)
  echo "    running: pa-holder $(hello_field "$HELLO" holderVersion), pid $OLD_PID, $LIVE live processes"

  if [ "$LIVE" = 0 ]; then
    echo "==> holder idle; restarting $UNIT"
    svc_restart
  else
    echo "==> $LIVE held processes; upgrading in place (agents keep running)"
    if ! OUT=$(holder_rpc upgrade "$INSTALLED"); then
      echo "    in-place upgrade failed: $OUT" >&2
      if [ "$FORCE_RESTART" = 1 ]; then
        echo "==> --force-restart: restarting $UNIT (this KILLS $LIVE held processes)"
        svc_restart
      else
        echo "FAILED: old holder left running untouched. Retry when idle, or pass --force-restart." >&2
        exit 1
      fi
    fi
  fi
fi

echo "==> waiting for the holder to answer"
HELLO=""
for i in $(seq 1 20); do
  if HELLO=$(holder_rpc hello 2>/dev/null); then break; fi
  sleep 0.5
done
[ -n "$HELLO" ] || { echo "FAILED: holder not answering on $SOCKET" >&2; exit 1; }

RUNNING_VERSION=$(hello_field "$HELLO" holderVersion)
if [ -z "$RUNNING_VERSION" ]; then
  echo "FAILED: holder did not report holderVersion" >&2
  exit 1
fi
case "$NEW_VERSION" in
  *"$RUNNING_VERSION"*) ;;
  *) echo "FAILED: holder reports $RUNNING_VERSION, expected $NEW_VERSION" >&2; exit 1 ;;
esac
echo "==> OK: pa-holder $RUNNING_VERSION, pid $(hello_field "$HELLO" pid), $(hello_field "$HELLO" processCount) live processes"
grep -Eq '^[[:space:]]*POCKETAGENT_HOLDER_SOCKET=.+' .env 2>/dev/null \
  || echo "    note: POCKETAGENT_HOLDER_SOCKET is not set in .env yet; PocketAgent will not use the holder until it is (then restart PocketAgent)."
