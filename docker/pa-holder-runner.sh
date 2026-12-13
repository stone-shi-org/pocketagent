#!/bin/sh
# PocketAgent container runner shim for pa-holder (PA-293).
#
# Runs the newest valid `pa-holder-*` binary staged in the shared holder socket
# volume (`<socketDir>/bin/pa-holder-<version>`), falling back to the image's
# baked-in `/usr/local/bin/pa-holder`.
#
# Security checks on every candidate staged in the volume:
#   - must be a regular file (never a symlink)
#   - must be owned by this process's uid
#   - must NOT be group- or world-writable
#   - must be executable and pass `--self-test`
set -eu

IMAGE_BIN="${PA_IMAGE_HOLDER_BIN:-/usr/local/bin/pa-holder}"

# Parse --socket and --image-version from caller args so we know where the
# socket volume lives and whether to inject POCKETAGENT_BUILD_VERSION.
SOCKET_PATH="${POCKETAGENT_HOLDER_SOCKET:-/run/pocketagent/holder.sock}"
HAS_SOCKET_ARG=0
HAS_IMAGE_VERSION_ARG=0

prev=''
for arg in "$@"; do
    case "$prev" in
        --socket)
            SOCKET_PATH="$arg"
            prev=''
            continue
            ;;
        --image-version)
            prev=''
            continue
            ;;
    esac
    case "$arg" in
        --socket)
            HAS_SOCKET_ARG=1
            prev='--socket'
            ;;
        --image-version)
            HAS_IMAGE_VERSION_ARG=1
            prev='--image-version'
            ;;
    esac
done

SOCK_DIR="$(dirname "$SOCKET_PATH")"
BIN_DIR="$SOCK_DIR/bin"
MY_UID="$(id -u)"

log() { printf 'pa-holder-runner: %s\n' "$*" >&2; }

# Extract X.Y.Z[-pre] from `pa-holder --version` output.
extract_version() {
    "$1" --version 2>/dev/null | sed -n 's/^pa-holder \([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*[-0-9A-Za-z.]*\).*$/\1/p' | head -n 1
}

# Compare two semver strings ($1 > $2 -> exit 0, else exit 1).
semver_gt() {
    a="$1"
    b="$2"
    [ "$a" = "$b" ] && return 1

    a_core="${a%%-*}"
    b_core="${b%%-*}"
    a_pre=''
    b_pre=''
    case "$a" in *-*) a_pre="${a#*-}" ;; esac
    case "$b" in *-*) b_pre="${b#*-}" ;; esac

    IFS='.' read -r a1 a2 a3 <<EOF
$a_core
EOF
    IFS='.' read -r b1 b2 b3 <<EOF
$b_core
EOF

    a1="${a1:-0}"; a2="${a2:-0}"; a3="${a3:-0}"
    b1="${b1:-0}"; b2="${b2:-0}"; b3="${b3:-0}"

    if [ "$a1" -ne "$b1" ]; then [ "$a1" -gt "$b1" ]; return $?; fi
    if [ "$a2" -ne "$b2" ]; then [ "$a2" -gt "$b2" ]; return $?; fi
    if [ "$a3" -ne "$b3" ]; then [ "$a3" -gt "$b3" ]; return $?; fi

    # Release beats prerelease for equal core versions.
    if [ -z "$a_pre" ] && [ -n "$b_pre" ]; then return 0; fi
    if [ -n "$a_pre" ] && [ -z "$b_pre" ]; then return 1; fi
    [ "$a_pre" \> "$b_pre" ]
}

# Validate a volume-staged binary: regular file (not symlink), owned by our uid,
# not group/world-writable, executable, and passes --self-test.
is_valid_volume_bin() {
    cand="$1"
    if [ -L "$cand" ] || [ ! -f "$cand" ] || [ ! -x "$cand" ]; then
        return 1
    fi
    owner="$(stat -c '%u' "$cand" 2>/dev/null || echo '')"
    if [ "$owner" != "$MY_UID" ]; then
        log "ignoring $cand (owned by uid ${owner:-unknown}, expected $MY_UID)"
        return 1
    fi
    perm_str="$(stat -c '%A' "$cand" 2>/dev/null || echo '')"
    case "$perm_str" in
        ?????w*|????????w*)
            log "ignoring $cand (group- or world-writable: $perm_str)"
            return 1
            ;;
    esac
    if ! "$cand" --self-test >/dev/null 2>&1; then
        log "ignoring $cand (--self-test failed)"
        return 1
    fi
    return 0
}

CHOSEN_BIN="$IMAGE_BIN"
BEST_VER="$(extract_version "$IMAGE_BIN" || true)"

if [ -d "$BIN_DIR" ] && [ ! -L "$BIN_DIR" ]; then
    for cand in "$BIN_DIR"/pa-holder-*; do
        [ -e "$cand" ] || continue
        if ! is_valid_volume_bin "$cand"; then
            continue
        fi
        cand_ver="$(extract_version "$cand" || true)"
        [ -z "$cand_ver" ] && continue
        if [ -z "$BEST_VER" ] || semver_gt "$cand_ver" "$BEST_VER"; then
            CHOSEN_BIN="$cand"
            BEST_VER="$cand_ver"
        fi
    done
fi

if [ "$CHOSEN_BIN" != "$IMAGE_BIN" ]; then
    log "starting volume-staged holder $CHOSEN_BIN (v${BEST_VER})"
fi

# Build final argv cleanly while preserving caller flags.
if [ "$HAS_SOCKET_ARG" -eq 0 ]; then
    set -- --socket "$SOCKET_PATH" "$@"
fi
if [ "$HAS_IMAGE_VERSION_ARG" -eq 0 ] && [ -n "${POCKETAGENT_BUILD_VERSION:-}" ]; then
    set -- "$@" --image-version "$POCKETAGENT_BUILD_VERSION"
fi

exec "$CHOSEN_BIN" "$@"
