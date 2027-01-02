#!/usr/bin/env bash
set -euo pipefail

# Cross-platform static verification for PA-427, PA-428 & PA-429 (macOS PaidRelease
# isolation, embedded Desktop WidgetKit & Share extensions, PaidRelease iCloud KVS &
# APNs entitlements/guards, plists, PrivacyInfo.xcprivacy, project.yml, Package.swift,
# and release scripts).
#
# Safe to run on both Linux and macOS (performs zero signing, zero notarization,
# and requires zero Apple credentials).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo "==> 1. Shell syntax checks (bash -n)"
for script in \
  "${SCRIPT_DIR}/archive-macos-release.sh" \
  "${SCRIPT_DIR}/build-ios-ipa.sh" \
  "${SCRIPT_DIR}/build-macos.sh" \
  "${SCRIPT_DIR}/install-device.sh" \
  "${SCRIPT_DIR}/resolve-build-metadata.sh" \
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
  "APNS_RELAY_URL" \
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

# 4a. Info.plist vs Info-PaidRelease.plist parity & isolation (macOS + iOS, PA-464)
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

ios_free_info = load_plist("Resources/Info.plist")
ios_paid_info = load_plist("Resources/Info-PaidRelease.plist")
ios_xtool_info = load_plist("Resources/Info-xtool.plist")
for rel_name, plist_data in (
    ("Resources/Info.plist", ios_free_info),
    ("Resources/Info-PaidRelease.plist", ios_paid_info),
    ("MacApp/Info.plist", mac_free_info),
    ("MacApp/Info-PaidRelease.plist", mac_paid_info),
):
    assert plist_data.get("CFBundleShortVersionString") == "$(MARKETING_VERSION)", (
        f"{rel_name} must keep CFBundleShortVersionString = $(MARKETING_VERSION)"
    )
    assert plist_data.get("CFBundleVersion") == "$(CURRENT_PROJECT_VERSION)", (
        f"{rel_name} must keep CFBundleVersion = $(CURRENT_PROJECT_VERSION)"
    )
    assert plist_data.get("PocketAgentGitSha") == "$(POCKETAGENT_GIT_SHA)", (
        f"{rel_name} must declare PocketAgentGitSha = $(POCKETAGENT_GIT_SHA)"
    )
    assert plist_data.get("PocketAgentBuildTime") == "$(POCKETAGENT_BUILD_TIME)", (
        f"{rel_name} must declare PocketAgentBuildTime = $(POCKETAGENT_BUILD_TIME)"
    )

for key, val in ios_free_info.items():
    assert ios_paid_info.get(key) == val, (
        f"Resources/Info-PaidRelease.plist diverged from Resources/Info.plist on key {key!r}"
    )

xtool_literal_keys = {
    "CFBundleShortVersionString",
    "CFBundleVersion",
    "PocketAgentGitSha",
    "PocketAgentBuildTime",
}
assert set(ios_xtool_info.keys()) == set(ios_free_info.keys()), (
    "Resources/Info-xtool.plist keys diverged from Resources/Info.plist"
)
for key, val in ios_free_info.items():
    if key in xtool_literal_keys:
        assert isinstance(ios_xtool_info[key], str) and "$(" not in ios_xtool_info[key], (
            f"Resources/Info-xtool.plist key {key!r} must not contain Xcode $(...) placeholders"
        )
    else:
        assert ios_xtool_info.get(key) == val, (
            f"Resources/Info-xtool.plist diverged from Resources/Info.plist on key {key!r}"
        )

build_meta_xcconfig = (ios_dir / "Resources/BuildMetadata.xcconfig").read_text(encoding="utf-8")
assert "POCKETAGENT_GIT_SHA = dev" in build_meta_xcconfig
assert "POCKETAGENT_BUILD_TIME =" in build_meta_xcconfig

# 4b. Mac PaidRelease entitlements (PA-427 + PA-429: Sandbox, App Group, Keychain, APNs, iCloud KVS)
mac_ent = load_plist("MacApp/PocketAgentMac-PaidRelease.entitlements")
assert mac_ent.get("com.apple.security.app-sandbox") is True
assert mac_ent.get("com.apple.security.network.client") is True
assert mac_ent.get("com.apple.security.files.user-selected.read-write") is True
assert mac_ent.get("com.apple.security.device.microphone") is True
assert mac_ent.get("com.apple.security.device.audio-input") is True
assert mac_ent.get("com.apple.security.application-groups") == ["group.com.shifamily.pocketagent"]
assert mac_ent.get("keychain-access-groups") == ["$(AppIdentifierPrefix)com.shifamily.pocketagent.shared"]
# PA-429: macOS APNs uses `com.apple.developer.aps-environment` (production) and shares the
# iCloud KVS identifier `$(TeamIdentifierPrefix)com.shifamily.pocketagent` with iOS PaidRelease.
assert mac_ent.get("com.apple.developer.aps-environment") == "production", (
    "MacApp/PocketAgentMac-PaidRelease.entitlements must set com.apple.developer.aps-environment = production"
)
assert mac_ent.get("com.apple.developer.usernotifications.time-sensitive") is True, (
    "MacApp/PocketAgentMac-PaidRelease.entitlements must enable com.apple.developer.usernotifications.time-sensitive"
)
assert mac_ent.get("com.apple.developer.ubiquity-kvstore-identifier") == "$(TeamIdentifierPrefix)com.shifamily.pocketagent", (
    "MacApp/PocketAgentMac-PaidRelease.entitlements must share $(TeamIdentifierPrefix)com.shifamily.pocketagent with iOS"
)

for forbidden_key in (
    "com.apple.security.get-task-allow",
    "com.apple.security.cs.disable-library-validation",
    "com.apple.security.cs.allow-unsigned-executable-memory",
    # Bare `aps-environment` is iOS-only; macOS must use `com.apple.developer.aps-environment`.
    "aps-environment",
):
    assert forbidden_key not in mac_ent, f"unexpected entitlement in PaidRelease macOS entitlements: {forbidden_key}"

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

# 4d. PA-428 macOS WidgetKit & Share Extension plists, entitlements, and privacy manifests
mac_widget_info = load_plist("Extensions/MacWidgetExtension/Info.plist")
assert mac_widget_info.get("PocketAgentAppIdentifierPrefix") == "$(AppIdentifierPrefix)"
assert mac_widget_info.get("LSMinimumSystemVersion") == "$(MACOSX_DEPLOYMENT_TARGET)"
assert mac_widget_info.get("NSAppTransportSecurity", {}).get("NSAllowsLocalNetworking") is True
assert mac_widget_info.get("NSExtension", {}).get("NSExtensionPointIdentifier") == "com.apple.widgetkit-extension"

mac_share_info = load_plist("Extensions/MacShareExtension/Info.plist")
assert mac_share_info.get("PocketAgentAppIdentifierPrefix") == "$(AppIdentifierPrefix)"
assert mac_share_info.get("LSMinimumSystemVersion") == "$(MACOSX_DEPLOYMENT_TARGET)"
assert mac_share_info.get("NSAppTransportSecurity", {}).get("NSAllowsLocalNetworking") is True
share_ns_ext = mac_share_info.get("NSExtension", {})
assert share_ns_ext.get("NSExtensionPointIdentifier") == "com.apple.share-services"
assert share_ns_ext.get("NSExtensionPrincipalClass") == "MacShareViewController"
share_vc_swift = (ios_dir / "Extensions/MacShareExtension/MacShareViewController.swift").read_text(encoding="utf-8")
assert "@objc(MacShareViewController)" in share_vc_swift, (
    "MacShareViewController.swift must declare @objc(MacShareViewController) matching Info.plist NSExtensionPrincipalClass"
)
assert "MacSharedAppLockStateChecker" in share_vc_swift
activation_rule = share_ns_ext.get("NSExtensionAttributes", {}).get("NSExtensionActivationRule", {})
assert activation_rule.get("NSExtensionActivationSupportsWebURLWithMaxCount") == 1
assert activation_rule.get("NSExtensionActivationSupportsWebPageWithMaxCount") == 1
assert activation_rule.get("NSExtensionActivationSupportsText") is True
assert activation_rule.get("NSExtensionActivationSupportsImageWithMaxCount") == 5
assert activation_rule.get("NSExtensionActivationSupportsFileWithMaxCount") == 5

for ext_ent_path in (
    "Extensions/MacWidgetExtension/MacWidgetExtension.entitlements",
    "Extensions/MacShareExtension/MacShareExtension.entitlements",
):
    ext_ent = load_plist(ext_ent_path)
    assert ext_ent.get("com.apple.security.app-sandbox") is True, f"{ext_ent_path}: missing app-sandbox"
    assert ext_ent.get("com.apple.security.network.client") is True, f"{ext_ent_path}: missing network.client"
    assert ext_ent.get("com.apple.security.application-groups") == ["group.com.shifamily.pocketagent"]
    assert ext_ent.get("keychain-access-groups") == ["$(AppIdentifierPrefix)com.shifamily.pocketagent.shared"]
    for forbidden_key in (
        "com.apple.security.get-task-allow",
        "com.apple.security.cs.disable-library-validation",
        "com.apple.security.cs.allow-unsigned-executable-memory",
        "aps-environment",
        "com.apple.developer.aps-environment",
        "com.apple.developer.usernotifications.time-sensitive",
        "com.apple.developer.ubiquity-kvstore-identifier",
        "com.apple.security.device.microphone",
        "com.apple.security.device.camera",
    ):
        assert forbidden_key not in ext_ent, f"unexpected entitlement {forbidden_key} in {ext_ent_path}"

for ext_privacy_path in (
    "Extensions/MacWidgetExtension/PrivacyInfo.xcprivacy",
    "Extensions/MacShareExtension/PrivacyInfo.xcprivacy",
):
    ext_privacy = load_plist(ext_privacy_path)
    assert ext_privacy.get("NSPrivacyTracking") is False
    assert ext_privacy.get("NSPrivacyTrackingDomains") == []
    assert ext_privacy.get("NSPrivacyCollectedDataTypes") == []
    ext_api_types = {
        entry["NSPrivacyAccessedAPIType"]: set(entry["NSPrivacyAccessedAPITypeReasons"])
        for entry in ext_privacy.get("NSPrivacyAccessedAPITypes", [])
    }
    assert {"CA92.1", "1C8F.1"}.issubset(ext_api_types.get("NSPrivacyAccessedAPICategoryUserDefaults", set()))
    assert "C617.1" in ext_api_types.get("NSPrivacyAccessedAPICategoryFileTimestamp", set())

# 4e. ExportOptions-MacPaidRelease.plist.template
export_tpl = load_plist("Resources/ExportOptions-MacPaidRelease.plist.template")
assert export_tpl.get("destination") == "export"
assert export_tpl.get("method") == "developer-id"
assert export_tpl.get("signingStyle") == "__SIGNING_STYLE__"
assert export_tpl.get("teamID") == "__APPLE_TEAM_ID__"
assert export_tpl.get("stripSwiftSymbols") is True

# 4f. project.yml structural isolation checks
project_text = (ios_dir / "project.yml").read_text(encoding="utf-8")
assert "SUPPORTS_MACCATALYST: NO" in project_text

def extract_block(text: str, header: str, next_pattern: str) -> str:
    m = re.search(rf"^{re.escape(header)}\n(.*?)(?=^{next_pattern}|\Z)", text, flags=re.M | re.S)
    assert m, f"missing section {header!r} in project.yml"
    return m.group(1)

ios_free_block = extract_block(project_text, "  PocketAgent:", r"  [A-Za-z0-9_]+:|^schemes:")
ios_paid_block = extract_block(project_text, "  PocketAgentPaid:", r"  [A-Za-z0-9_]+:|^schemes:")
core_mac_block = extract_block(project_text, "  PocketAgentCoreMac:", r"  [A-Za-z0-9_]+:|^schemes:")
free_mac_block = extract_block(project_text, "  PocketAgentMac:", r"  [A-Za-z0-9_]+:|^schemes:")
mac_widgets_block = extract_block(project_text, "  PocketAgentMacWidgetsExtension:", r"  [A-Za-z0-9_]+:|^schemes:")
mac_share_block = extract_block(project_text, "  PocketAgentMacShareExtension:", r"  [A-Za-z0-9_]+:|^schemes:")
paid_mac_block = extract_block(project_text, "  PocketAgentMacPaid:", r"  [A-Za-z0-9_]+:|^schemes:")
schemes_text = project_text.split("\nschemes:\n", 1)[1]
free_mac_scheme = extract_block(schemes_text, "  PocketAgentMac:", r"  [A-Za-z0-9_]+:")
paid_mac_scheme = extract_block(schemes_text, "  PocketAgentMacPaid:", r"  [A-Za-z0-9_]+:")

# PocketAgentCoreMac extension safety
assert "APPLICATION_EXTENSION_API_ONLY: YES" in core_mac_block

# Free PocketAgentMac invariants (zero paid entitlements, zero extensions, zero WidgetKit)
assert "INFOPLIST_FILE: MacApp/Info.plist" in free_mac_block
assert "ENABLE_HARDENED_RUNTIME: NO" in free_mac_block
assert "ENABLE_APP_SANDBOX: NO" in free_mac_block
assert "CODE_SIGN_ENTITLEMENTS" not in free_mac_block
for forbidden_in_free in (
    "PocketAgentMacWidgetsExtension",
    "PocketAgentMacShareExtension",
    "MacWidgetExtension",
    "MacShareExtension",
    "WidgetKit.framework",
):
    assert forbidden_in_free not in free_mac_block, f"Free PocketAgentMac must not reference {forbidden_in_free}"
for excluded in ("Info-PaidRelease.plist", "PocketAgentMac-PaidRelease.entitlements", "PrivacyInfo.xcprivacy"):
    assert f"- {excluded}" in free_mac_block, f"PocketAgentMac must exclude {excluded}"

# iOS targets must not reference macOS extensions
for ios_name, ios_block in (("PocketAgent", ios_free_block), ("PocketAgentPaid", ios_paid_block)):
    for forbidden_mac in ("PocketAgentMacWidgetsExtension", "PocketAgentMacShareExtension", "MacWidgetExtension", "MacShareExtension"):
        assert forbidden_mac not in ios_block, f"iOS target {ios_name} must not reference {forbidden_mac}"

# macOS Widgets Extension invariants
assert "type: app-extension" in mac_widgets_block
assert "platform: macOS" in mac_widgets_block
assert "PRODUCT_BUNDLE_IDENTIFIER: com.shifamily.pocketagent.macos.widgets" in mac_widgets_block
assert "INFOPLIST_FILE: Extensions/MacWidgetExtension/Info.plist" in mac_widgets_block
assert "path: Extensions/MacWidgetExtension/PrivacyInfo.xcprivacy" in mac_widgets_block
assert "path: MacApp/Platform/MacSharedKeychain.swift" in mac_widgets_block
assert "APPLICATION_EXTENSION_API_ONLY: YES" in mac_widgets_block
assert "CODE_SIGN_ENTITLEMENTS: Extensions/MacWidgetExtension/MacWidgetExtension.entitlements" in mac_widgets_block
assert "ENABLE_HARDENED_RUNTIME: YES" in mac_widgets_block
assert "ENABLE_APP_SANDBOX: YES" in mac_widgets_block
assert "CODE_SIGN_INJECT_BASE_ENTITLEMENTS: NO" in mac_widgets_block

# macOS Share Extension invariants
assert "type: app-extension" in mac_share_block
assert "platform: macOS" in mac_share_block
assert "PRODUCT_BUNDLE_IDENTIFIER: com.shifamily.pocketagent.macos.share" in mac_share_block
assert "INFOPLIST_FILE: Extensions/MacShareExtension/Info.plist" in mac_share_block
assert "path: Extensions/MacShareExtension/PrivacyInfo.xcprivacy" in mac_share_block
assert "path: MacApp/Platform/MacSharedKeychain.swift" in mac_share_block
assert "APPLICATION_EXTENSION_API_ONLY: YES" in mac_share_block
assert "CODE_SIGN_ENTITLEMENTS: Extensions/MacShareExtension/MacShareExtension.entitlements" in mac_share_block
assert "ENABLE_HARDENED_RUNTIME: YES" in mac_share_block
assert "ENABLE_APP_SANDBOX: YES" in mac_share_block
assert "CODE_SIGN_INJECT_BASE_ENTITLEMENTS: NO" in mac_share_block

# Paid PocketAgentMacPaid invariants (embeds BOTH macOS extensions strictly under PaidRelease)
assert "INFOPLIST_FILE: MacApp/Info-PaidRelease.plist" in paid_mac_block
assert "path: MacApp/PrivacyInfo.xcprivacy" in paid_mac_block
assert "ENABLE_HARDENED_RUNTIME: YES" in paid_mac_block
assert "ENABLE_APP_SANDBOX: YES" in paid_mac_block
assert "CODE_SIGN_ENTITLEMENTS: MacApp/PocketAgentMac-PaidRelease.entitlements" in paid_mac_block
assert "CODE_SIGN_INJECT_BASE_ENTITLEMENTS: NO" in paid_mac_block
assert "FreeDev:\n          DEVELOPMENT_TEAM: \"\"\n        FreeRelease:\n          DEVELOPMENT_TEAM: \"\"\n        PaidRelease:" in paid_mac_block
assert "- target: PocketAgentMacWidgetsExtension\n        embed: true\n        codeSign: true" in paid_mac_block
assert "- target: PocketAgentMacShareExtension\n        embed: true\n        codeSign: true" in paid_mac_block
assert "- sdk: WidgetKit.framework" in paid_mac_block

# Package.swift isolation (zero macOS app / extensions)
pkg_swift = (ios_dir / "Package.swift").read_text(encoding="utf-8")
for forbidden_pkg in ("MacWidgetExtension", "MacShareExtension", "PocketAgentMac", "MacApp"):
    assert forbidden_pkg not in pkg_swift, f"Package.swift must not reference {forbidden_pkg}"

# Static safety invariant: widget extension must never contain Approve/Deny resolution code
widget_swift = (ios_dir / "Extensions/MacWidgetExtension/PocketAgentMacStatusWidget.swift").read_text(encoding="utf-8")
assert "WidgetSummaryRefreshCoordinator" in widget_swift
assert "MacSharedSessionKeychain" in widget_swift
assert "MacSharedAppLockStateChecker" in widget_swift
for forbidden_widget_token in ("resolveApproval", "approvalAllow", "approvalDeny", "POST /api/permissions"):
    assert forbidden_widget_token not in widget_swift, f"Widget extension must never contain {forbidden_widget_token}"

# PA-429 static source isolation: every non-comment reference to NSUbiquitousKeyValueStore or
# registerForRemoteNotifications in MacApp must sit strictly inside `#if PAID_RELEASE`, and
# zero references may appear in macOS extension targets.
def assert_paid_release_guarded(swift_path: pathlib.Path, guarded_tokens: tuple[str, ...]) -> None:
    cond_stack: list[tuple[str, bool]] = []  # (directive_expr, is_in_else_branch)
    in_block_comment = False
    for lineno, raw_line in enumerate(swift_path.read_text(encoding="utf-8").splitlines(), start=1):
        line = raw_line
        if in_block_comment:
            end_idx = line.find("*/")
            if end_idx == -1:
                continue
            line = line[end_idx + 2 :]
            in_block_comment = False
        while "/*" in line:
            start_idx = line.index("/*")
            end_idx = line.find("*/", start_idx + 2)
            if end_idx == -1:
                line = line[:start_idx]
                in_block_comment = True
                break
            line = line[:start_idx] + line[end_idx + 2 :]
        code = line.split("//", 1)[0].strip()
        if not code:
            continue
        if code.startswith("#if "):
            cond_stack.append((code[4:].strip(), False))
            continue
        if code.startswith("#elseif "):
            if cond_stack:
                cond_stack[-1] = (code[8:].strip(), False)
            continue
        if code == "#else":
            if cond_stack:
                expr, _ = cond_stack[-1]
                cond_stack[-1] = (expr, True)
            continue
        if code.startswith("#endif"):
            if cond_stack:
                cond_stack.pop()
            continue
        in_paid_branch = any(
            ("PAID_RELEASE" in expr) and (not is_else) for expr, is_else in cond_stack
        )
        for token in guarded_tokens:
            if token in code:
                assert in_paid_branch, (
                    f"{swift_path.relative_to(ios_dir)}:{lineno} references {token!r} outside #if PAID_RELEASE"
                )

mac_paid_tokens = ("NSUbiquitousKeyValueStore", "registerForRemoteNotifications")
mac_app_swift_files = sorted((ios_dir / "MacApp").rglob("*.swift"))
assert mac_app_swift_files, "expected MacApp Swift sources"
found_kvs_in_mac = False
found_apns_in_mac = False
for swift_file in mac_app_swift_files:
    assert_paid_release_guarded(swift_file, mac_paid_tokens)
    text = swift_file.read_text(encoding="utf-8")
    if "NSUbiquitousKeyValueStore" in text:
        found_kvs_in_mac = True
    if "registerForRemoteNotifications" in text:
        found_apns_in_mac = True
assert found_kvs_in_mac, "expected PaidRelease-guarded NSUbiquitousKeyValueStore usage in MacApp"
assert found_apns_in_mac, "expected PaidRelease-guarded registerForRemoteNotifications usage in MacApp"

for ext_dir in ("Extensions/MacWidgetExtension", "Extensions/MacShareExtension"):
    for swift_file in sorted((ios_dir / ext_dir).rglob("*.swift")):
        text = swift_file.read_text(encoding="utf-8")
        for token in mac_paid_tokens:
            assert token not in text, f"{swift_file.relative_to(ios_dir)} must not reference {token}"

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

# Ensure no real-looking credentials in scripts, plists, entitlements, or templates
for rel in (
    "MacApp/PocketAgentMac-PaidRelease.entitlements",
    "MacApp/Info-PaidRelease.plist",
    "Extensions/MacWidgetExtension/Info.plist",
    "Extensions/MacWidgetExtension/MacWidgetExtension.entitlements",
    "Extensions/MacShareExtension/Info.plist",
    "Extensions/MacShareExtension/MacShareExtension.entitlements",
    "Resources/ExportOptions-MacPaidRelease.plist.template",
    "scripts/archive-macos-release.sh",
):
    content = (ios_dir / rel).read_text(encoding="utf-8")
    assert "BEGIN PRIVATE KEY" not in content, f"private key marker found in {rel}"
    assert "BEGIN EC PRIVATE KEY" not in content, f"EC private key marker found in {rel}"

print("All PA-427, PA-428 & PA-429 plist, entitlements, privacy manifest, extension, source-guard, and project.yml assertions passed.")
PY

echo "==> PA-427, PA-428 & PA-429 static & script verification PASSED."
