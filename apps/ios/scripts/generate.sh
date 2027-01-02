#!/usr/bin/env bash
set -euo pipefail

# Generate apps/ios/PocketAgent.xcodeproj from project.yml using XcodeGen.
# Intended for macOS (Xcode) builds and real-device installs (including free
# Personal Team signing via the FreeDev configuration).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${IOS_DIR}/../.." && pwd)"

if ! command -v xcodegen >/dev/null 2>&1; then
  echo "error: xcodegen is not installed. Install it on macOS with: brew install xcodegen" >&2
  exit 1
fi

# shellcheck source=resolve-build-metadata.sh
source "${SCRIPT_DIR}/resolve-build-metadata.sh"
resolve_pocketagent_build_metadata "${REPO_ROOT}"
write_pocketagent_build_metadata_xcconfig "${IOS_DIR}"

mkdir -p "${IOS_DIR}/Sources/PocketAgentUI/Resources/RichRenderers"
if [[ -x "${SCRIPT_DIR}/stage-macos-renderers.sh" ]]; then
  "${SCRIPT_DIR}/stage-macos-renderers.sh" --if-available
fi

cd "${IOS_DIR}"
xcodegen generate --spec "${IOS_DIR}/project.yml" --project "${IOS_DIR}"

echo "Generated ${IOS_DIR}/PocketAgent.xcodeproj"
