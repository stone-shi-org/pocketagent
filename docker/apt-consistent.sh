#!/bin/sh
# Run an apt-using command against a single consistent Ubuntu mirror IP per
# attempt, restoring /etc/apt/sources.list.d/ubuntu.sources on exit.
#
# Why: Ubuntu's round-robin DNS for archive.ubuntu.com, security.ubuntu.com,
# and ports.ubuntu.com fronts multiple backend mirrors that sync
# asynchronously. When `apt-get update` hits a freshly-synced mirror and
# `apt-get install` (a separate process and DNS lookup) hits a lagging mirror,
# newly-published .debs return HTTP 404 Not Found — which APT treats as
# permanent and ignores Acquire::Retries for (PA-PD-222). Pinning each mirror
# hostname to one resolved IPv4 address for the duration of an attempt ensures
# `update` and `install` read the same mirror snapshot; if that mirror fails
# (e.g. mid-rsync or unreachable), subsequent attempts advance to distinct
# resolved IPs and fall back to the unpinned sources on the final attempt
# (preserving IPv6-only and HTTP proxy environments).
set -eu

if [ "$#" -eq 0 ]; then
    echo "Usage: $0 <command> [args...]" >&2
    exit 2
fi

sources=/etc/apt/sources.list.d/ubuntu.sources
backup=''

cleanup() {
    if [ -n "$backup" ] && [ -f "$backup" ]; then
        cp "$backup" "$sources" 2>/dev/null || true
        rm -f "$backup"
    fi
}
trap cleanup EXIT INT TERM

if [ -f "$sources" ]; then
    backup="$(mktemp)"
    cp "$sources" "$backup"
fi

# Collect distinct IPv4 addresses for a mirror host, preserving DNS order.
resolve_ipv4_list() {
    getent ahostsv4 "$1" 2>/dev/null \
        | awk '$2 == "STREAM" && !seen[$1]++ { print $1 }'
}

# Pick the Nth (1-based, wrapping) line from a newline-separated list.
pick_nth() {
    printf '%s\n' "$1" | awk -v n="$2" '
        NF { a[++c] = $1 }
        END { if (c > 0) print a[((n - 1) % c) + 1] }
    '
}

# Resolve mirror lists once up front so consecutive retries try distinct IPs
# rather than racing DNS round-robin rotation.
ips_archive=''
ips_security=''
ips_ports=''
if [ -n "$backup" ] && [ -z "${http_proxy:-}${HTTP_PROXY:-}" ]; then
    grep -q 'http://archive\.ubuntu\.com/' "$backup" && ips_archive="$(resolve_ipv4_list archive.ubuntu.com)"
    grep -q 'http://security\.ubuntu\.com/' "$backup" && ips_security="$(resolve_ipv4_list security.ubuntu.com)"
    grep -q 'http://ports\.ubuntu\.com/' "$backup" && ips_ports="$(resolve_ipv4_list ports.ubuntu.com)"
fi

pin_host() {
    host="$1"
    host_re="$2"
    ips="$3"
    attempt="$4"
    ip="$(pick_nth "$ips" "$attempt")"
    case "$ip" in
        ''|*[!.0-9]*) return 0 ;;
    esac
    sed -i "s|http://${host_re}/|http://${ip}/|g" "$sources"
}

pin_sources_for_attempt() {
    attempt="$1"
    [ -n "$backup" ] || return 0
    cp "$backup" "$sources"

    # Skip IP rewriting if an HTTP proxy is configured (proxies may key ACLs
    # or caches on hostnames) or on the final unpinned fallback pass.
    if [ -n "${http_proxy:-}${HTTP_PROXY:-}" ] || [ "$attempt" -ge 4 ]; then
        return 0
    fi

    [ -n "$ips_archive" ] && pin_host archive.ubuntu.com 'archive\.ubuntu\.com' "$ips_archive" "$attempt"
    [ -n "$ips_security" ] && pin_host security.ubuntu.com 'security\.ubuntu\.com' "$ips_security" "$attempt"
    [ -n "$ips_ports" ] && pin_host ports.ubuntu.com 'ports\.ubuntu\.com' "$ips_ports" "$attempt"
    return 0
}

rc=0
for attempt in 1 2 3 4; do
    if [ "$attempt" -gt 1 ]; then
        rm -rf /var/lib/apt/lists/*
        sleep "$((attempt * 2))"
        echo "pa-apt-consistent: attempt ${attempt}/4..." >&2
    fi
    pin_sources_for_attempt "$attempt"
    if "$@"; then
        exit 0
    else
        rc=$?
    fi
done
exit "$rc"
