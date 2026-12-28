#!/usr/bin/env bash
set -euo pipefail

# Cross-platform static verification for PA-427 (macOS PaidRelease isolation,
# plists, entitlements, PrivacyInfo.xcprivacy, project.yml, and release scripts).
#
# Safe to run on both Linux and macOS (performs zero signing, zero notarization,
# and requires zero Apple credentials).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo "==> 1. Shell syntax checks (bash -n)"
for script in \
  "${SCRIPT_DIR}/archive-macos-release.sh" \
  "${SCRIPT_DIR}/build-macos.sh" \
  "${SCRIPT_DIR}/test-macos.sh" \
  "${SCRIPT_DIR}/archive-testflight.sh" \
  "${SCRIPT_DIR}/generate.sh" \
  "${SCRIPT_DIR}/verify-macos-paid-config.sh"; do
  bash -n "$script"
done

if command -v shellcheck >/dev/null 2>&1; then
  echo "==> 1b. shellcheck on archive-macos-release.sh & verify-macos-paid-config.sh"
  shellcheck -x "${SCRIPT_DIR}/archive-macos-release.sh" "${SCRIPT_DIR}/verify-macos-paid-config.sh"
else
  echo "==> 1b. shellcheck not installed; skipped (bash -n passed)"
fi

echo "==> 2. Script CLI guard checks (archive-macos-release.sh)"
HELP_OUT="$("${SCRIPT_DIR}/archive-macos-release.sh" --help)"
for expected in \
  "DEVELOPMENT_TEAM" \
  "NOTARY_KEYCHAIN_PROFILE" \
  "ASC_API_KEY_PATH" \
  "APPLE_APP_SPECIFIC_PASSWORD" \
  "--skip-notarize" \
  "--skip-dmg" \
  "--archive-only"; do
  if ! echo "$HELP_OUT" | grep -Fq -- "$expected"; then
    echo "error: archive-macos-release.sh --help missing expected token: $expected" >&2
    exit 1
  fi
done

if "${SCRIPT_DIR}/archive-macos-release.sh" --definitely-unknown-flag >/dev/null 2>&1; then
  echo "error: archive-macos-release.sh accepted an unknown flag" >&2
  exit 1
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  set +e
  NON_DARWIN_OUT="$("${SCRIPT_DIR}/archive-macos-release.sh" 2>&1)"
  NON_DARWIN_RC=$?
  set -e
  if [[ "$NON_DARWIN_RC" -eq 0 ]]; then
    echo "error: archive-macos-release.sh must refuse non-Darwin execution" >&2
    exit 1
  fi
  if ! echo "$NON_DARWIN_OUT" | grep -Fq "must run on macOS"; then
    echo "error: unexpected non-Darwin error output: $NON_DARWIN_OUT" >&2
    exit 1
  fi
fi

echo "==> 3. Checking zero package.json under apps/ios/"
PKG_FILES="$(find "${IOS_DIR}" -name package.json -print)"
if [[ -n "$PKG_FILES" ]]; then
  echo "error: unexpected package.json under apps/ios/: ${PKG_FILES}" >&2
  exit 1
fi

echo "==> 4. Validating plists, entitlements, PrivacyInfo.xcprivacy, and project.yml invariants"
python3 - "${IOS_DIR}" <<'PY'
import pathlib
import plistlib
import re
import sys

ios_dir = pathlib.Path(sys.argv[1])

def load_plist(rel_path: str) -> dict:
    p = ios_dir / rel_path
    assert p.is_file(), f"missing plist: {p}"
    with p.open("rb") as fh:
        data = plistlib.load(fh)
    assert isinstance(data, dict), f"expected dict root in {rel_path}"
    return data

# 4a. Info.plist vs Info-PaidRelease.plist parity & isolation
mac_free_info = load_plist("MacApp/Info.plist")
mac_paid_info = load_plist("MacApp/Info-PaidRelease.plist")

assert "PocketAgentAppIdentifierPrefix" not in mac_free_info, (
    "Free MacApp/Info.plist must not declare PocketAgentAppIdentifierPrefix"
)
assert mac_paid_info.get("PocketAgentAppIdentifierPrefix") == "$(AppIdentifierPrefix)", (
    "MacApp/Info-PaidRelease.plist must declare PocketAgentAppIdentifierPrefix = $(AppIdentifierPrefix)"
)
assert mac_paid_info.get("ITSAppUsesNonExemptEncryption") is False, (
    "MacApp/Info-PaidRelease.plist must set ITSAppUsesNonExemptEncryption = false"
)
for key, val in mac_free_info.items():
    assert mac_paid_info.get(key) == val, (
        f"MacApp/Info-PaidRelease.plist diverged from MacApp/Info.plist on key {key!r}"
    )

# 4b. Mac PaidRelease entitlements
mac_ent = load_plist("MacApp/PocketAgentMac-PaidRelease.entitlements")
assert mac_ent.get("com.apple.security.app-sandbox") is True
assert mac_ent.get("com.apple.security.network.client") is True
assert mac_ent.get("com.apple.security.files.user-selected.read-write") is True
assert mac_ent.get("com.apple.security.device.microphone") is True
assert mac_ent.get("com.apple.security.device.audio-input") is True
assert mac_ent.get("com.apple.security.application-groups") == ["group.com.shifamily.pocketagent"]
assert mac_ent.get("keychain-access-groups") == ["$(AppIdentifierPrefix)com.shifamily.pocketagent.shared"]

for forbidden_key in (
    "com.apple.security.get-task-allow",
    "com.apple.security.cs.disable-library-validation",
    "com.apple.security.cs.allow-unsigned-executable-memory",
    "aps-environment",
    "com.apple.developer.ubiquity-kvstore-identifier",
):
    assert forbidden_key not in mac_ent, f"unexpected entitlement in PA-427 entitlements: {forbidden_key}"

# 4c. Mac PrivacyInfo.xcprivacy
mac_privacy = load_plist("MacApp/PrivacyInfo.xcprivacy")
assert mac_privacy.get("NSPrivacyTracking") is False
assert mac_privacy.get("NSPrivacyTrackingDomains") == []
assert mac_privacy.get("NSPrivacyCollectedDataTypes") == []
api_types = {
    entry["NSPrivacyAccessedAPIType"]: set(entry["NSPrivacyAccessedAPITypeReasons"])
    for entry in mac_privacy.get("NSPrivacyAccessedAPITypes", [])
}
assert {"CA92.1", "1C8F.1"}.issubset(api_types.get("NSPrivacyAccessedAPICategoryUserDefaults", set()))
assert "C617.1" in api_types.get("NSPrivacyAccessedAPICategoryFileTimestamp", set())
assert "35F9.1" in api_types.get("NSPrivacyAccessedAPICategorySystemBootTime", set())

# 4d. ExportOptions-MacPaidRelease.plist.template
export_tpl = load_plist("Resources/ExportOptions-MacPaidRelease.plist.template")
assert export_tpl.get("destination") == "export"
assert export_tpl.get("method") == "developer-id"
assert export_tpl.get("signingStyle") == "__SIGNING_STYLE__"
assert export_tpl.get("teamID") == "__APPLE_TEAM_ID__"
assert export_tpl.get("stripSwiftSymbols") is True

# 4e. project.yml structural isolation checks
project_text = (ios_dir / "project.yml").read_text(encoding="utf-8")
assert "SUPPORTS_MACCATALYST: NO" in project_text

def extract_block(text: str, header: str, next_pattern: str) -> str:
    m = re.search(rf"^{re.escape(header)}\n(.*?)(?=^{next_pattern}|\Z)", text, flags=re.M | re.S)
    assert m, f"missing section {header!r} in project.yml"
    return m.group(1)

free_mac_block = extract_block(project_text, "  PocketAgentMac:", r"  [A-Za-z0-9_]+:|^schemes:")
paid_mac_block = extract_block(project_text, "  PocketAgentMacPaid:", r"  [A-Za-z0-9_]+:|^schemes:")
schemes_text = project_text.split("\nschemes:\n", 1)[1]
free_mac_scheme = extract_block(schemes_text, "  PocketAgentMac:", r"  [A-Za-z0-9_]+:")
paid_mac_scheme = extract_block(schemes_text, "  PocketAgentMacPaid:", r"  [A-Za-z0-9_]+:")

# Free PocketAgentMac invariants
assert "INFOPLIST_FILE: MacApp/Info.plist" in free_mac_block
assert "ENABLE_HARDENED_RUNTIME: NO" in free_mac_block
assert "ENABLE_APP_SANDBOX: NO" in free_mac_block
assert "CODE_SIGN_ENTITLEMENTS" not in free_mac_block
for excluded in ("Info-PaidRelease.plist", "PocketAgentMac-PaidRelease.entitlements", "PrivacyInfo.xcprivacy"):
    assert f"- {excluded}" in free_mac_block, f"PocketAgentMac must exclude {excluded}"

# Paid PocketAgentMacPaid invariants
assert "INFOPLIST_FILE: MacApp/Info-PaidRelease.plist" in paid_mac_block
assert "path: MacApp/PrivacyInfo.xcprivacy" in paid_mac_block
assert "ENABLE_HARDENED_RUNTIME: YES" in paid_mac_block
assert "ENABLE_APP_SANDBOX: YES" in paid_mac_block
assert "CODE_SIGN_ENTITLEMENTS: MacApp/PocketAgentMac-PaidRelease.entitlements" in paid_mac_block
assert "CODE_SIGN_INJECT_BASE_ENTITLEMENTS: NO" in paid_mac_block
assert "FreeDev:\n          DEVELOPMENT_TEAM: \"\"\n        FreeRelease:\n          DEVELOPMENT_TEAM: \"\"\n        PaidRelease:" in paid_mac_block

# Verify no hardcoded 10-char Team IDs in project.yml
for line in project_text.splitlines():
    if "DEVELOPMENT_TEAM:" in line:
        assert 'DEVELOPMENT_TEAM: ""' in line, f"DEVELOPMENT_TEAM must stay empty in project.yml: {line}"

# Schemes check
assert "config: FreeDev" in free_mac_scheme
assert "config: FreeRelease" in free_mac_scheme
assert "PaidRelease" not in free_mac_scheme
assert "PocketAgentMacPaid: all" in paid_mac_scheme
assert "run:\n      config: PaidRelease" in paid_mac_scheme
assert "archive:\n      config: PaidRelease" in paid_mac_scheme

# Ensure no real-looking credentials in script or templates
for rel in (
    "MacApp/PocketAgentMac-PaidRelease.entitlements",
    "MacApp/Info-PaidRelease.plist",
    "Resources/ExportOptions-MacPaidRelease.plist.template",
    "scripts/archive-macos-release.sh",
):
    content = (ios_dir / rel).read_text(encoding="utf-8")
    assert "BEGIN PRIVATE KEY" not in content, f"private key marker found in {rel}"
    assert "BEGIN EC PRIVATE KEY" not in content, f"EC private key marker found in {rel}"

print("All PA-427 plist, entitlements, privacy manifest, and project.yml assertions passed.")
PY

echo "==> PA-427 static & script verification PASSED."
