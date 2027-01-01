#!/usr/bin/env bash
set -euo pipefail

# Stage offline Mermaid and KaTeX renderer bundles for PocketAgent Android (PA-451)
# from `apps/web/node_modules` into gitignored `apps/android/app/src/main/assets/rich-renderers/`.
#
# Why a staging script instead of committing vendor blobs:
# - `mermaid.min.js` is ~5.7 MB minified and already pinned in `apps/web/package.json`.
# - `katex-inlined.min.css` embeds KaTeX's `.woff2` fonts as `data:font/woff2;base64,...`
#   so the sandboxed Android WebView runs with opaque `null` baseURL, `font-src data:`,
#   `blockNetworkLoads = true`, and zero `file://` or network access.
#
# Usage:
#   apps/android/scripts/stage-android-renderers.sh                 # fail if node_modules missing
#   apps/android/scripts/stage-android-renderers.sh --if-available  # warn and skip if not installed
#   apps/android/scripts/stage-android-renderers.sh --force         # always rewrite outputs

IF_AVAILABLE=0
FORCE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --if-available)
      IF_AVAILABLE=1
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    -h|--help)
      sed -n '4,17p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${ANDROID_DIR}/../.." && pwd)"

if [[ -n "${POCKETAGENT_WEB_NODE_MODULES:-}" ]]; then
  WEB_NM="${POCKETAGENT_WEB_NODE_MODULES}"
elif [[ -d "${REPO_ROOT}/apps/web/node_modules" ]]; then
  WEB_NM="${REPO_ROOT}/apps/web/node_modules"
else
  # Worktree fallback: reuse apps/web/node_modules from the main checkout when present.
  GIT_COMMON_DIR="$(git -C "${REPO_ROOT}" rev-parse --git-common-dir 2>/dev/null || true)"
  if [[ -n "${GIT_COMMON_DIR}" ]]; then
    if [[ "${GIT_COMMON_DIR}" = /* ]]; then
      COMMON_REPO_ROOT="$(cd "${GIT_COMMON_DIR}/.." 2>/dev/null && pwd || true)"
    else
      COMMON_REPO_ROOT="$(cd "${REPO_ROOT}/${GIT_COMMON_DIR}/.." 2>/dev/null && pwd || true)"
    fi
    if [[ -n "${COMMON_REPO_ROOT}" && -d "${COMMON_REPO_ROOT}/apps/web/node_modules" ]]; then
      WEB_NM="${COMMON_REPO_ROOT}/apps/web/node_modules"
    else
      WEB_NM="${REPO_ROOT}/apps/web/node_modules"
    fi
  else
    WEB_NM="${REPO_ROOT}/apps/web/node_modules"
  fi
fi

OUT_DIR="${ANDROID_DIR}/app/src/main/assets/rich-renderers"
MERMAID_SRC="${WEB_NM}/mermaid/dist/mermaid.min.js"
KATEX_JS_SRC="${WEB_NM}/katex/dist/katex.min.js"
KATEX_CSS_SRC="${WEB_NM}/katex/dist/katex.min.css"
KATEX_FONTS_DIR="${WEB_NM}/katex/dist/fonts"

if [[ ! -f "$MERMAID_SRC" || ! -f "$KATEX_JS_SRC" || ! -f "$KATEX_CSS_SRC" || ! -d "$KATEX_FONTS_DIR" ]]; then
  MSG="Mermaid/KaTeX assets not found under ${WEB_NM} (run 'pnpm install' at repo root to bundle offline Android diagram & math renderers; native chat will fall back cleanly to monospaced source until staged)."
  if [[ "$IF_AVAILABLE" == "1" ]]; then
    echo "note: ${MSG}"
    exit 0
  fi
  echo "error: ${MSG}" >&2
  exit 1
fi

MERMAID_OUT="${OUT_DIR}/mermaid.min.js"
KATEX_JS_OUT="${OUT_DIR}/katex.min.js"
KATEX_CSS_OUT="${OUT_DIR}/katex-inlined.min.css"

if [[ "$FORCE" == "0" && -s "$MERMAID_OUT" && -s "$KATEX_JS_OUT" && -s "$KATEX_CSS_OUT" \
      && "$MERMAID_OUT" -nt "$MERMAID_SRC" \
      && "$KATEX_JS_OUT" -nt "$KATEX_JS_SRC" \
      && "$KATEX_CSS_OUT" -nt "$KATEX_CSS_SRC" ]]; then
  echo "Offline Android rich renderers already up to date in ${OUT_DIR}."
  exit 0
fi

mkdir -p "$OUT_DIR"

cp "$MERMAID_SRC" "${MERMAID_OUT}.tmp" && mv -f "${MERMAID_OUT}.tmp" "$MERMAID_OUT"
cp "$KATEX_JS_SRC" "${KATEX_JS_OUT}.tmp" && mv -f "${KATEX_JS_OUT}.tmp" "$KATEX_JS_OUT"

# Build a self-contained CSS file with KaTeX woff2 fonts embedded as data URIs
# (dropping redundant .woff / .ttf entries since Android API 31+ WebView supports woff2).
python3 - "$KATEX_CSS_SRC" "$KATEX_FONTS_DIR" "${KATEX_CSS_OUT}.tmp" <<'PY'
import base64
import pathlib
import re
import sys

css_path = pathlib.Path(sys.argv[1])
fonts_dir = pathlib.Path(sys.argv[2])
out_path = pathlib.Path(sys.argv[3])

css = css_path.read_text(encoding="utf-8")

def rewrite_font_face(match: re.Match) -> str:
    block = match.group(0)
    woff2_match = re.search(r'url\(fonts/([A-Za-z0-9_.-]+\.woff2)\)', block)
    if not woff2_match:
        return block
    font_name = woff2_match.group(1)
    font_file = fonts_dir / font_name
    if not font_file.is_file():
        return block
    b64 = base64.b64encode(font_file.read_bytes()).decode("ascii")
    data_src = f'src:url(data:font/woff2;base64,{b64}) format("woff2")'
    return re.sub(r'src:[^;{}]+', data_src, block, count=1)

rewritten = re.sub(r'@font-face\{[^}]+\}', rewrite_font_face, css)
assert "url(fonts/" not in rewritten, "Unrewritten relative font URL remained in katex-inlined.min.css"
out_path.write_text(rewritten, encoding="utf-8")
PY
mv -f "${KATEX_CSS_OUT}.tmp" "$KATEX_CSS_OUT"

echo "Staged offline Android rich renderers in ${OUT_DIR}:"
ls -lh "$MERMAID_OUT" "$KATEX_JS_OUT" "$KATEX_CSS_OUT"
