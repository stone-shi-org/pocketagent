#!/usr/bin/env bash
# Build (or reuse cached) static pa-holder binaries (PA-289).
#
#   scripts/build-holder.sh                       # build only when holder/** hash changes; reuse cache otherwise
#   scripts/build-holder.sh --force               # force rebuild even if cache hit
#   scripts/build-holder.sh --targets linux-x86_64,linux-aarch64
#   scripts/build-holder.sh --out-dir holder-artifacts
#
# Produces:
#   <out-dir>/pa-holder-<platform>
#   <out-dir>/pa-holder-<platform>.sha256
#   <out-dir>/SHA256SUMS
#
# Caching:
#   Computes a deterministic SHA-256 content hash over `holder/Cargo.toml`,
#   `holder/Cargo.lock` (if present), and `holder/src/**`. If a matching build
#   already exists under `${PA_HOLDER_CACHE_DIR:-$HOME/.cache/pocketagent-holder}/<hash>/`,
#   its artifacts are copied straight into `<out-dir>` with zero compilation.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
holder_dir="${repo_root}/holder"
out_dir="${PA_HOLDER_OUT_DIR:-${repo_root}/holder-artifacts}"
cache_root="${PA_HOLDER_CACHE_DIR:-${HOME}/.cache/pocketagent-holder}"
force=0
targets_csv=""

usage() {
    cat >&2 <<'EOF'
Usage: scripts/build-holder.sh [--force] [--targets LIST] [--out-dir DIR]

  --force            Ignore cached artifacts and rebuild
  --targets LIST     Comma-separated platforms (default: auto-detect host or linux-x86_64)
                     Supported: linux-x86_64, linux-aarch64, darwin-arm64, darwin-x86_64
  --out-dir DIR      Output artifact directory (default: ./holder-artifacts)
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --force) force=1 ;;
        --targets)
            targets_csv="${2:?--targets needs a value}"
            shift
            ;;
        --out-dir)
            out_dir="${2:?--out-dir needs a value}"
            shift
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        *)
            echo "Unknown argument: $1" >&2
            usage
            exit 2
            ;;
    esac
    shift
done

sha256_cmd() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$@"
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$@"
    else
        node -e '
          const fs = require("node:fs");
          const crypto = require("node:crypto");
          for (const p of process.argv.slice(1)) {
            const h = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
            console.log(`${h}  ${p}`);
          }
        ' "$@"
    fi
}

compute_source_hash() {
    node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const crypto = require("node:crypto");
      const root = process.argv[1];
      const files = [];
      function walk(dir) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (ent.name === "target") continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(full);
          else if (ent.isFile()) files.push(full);
        }
      }
      walk(root);
      const hash = crypto.createHash("sha256");
      for (const f of files) {
        hash.update(path.relative(root, f));
        hash.update("\0");
        hash.update(fs.readFileSync(f));
        hash.update("\0");
      }
      process.stdout.write(hash.digest("hex"));
    ' "$holder_dir"
}

detect_host_target() {
    local os arch
    os="$(uname -s | tr '[:upper:]' '[:lower:]')"
    arch="$(uname -m)"
    case "${os}:${arch}" in
        linux:x86_64 | linux:amd64) echo "linux-x86_64" ;;
        linux:aarch64 | linux:arm64) echo "linux-aarch64" ;;
        darwin:arm64) echo "darwin-arm64" ;;
        darwin:x86_64) echo "darwin-x86_64" ;;
        *)
            echo "Unsupported host platform for pa-holder: ${os}/${arch}" >&2
            exit 1
            ;;
    esac
}

if [[ -z "$targets_csv" ]]; then
    targets_csv="$(detect_host_target)"
fi
IFS=',' read -r -a targets <<< "$targets_csv"

source_hash="$(compute_source_hash)"
cache_key="${source_hash}-$(printf '%s' "$targets_csv" | tr ',' '_')"
cache_dir="${cache_root}/${cache_key}"

mkdir -p "$out_dir"

if [[ "$force" == '0' && -f "${cache_dir}/SHA256SUMS" ]]; then
    echo "==> pa-holder: holder/** unchanged (${source_hash:0:12}); reusing cached artifacts from ${cache_dir}"
    cp -f "${cache_dir}"/* "${out_dir}/"
    exit 0
fi

echo "==> pa-holder: building targets (${targets[*]}) for holder/** hash ${source_hash:0:12}"

build_linux_musl_docker() {
    local platform="$1"
    local docker_arch
    case "$platform" in
        linux-x86_64) docker_arch="linux/amd64" ;;
        linux-aarch64) docker_arch="linux/arm64" ;;
        *) return 1 ;;
    esac

    # Stream source in via tar and binary out via docker cp so this works
    # reliably even in Docker-outside-of-Docker CI environments where bind
    # mount paths differ between the runner container and the host daemon.
    # Use `cargo rustc --bin pa-holder -- -C target-feature=+crt-static` so
    # `+crt-static` applies only to the final binary and not host proc-macros
    # (`serde_derive`) on musl hosts.
    local container_name="pa-holder-build-$$-${platform}"
    trap 'docker rm -f "$container_name" >/dev/null 2>&1 || true' RETURN
    tar -C "$holder_dir" --exclude=target -cf - . | docker run -i \
        --name "$container_name" \
        --platform "$docker_arch" \
        rust:alpine \
        sh -eu -c "
            apk add --no-cache musl-dev >/dev/null
            mkdir -p /build
            tar -xf - -C /build
            cd /build
            cargo rustc --release --bin pa-holder -- -C target-feature=+crt-static
        "
    docker cp "${container_name}:/build/target/release/pa-holder" "${out_dir}/pa-holder-${platform}"
    docker rm -f "$container_name" >/dev/null 2>&1 || true
    trap - RETURN
    chmod 0755 "${out_dir}/pa-holder-${platform}"
}

build_native_cargo() {
    local platform="$1"
    local rust_target="" rustflags_var=""
    case "$platform" in
        linux-x86_64)
            rust_target="x86_64-unknown-linux-musl"
            rustflags_var="CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_RUSTFLAGS"
            ;;
        linux-aarch64)
            rust_target="aarch64-unknown-linux-musl"
            rustflags_var="CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_RUSTFLAGS"
            ;;
        darwin-arm64) rust_target="aarch64-apple-darwin" ;;
        darwin-x86_64) rust_target="x86_64-apple-darwin" ;;
    esac
    (
        cd "$holder_dir"
        if rustup target list --installed 2>/dev/null | grep -qx "$rust_target"; then
            if [[ -n "$rustflags_var" ]]; then
                env "${rustflags_var}=-C target-feature=+crt-static" cargo build --release --target "$rust_target"
            else
                cargo build --release --target "$rust_target"
            fi
            cp -f "target/${rust_target}/release/pa-holder" "${out_dir}/pa-holder-${platform}"
        else
            cargo build --release
            cp -f "target/release/pa-holder" "${out_dir}/pa-holder-${platform}"
        fi
    )
    chmod 0755 "${out_dir}/pa-holder-${platform}"
}

for target in "${targets[@]}"; do
    echo "--> Building pa-holder-${target}"
    case "$target" in
        linux-x86_64 | linux-aarch64)
            if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
                build_linux_musl_docker "$target"
            elif command -v cargo >/dev/null 2>&1; then
                build_native_cargo "$target"
            else
                echo "Neither docker nor cargo is available to build pa-holder-${target}" >&2
                exit 1
            fi
            ;;
        darwin-arm64 | darwin-x86_64)
            if [[ "$(uname -s)" != "Darwin" ]] || ! command -v cargo >/dev/null 2>&1; then
                echo "Building ${target} requires macOS with cargo installed" >&2
                exit 1
            fi
            build_native_cargo "$target"
            ;;
        *)
            echo "Unknown target: ${target}" >&2
            exit 2
            ;;
    esac

    (
        cd "$out_dir"
        sha256_cmd "pa-holder-${target}" > "pa-holder-${target}.sha256"
    )
done

(
    cd "$out_dir"
    rm -f SHA256SUMS
    for target in "${targets[@]}"; do
        cat "pa-holder-${target}.sha256" >> SHA256SUMS
    done
)

mkdir -p "$cache_dir"
cp -f "${out_dir}"/pa-holder-* "${out_dir}/SHA256SUMS" "${cache_dir}/"
echo "==> pa-holder artifacts written to ${out_dir} and cached at ${cache_dir}"
