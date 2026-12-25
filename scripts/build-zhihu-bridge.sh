#!/usr/bin/env bash
# Content-hashed Docker build and independent publish for the Zhihu Bridge
# sidecar (`services/zhihu-bridge`) (PA-344).
#
#   scripts/build-zhihu-bridge.sh                   # build locally only when changed
#   scripts/build-zhihu-bridge.sh --push            # push :src-<hash12> + :latest (or retag :latest on rollback)
#   scripts/build-zhihu-bridge.sh --dry-run --push  # check skip/retag status and print plan without executing
#   scripts/build-zhihu-bridge.sh --force --push    # rebuild and push even if :src-<hash12> exists
#   scripts/build-zhihu-bridge.sh -r ""             # local non-registry build using local hash marker cache
#
# Change detection & rollback-safe :latest sync:
#   Computes a deterministic SHA-256 content hash over `services/zhihu-bridge/**`
#   (excluding `node_modules/`, `dist/`, `data/`, `.env*`) to form the immutable
#   tag `src-<hash12>`. Unless `--force`:
#   - When a registry is configured, checks `docker manifest inspect <image>:src-<hash12>`
#     first.
#     - On non-push runs: if present, exits 0 immediately with zero Docker build.
#     - On `--push` runs: if present, compares the manifest digests of `:src-<hash12>`
#       and `:latest` via `docker buildx imagetools inspect` (with `docker manifest inspect -v`
#       fallback). If digests already match, exits 0 immediately with zero build and
#       zero push. If `:latest` differs (e.g. rollback A -> B -> revert to A) or is
#       missing, retags `:latest` to the existing `:src-<hash12>` manifest via
#       `docker buildx imagetools create` WITHOUT rebuilding and records the digest
#       in `zhihu-bridge-digest.txt` (and `release-digests.txt` when present).
#   - When no registry is configured (`-r ""` or `PA_REGISTRY=""`) on a local
#     non-push run, checks `${HOME}/.cache/pocketagent-zhihu-bridge/.built`.
#
# Independent publish:
#   With `--push`, publishes `:src-<hash12>` and `:latest` directly without
#   requiring a PocketAgent semver git tag on HEAD, writes the pushed/retagged
#   digest to `zhihu-bridge-digest.txt`, and appends to `release-digests.txt`
#   when present.
#
# Environment:
#   PA_REGISTRY                  registry/namespace (default: registry.shifamily.com/homestack; "" = local only)
#   PA_IMAGE                     override full image name (default: <registry>/pocketagent-zhihu-bridge)
#   PA_PLATFORM                  optional buildx --platform (e.g. linux/amd64)
#   PA_BUILDER                   optional buildx --builder (default: pocketagent-builder when pushing)
#   PA_ZHIHU_BRIDGE_DIR          override sidecar source directory (default: services/zhihu-bridge)
#   PA_ZHIHU_BRIDGE_CACHE_DIR    override local cache directory (default: $HOME/.cache/pocketagent-zhihu-bridge)
#   PA_ZHIHU_BRIDGE_DIGEST_FILE  override digest output file (default: zhihu-bridge-digest.txt)
#   PA_RELEASE_DIGEST_FILE       override release digests file to append to (default: release-digests.txt)
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bridge_dir="${PA_ZHIHU_BRIDGE_DIR:-${repo_root}/services/zhihu-bridge}"
# Deliberately `${PA_REGISTRY-default}` (no colon) so an explicit empty
# `PA_REGISTRY=""` selects a local-only build without a registry prefix.
registry="${PA_REGISTRY-registry.shifamily.com/homestack}"
cache_dir="${PA_ZHIHU_BRIDGE_CACHE_DIR:-${HOME}/.cache/pocketagent-zhihu-bridge}"
digest_file="${PA_ZHIHU_BRIDGE_DIGEST_FILE:-${repo_root}/zhihu-bridge-digest.txt}"
release_digest_file="${PA_RELEASE_DIGEST_FILE:-${repo_root}/release-digests.txt}"

push=0
dry_run=0
force=0
print_mode=""

usage() {
    cat >&2 <<'EOF'
Usage: scripts/build-zhihu-bridge.sh [--push] [--dry-run] [--force] [-r REGISTRY]

  -p, --push           Push :src-<hash12> and :latest to the registry (independent of semver tags).
                       If :src-<hash12> already exists but :latest differs or is missing (e.g. rollback),
                       retags :latest to :src-<hash12> without rebuilding.
      --dry-run        Check skip/retag status and print the planned build or retag without executing
      --force          Bypass registry manifest inspect and local hash cache; always build
  -r, --registry REG   Registry/namespace (default: $PA_REGISTRY, else registry.shifamily.com/homestack;
                       pass "" for a local non-registry build using the local hash marker cache)
      --print-hash     Print the 64-char SHA-256 content hash and exit
      --print-tag      Print the immutable src-<hash12> tag and exit
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        -p | --push) push=1 ;;
        --dry-run) dry_run=1 ;;
        --force) force=1 ;;
        -r | --registry)
            if [[ $# -lt 2 ]]; then
                echo "--registry needs a value" >&2
                usage
                exit 2
            fi
            registry="$2"
            shift
            ;;
        -r=* | --registry=*)
            registry="${1#*=}"
            ;;
        --print-hash) print_mode="hash" ;;
        --print-tag) print_mode="tag" ;;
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

extract_sha256_digest() {
    node -e '
      const raw = require("node:fs").readFileSync(0, "utf8").trim();
      if (!raw) process.exit(1);
      if (/^sha256:[0-9a-f]{64}$/i.test(raw)) {
        process.stdout.write(raw.toLowerCase());
        process.exit(0);
      }
      try {
        const parsed = JSON.parse(raw);
        // Only read Descriptor.digest from a single-manifest object; arrays are
        // multi-arch manifest lists whose entries hold per-platform child digests.
        if (parsed && !Array.isArray(parsed)) {
          const d = parsed?.Descriptor?.digest ?? parsed?.Manifest?.Digest ?? parsed?.digest ?? "";
          if (/^sha256:[0-9a-f]{64}$/i.test(d)) {
            process.stdout.write(d.toLowerCase());
            process.exit(0);
          }
        }
      } catch {
        // Fall through to human-readable imagetools output parsing.
      }
      const match = raw.match(/^\s*Digest:\s*(sha256:[0-9a-f]{64})\s*$/im);
      if (match) {
        process.stdout.write(match[1].toLowerCase());
        process.exit(0);
      }
      process.exit(1);
    '
}

inspect_manifest_digest() {
    local ref="$1"
    local raw=""
    local inspect_args=(--format '{{.Manifest.Digest}}')
    if [[ -n "${PA_BUILDER:-}" ]]; then
        inspect_args=(--builder "$PA_BUILDER" "${inspect_args[@]}")
    fi
    if raw="$(docker buildx imagetools inspect "${inspect_args[@]}" "$ref" 2>/dev/null)"; then
        if printf '%s' "$raw" | extract_sha256_digest; then
            return 0
        fi
    fi
    if raw="$(docker manifest inspect -v "$ref" 2>/dev/null)"; then
        if printf '%s' "$raw" | extract_sha256_digest; then
            return 0
        fi
    fi
    return 1
}

write_digest_files() {
    local src_digest="$1"
    local latest_digest="$2"
    local note="${3:-}"
    local heading="# PocketAgent zhihu-bridge ${src_tag}"
    if [[ -n "$note" ]]; then
        heading="${heading} (${note})"
    fi

    mkdir -p "$(dirname "$digest_file")"
    {
        echo "${heading} — $(date -u +%Y-%m-%dT%H:%M:%SZ)"
        echo "# Pin a deployment by digest: :latest moves, :${src_tag} and the digest do not."
        echo "${image}:${src_tag} ${src_digest}"
        echo "${image}:latest ${latest_digest}"
    } >"$digest_file"
    echo "==> Digests written to ${digest_file}"
    cat "$digest_file"

    if [[ -f "$release_digest_file" ]]; then
        {
            echo "${image}:${src_tag} ${src_digest}"
            echo "${image}:latest ${latest_digest}"
        } >>"$release_digest_file"
        echo "==> Appended zhihu-bridge digests to ${release_digest_file}"
    fi
}

source_hash="$(node "${repo_root}/scripts/zhihu-bridge-hash.mjs" "$bridge_dir")"
hash12="${source_hash:0:12}"
src_tag="src-${hash12}"

if [[ "$print_mode" == "hash" ]]; then
    printf '%s\n' "$source_hash"
    exit 0
elif [[ "$print_mode" == "tag" ]]; then
    printf '%s\n' "$src_tag"
    exit 0
fi

registry="${registry%/}"
has_registry=0
if [[ -n "${PA_IMAGE:-}" ]]; then
    image="${PA_IMAGE}"
    if [[ "$image" == */* ]]; then
        has_registry=1
    fi
elif [[ -n "$registry" ]]; then
    image="${registry}/pocketagent-zhihu-bridge"
    has_registry=1
else
    image="pocketagent-zhihu-bridge"
    has_registry=0
fi

if [[ "$push" == '1' && "$has_registry" == '0' ]]; then
    echo "Cannot --push without a registry (-r REGISTRY, PA_REGISTRY, or PA_IMAGE)." >&2
    exit 2
fi

cache_marker="${cache_dir}/.built"
expected_marker="${source_hash} ${src_tag} ${image} ${PA_PLATFORM:-host}"

if [[ "$force" == '0' ]]; then
    if [[ "$has_registry" == '1' ]]; then
        if docker manifest inspect "${image}:${src_tag}" >/dev/null 2>&1; then
            if [[ "$push" == '0' ]]; then
                echo "==> zhihu-bridge unchanged (${src_tag}); skipping build & push."
                exit 0
            fi

            # On --push runs, also verify :latest points to the same manifest
            # digest as :src-<hash12>. On a rollback (publish A -> B -> revert
            # to A), :src-<hashA> already exists while :latest still points to
            # B; retag :latest without rebuilding so deploys tracking :latest
            # actually roll back.
            src_digest="$(inspect_manifest_digest "${image}:${src_tag}" || true)"
            if [[ -z "$src_digest" ]]; then
                echo "Error: ${image}:${src_tag} exists in registry, but its manifest digest could not be resolved." >&2
                exit 1
            fi
            latest_digest="$(inspect_manifest_digest "${image}:latest" || true)"

            if [[ "$latest_digest" == "$src_digest" ]]; then
                echo "==> zhihu-bridge unchanged (${src_tag}); skipping build & push."
                exit 0
            fi

            echo "==> zhihu-bridge: ${image}:${src_tag} exists (${src_digest}), but :latest is ${latest_digest:-<missing>}; retagging :latest without rebuilding."
            echo "    source:   ${image}:${src_tag}"
            echo "    target:   ${image}:latest"
            echo "    digest:   ${src_digest}"
            echo "    action:   retag :latest -> ${src_tag} (no build)"

            if [[ "$dry_run" == '1' ]]; then
                echo "==> --dry-run: stopping before retagging :latest."
                exit 0
            fi

            metadata_dir="$(mktemp -d)"
            trap 'rm -rf "$metadata_dir"' EXIT
            metadata_file="${metadata_dir}/zhihu-bridge-retag.json"

            retag_args=(
                --tag "${image}:latest"
                --metadata-file "$metadata_file"
            )
            if [[ -n "${PA_BUILDER:-}" ]]; then
                retag_args+=(--builder "$PA_BUILDER")
            fi
            # Buildx >= 0.27 wraps single-source single-arch manifests in a new
            # index by default (--prefer-index=true), which changes the :latest
            # digest relative to :src-<hash12>. Request a verbatim carbon copy
            # when the installed buildx supports --prefer-index.
            if docker buildx imagetools create --help 2>&1 | grep -q -- '--prefer-index'; then
                retag_args+=(--prefer-index=false)
            fi

            docker buildx imagetools create "${retag_args[@]}" "${image}:${src_tag}"

            retagged_digest="$src_digest"
            if [[ -f "$metadata_file" ]]; then
                parsed_digest="$(node -e '
                  const fs = require("node:fs");
                  const meta = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
                  process.stdout.write(meta["containerimage.digest"] ?? "");
                ' "$metadata_file")"
                if [[ -n "$parsed_digest" ]]; then
                    retagged_digest="$parsed_digest"
                fi
            fi

            write_digest_files "$src_digest" "$retagged_digest" "retagged :latest"
            echo "==> Done."
            exit 0
        fi
    elif [[ "$push" == '0' ]]; then
        if [[ -f "$cache_marker" ]] && [[ "$(cat "$cache_marker" 2>/dev/null || true)" == "$expected_marker" ]]; then
            echo "==> zhihu-bridge unchanged (${src_tag}); skipping build & push."
            exit 0
        fi
    fi
fi

echo "==> zhihu-bridge: ${image}"
echo "    source:   ${bridge_dir}"
echo "    hash:     ${source_hash}"
echo "    tags:     ${image}:${src_tag} ${image}:latest"
echo "    push:     $([[ "$push" == '1' ]] && echo yes || echo 'no (build only)')"
if [[ -n "${PA_PLATFORM:-}" ]]; then
    echo "    platform: ${PA_PLATFORM}"
fi

if [[ "$dry_run" == '1' ]]; then
    echo "==> --dry-run: stopping before the build."
    exit 0
fi

metadata_dir="$(mktemp -d)"
trap 'rm -rf "$metadata_dir"' EXIT
metadata_file="${metadata_dir}/zhihu-bridge.json"

git_rev="$(git -C "$repo_root" rev-parse HEAD 2>/dev/null || echo unknown)"

args=(
    --file "${bridge_dir}/Dockerfile"
    --tag "${image}:${src_tag}"
    --tag "${image}:latest"
    --metadata-file "$metadata_file"
    --label "org.opencontainers.image.revision=${git_rev}"
    --label "com.pocketagent.zhihu-bridge.source-hash=${source_hash}"
)

if [[ -n "${PA_PLATFORM:-}" ]]; then
    args+=(--platform "$PA_PLATFORM")
fi

if [[ -n "${PA_BUILDER:-}" ]]; then
    args+=(--builder "$PA_BUILDER")
elif [[ "$push" == '1' ]]; then
    # Match docker/build.sh split-horizon DNS handling: the default 'docker'
    # buildx driver routes through host dockerd, which may resolve the private
    # registry to an unrouted WAN IP. A docker-container builder resolves LAN
    # registry names inside the container network.
    builder="pocketagent-builder"
    if ! docker buildx inspect "$builder" >/dev/null 2>&1; then
        echo "==> Creating buildx container builder '${builder}' for registry push..."
        docker buildx create --name "$builder" --driver docker-container >/dev/null
    fi
    args+=(--builder "$builder")
fi

if [[ "$push" == '1' ]]; then
    args+=(--push)
else
    args+=(--load)
fi

docker buildx build "${args[@]}" "$bridge_dir"

if [[ "$push" == '1' ]]; then
    digest=""
    if [[ -f "$metadata_file" ]]; then
        digest="$(node -e '
          const fs = require("node:fs");
          const meta = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          process.stdout.write(meta["containerimage.digest"] ?? "");
        ' "$metadata_file")"
    fi

    write_digest_files "$digest" "$digest"
else
    mkdir -p "$cache_dir"
    printf '%s\n' "$expected_marker" >"$cache_marker"
    echo "==> Recorded local build marker in ${cache_marker}"
fi

echo "==> Done."
