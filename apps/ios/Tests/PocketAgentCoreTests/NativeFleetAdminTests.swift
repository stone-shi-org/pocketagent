import XCTest
@testable import PocketAgentCore

final class NativeFleetAdminTests: XCTestCase {

    // MARK: - 1. PA-224 Pending Device Approval Decoding, Formatting & Explicit Confirmation Gating

    func testDeviceCodeFormattingUserAgentLabelAndCountdown() {
        XCTAssertEqual(DeviceApprovalCodeFormatter.format("ab12cd34"), "AB12-CD34")
        XCTAssertEqual(DeviceApprovalCodeFormatter.format("  ab12 - cd34! "), "AB12-CD34")
        XCTAssertEqual(DeviceApprovalCodeFormatter.format("xy99"), "XY99")
        XCTAssertEqual(DeviceApprovalCodeFormatter.format("abcd12349999"), "ABCD-1234")
        XCTAssertTrue(DeviceApprovalCodeFormatter.isComplete("AB12-CD34"))
        XCTAssertFalse(DeviceApprovalCodeFormatter.isComplete("AB12-CD3"))
        XCTAssertTrue(DeviceApprovalCodeFormatter.isLookupReady("AB12"))
        XCTAssertFalse(DeviceApprovalCodeFormatter.isLookupReady("AB1"))

        XCTAssertEqual(
            DeviceApprovalUserAgentParser.summarize("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1"),
            "Safari on iPad"
        )
        XCTAssertEqual(
            DeviceApprovalUserAgentParser.summarize("PocketAgentMac/1.0 (Macintosh; macOS 15.0)"),
            "PocketAgent Mac"
        )
        XCTAssertEqual(
            DeviceApprovalUserAgentParser.summarize("PocketAgent/1.0 (iPhone; iOS 18.0)"),
            "PocketAgent App on iPhone"
        )
        XCTAssertEqual(DeviceApprovalUserAgentParser.summarize(nil), "Unknown device")

        let now: Int64 = 1_735_200_000_000
        XCTAssertEqual(DeviceApprovalCountdown.formatRemaining(expiresAtMs: now + 125_000, nowMs: now), "2:05")
        XCTAssertEqual(DeviceApprovalCountdown.formatRemaining(expiresAtMs: now + 500, nowMs: now), "0:01")
        XCTAssertEqual(DeviceApprovalCountdown.formatRemaining(expiresAtMs: now, nowMs: now), "Expired")
        XCTAssertTrue(DeviceApprovalCountdown.isExpired(expiresAtMs: now, nowMs: now))
        XCTAssertFalse(DeviceApprovalCountdown.isExpired(expiresAtMs: now + 1_000, nowMs: now))
    }

    func testDecodePA224LookupApproveDenyAndActiveSessionsDTOs() throws {
        let lookupJSON = """
        {
          "request": {
            "userCode": "K7NP-4Q2M",
            "userAgent": "Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X) Safari/604.1",
            "ip": "100.64.0.12",
            "createdAt": 1735200000000,
            "expiresAt": 1735200300000
          }
        }
        """
        let lookup = try JSONDecoder().decode(DeviceAuthLookupResponseDTO.self, from: Data(lookupJSON.utf8))
        XCTAssertEqual(lookup.request.userCode, "K7NP-4Q2M")
        XCTAssertEqual(lookup.request.deviceLabel, "Safari on iPad")
        XCTAssertEqual(lookup.request.ip, "100.64.0.12")
        XCTAssertEqual(lookup.request.remainingText(at: 1_735_200_060_000), "4:00")

        let approveJSON = """
        {
          "ok": true,
          "userAgent": "PocketAgentMac/1.0 (Macintosh)",
          "ip": "100.64.0.15",
          "createdAt": 1735200000000,
          "expiresAt": 1735200300000
        }
        """
        let approved = try JSONDecoder().decode(DeviceAuthApproveResponseDTO.self, from: Data(approveJSON.utf8))
        XCTAssertTrue(approved.ok)
        XCTAssertEqual(approved.deviceLabel, "PocketAgent Mac")

        let sessionsJSON = """
        {
          "sessions": [
            {
              "id": "sha256-public-id-001",
              "idPrefix": "a1b2c3d4e5f6",
              "userAgent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) Safari/604.1",
              "createdAt": 1735100000000,
              "lastSeenAt": 1735200000000,
              "expiresAt": 1737792000000,
              "current": true
            }
          ]
        }
        """
        let sessions = try JSONDecoder().decode(AuthSessionListResponseDTO.self, from: Data(sessionsJSON.utf8))
        XCTAssertEqual(sessions.sessions.count, 1)
        XCTAssertEqual(sessions.sessions[0].idPrefix, "a1b2c3d4e5f6")
        XCTAssertEqual(sessions.sessions[0].deviceLabel, "Safari on iPhone")
        XCTAssertTrue(sessions.sessions[0].current)
    }

    func testPA224ConfirmationGateEnforcesHumanBiometricUnlockedAndNonExpired() throws {
        let now: Int64 = 1_735_200_100_000
        let activeRequest = DeviceAuthPendingRequestDTO(
            userCode: "K7NP-4Q2M",
            userAgent: "Safari/604.1 (iPad)",
            ip: "100.64.0.12",
            createdAt: now - 10_000,
            expiresAt: now + 240_000
        )

        // Missing explicit human action -> strictly refused
        XCTAssertEqual(
            DeviceApprovalConfirmationGate.verify(
                request: activeRequest,
                decision: .approve,
                isLocked: false,
                explicitHumanAction: false,
                biometricAuthenticated: true,
                nowMs: now
            ),
            .failure(.explicitHumanConfirmationRequired)
        )

        // Missing biometric (LAContext) confirmation -> strictly refused
        XCTAssertEqual(
            DeviceApprovalConfirmationGate.verify(
                request: activeRequest,
                decision: .approve,
                isLocked: false,
                explicitHumanAction: true,
                biometricAuthenticated: false,
                nowMs: now
            ),
            .failure(.biometricConfirmationRequired)
        )

        // Deny also requires biometric + human confirmation
        XCTAssertEqual(
            DeviceApprovalConfirmationGate.verify(
                request: activeRequest,
                decision: .deny,
                isLocked: false,
                explicitHumanAction: true,
                biometricAuthenticated: false,
                nowMs: now
            ),
            .failure(.biometricConfirmationRequired)
        )

        // App Lock active -> strictly refused
        XCTAssertEqual(
            DeviceApprovalConfirmationGate.verify(
                request: activeRequest,
                decision: .approve,
                isLocked: true,
                explicitHumanAction: true,
                biometricAuthenticated: true,
                nowMs: now
            ),
            .failure(.appLocked)
        )

        // Expired request -> strictly refused (no timeout decays into approval)
        XCTAssertEqual(
            DeviceApprovalConfirmationGate.verify(
                request: activeRequest,
                decision: .approve,
                isLocked: false,
                explicitHumanAction: true,
                biometricAuthenticated: true,
                nowMs: activeRequest.expiresAt
            ),
            .failure(.expiredRequest)
        )

        // All invariants satisfied -> produces confirmation token
        let tokenResult = DeviceApprovalConfirmationGate.verify(
            request: activeRequest,
            decision: .approve,
            isLocked: false,
            explicitHumanAction: true,
            biometricAuthenticated: true,
            nowMs: now
        )
        let token = try XCTUnwrap(try? tokenResult.get())
        XCTAssertEqual(token.userCode, "K7NP-4Q2M")
        XCTAssertEqual(token.decision, .approve)

        // Approve request MUST target root origin (never /h/<hostId>/) and send userCode ONLY in JSON body
        let approveReq = try XCTUnwrap(NativeDeviceApprovalRequestBuilder.approveRequest(
            baseURLString: "https://hub.example.com",
            confirmation: token,
            cookieHeader: "pocketagent_hub_sid=cookie123"
        ))
        XCTAssertEqual(approveReq.httpMethod, "POST")
        XCTAssertEqual(approveReq.url?.absoluteString, "https://hub.example.com/api/auth/device/approve")
        XCTAssertFalse(approveReq.url?.absoluteString.contains("K7NP") ?? true, "Verification code must never appear in URL")
        let bodyObj = try XCTUnwrap(try JSONSerialization.jsonObject(with: try XCTUnwrap(approveReq.httpBody)) as? [String: Any])
        XCTAssertEqual(Array(bodyObj.keys), ["userCode"])
        XCTAssertEqual(bodyObj["userCode"] as? String, "K7NP-4Q2M")

        // Mismatched decision token cannot build a deny request
        XCTAssertNil(NativeDeviceApprovalRequestBuilder.denyRequest(
            baseURLString: "https://hub.example.com",
            confirmation: token,
            cookieHeader: "pocketagent_hub_sid=cookie123"
        ))
    }

    // MARK: - 2. Closed-Enum Agent CLI Validation & Safe Install Payloads

    func testClosedEnumCLIIDValidationRejectsRawExecutablesAndArgv() throws {
        // Closed-enum allowed IDs (strict parity with `INSTALLABLE_AGENT_IDS` in protocol)
        XCTAssertEqual(InstallableAgentCLIID.parse("claude"), .claude)
        XCTAssertEqual(InstallableAgentCLIID.parse("codex"), .codex)
        XCTAssertEqual(InstallableAgentCLIID.parse("opencode"), .opencode)
        XCTAssertEqual(InstallableAgentCLIID.parse("agy"), .agy)
        XCTAssertEqual(InstallableAgentCLIID.parse("pi"), .pi)
        XCTAssertEqual(InstallableAgentCLIID.allCases, [.claude, .codex, .opencode, .agy, .pi])

        // Unsupported IDs (including `gemini`), raw executables, paths, flags, argv, npm packages strictly rejected
        let unsafeInputs = [
            "",
            " ",
            "gemini",
            "bash",
            "sh",
            "/bin/sh",
            "/usr/local/bin/claude",
            "claude --version",
            "claude; rm -rf /",
            "@anthropic-ai/claude-code",
            "https://evil.example/install.sh",
            "../claude",
            "CLAUDE",
            "claude\n",
            "node -e 'process.exit(1)'",
        ]
        for raw in unsafeInputs {
            XCTAssertNil(InstallableAgentCLIID.parse(raw), "Expected closed-enum parser to reject '\(raw)'")
        }

        // Health request builder supports standalone `/health` and Hub `/h/<hostId>/health` with Hub cookie
        let standaloneHealth = try XCTUnwrap(NativeFleetAdminRequestBuilder.healthRequest(
            baseURLString: "https://pa.example.com"
        ))
        XCTAssertEqual(standaloneHealth.url?.absoluteString, "https://pa.example.com/health")
        XCTAssertNil(standaloneHealth.value(forHTTPHeaderField: "Cookie"))

        let hubHealth = try XCTUnwrap(NativeFleetAdminRequestBuilder.healthRequest(
            baseURLString: "https://hub.example.com",
            hostID: "dev01",
            cookieHeader: "pocketagent_hub_sid=abc"
        ))
        XCTAssertEqual(hubHealth.url?.absoluteString, "https://hub.example.com/h/dev01/health")
        XCTAssertEqual(hubHealth.value(forHTTPHeaderField: "Cookie"), "pocketagent_hub_sid=abc")

        // Request body encodes ONLY `id` and `target` — never executable, argv, url, or version
        let installReq = try XCTUnwrap(NativeFleetAdminRequestBuilder.installOrUpdateAgentRequest(
            baseURLString: "https://hub.example.com",
            hostID: "dev01",
            cliID: .claude,
            action: .update,
            cookieHeader: "pocketagent_hub_sid=abc"
        ))
        XCTAssertEqual(installReq.httpMethod, "POST")
        XCTAssertEqual(installReq.url?.absoluteString, "https://hub.example.com/h/dev01/api/agents/install")
        let bodyData = try XCTUnwrap(installReq.httpBody)
        let bodyJSON = try XCTUnwrap(try JSONSerialization.jsonObject(with: bodyData) as? [String: Any])
        XCTAssertEqual(Set(bodyJSON.keys), Set(["id", "target"]))
        XCTAssertEqual(bodyJSON["id"] as? String, "claude")
        XCTAssertEqual(bodyJSON["target"] as? String, "update")
        XCTAssertNil(bodyJSON["executable"])
        XCTAssertNil(bodyJSON["argv"])
        XCTAssertNil(bodyJSON["packageName"])
        XCTAssertNil(bodyJSON["url"])

        // Decoder filters out any unknown/non-closed-enum ID from catalog
        let catalogJSON = """
        {
          "agents": [
            {
              "id": "claude",
              "displayName": "Claude Code",
              "method": "official-script",
              "source": "https://claude.ai/install.sh",
              "updateDescription": "Runs claude update"
            },
            {
              "id": "/bin/sh",
              "displayName": "Injected Shell",
              "method": "official-script",
              "source": "https://evil.invalid/x.sh"
            },
            {
              "id": "agy",
              "displayName": "Antigravity CLI",
              "method": "official-script",
              "source": "https://antigravity.google/cli/install.sh"
            }
          ]
        }
        """
        let agentsJSON = """
        {
          "agents": [
            {
              "id": "claude",
              "displayName": "Claude Code",
              "available": true,
              "setupState": "ready",
              "installedVersion": "2.1.10",
              "latestVersion": "2.1.14",
              "hasUpdate": true,
              "officialInstall": true
            }
          ]
        }
        """
        let statuses = try NativeFleetAdminDecoder.decodeAgentCLIStatuses(
            installableData: Data(catalogJSON.utf8),
            agentsData: Data(agentsJSON.utf8)
        )
        XCTAssertEqual(statuses.map(\.id), [.claude, .agy])
        XCTAssertEqual(statuses[0].installedVersion, "2.1.10")
        XCTAssertEqual(statuses[0].latestVersion, "2.1.14")
        XCTAssertTrue(statuses[0].hasUpdate)
        XCTAssertEqual(statuses[0].setupState, .ready)
        XCTAssertEqual(statuses[0].primaryAction, .update)
        XCTAssertEqual(statuses[1].primaryAction, .install)
    }

    func testAgentInstallSSEParserTracksProgressAndRedactsSecrets() {
        var parser = AgentInstallSSEParser()
        var job = AgentInstallLiveJobState(cliID: .claude, action: .update)

        let ev1 = parser.feedLine(#"data: {"kind":"install_started","id":"claude","source":"https://claude.ai/install.sh","action":"update","version":null,"attached":false}"#)
        XCTAssertEqual(
            ev1,
            .started(id: .claude, source: "https://claude.ai/install.sh", action: .update, version: nil, attached: false)
        )
        if let ev1 { job.apply(ev1) }

        let ev2 = parser.feedLine(#"data: {"kind":"install_log","seq":1,"text":"Updating with Bearer sk-ant-secret1234567890abcdef","truncated":false}"#)
        if let ev2 { job.apply(ev2) }
        XCTAssertEqual(job.logLines.count, 1)
        XCTAssertFalse(job.logLines[0].contains("sk-ant-secret1234567890abcdef"))
        XCTAssertTrue(job.logLines[0].contains("[REDACTED]"))

        let ev3 = parser.feedLine(#"data: {"kind":"install_finished","ok":true,"error":null,"setupState":"ready"}"#)
        if let ev3 { job.apply(ev3) }
        XCTAssertFalse(job.isRunning)
        XCTAssertEqual(job.finishedOK, true)
        XCTAssertEqual(job.finalSetupState, .ready)
    }

    // MARK: - 3. Restart Payload Strictness ({ force } ONLY) & 2-Step Confirmation Gate

    func testRestartPayloadContainsForceKeyOnlyAndEnforcesTwoStepGate() throws {
        // Strict JSON payload check for both force = false and force = true
        for forceValue in [false, true] {
            let req = try XCTUnwrap(NativeFleetAdminRequestBuilder.restartRequest(
                baseURLString: "https://hub.example.com",
                hostID: "prod-01",
                force: forceValue,
                cookieHeader: "pocketagent_hub_sid=abc"
            ))
            XCTAssertEqual(req.httpMethod, "POST")
            XCTAssertEqual(req.url?.absoluteString, "https://hub.example.com/h/prod-01/api/admin/restart")
            let bodyData = try XCTUnwrap(req.httpBody)
            let obj = try XCTUnwrap(try JSONSerialization.jsonObject(with: bodyData) as? [String: Any])
            XCTAssertEqual(Array(obj.keys), ["force"], "RestartRequest MUST encode ONLY the `force` key")
            XCTAssertEqual(obj["force"] as? Bool, forceValue)
        }

        // Standalone path check (no /h/<hostId> prefix)
        let standaloneReq = try XCTUnwrap(NativeFleetAdminRequestBuilder.restartRequest(
            baseURLString: "https://pa.example.com",
            hostID: nil,
            force: false,
            cookieHeader: "pocketagent_sid=xyz"
        ))
        XCTAssertEqual(standaloneReq.url?.absoluteString, "https://pa.example.com/api/admin/restart")

        // 2-step confirmation gate refuses single-step, missing host name, or App Lock
        if case .success = FleetRestartConfirmationGate.verify(
            hostID: "prod-01",
            targetHostName: "prod-01",
            force: false,
            isLocked: false,
            step1WarningReviewed: true,
            step2DestructiveConfirmed: false
        ) {
            XCTFail("Expected restart gate to refuse when step 2 is not confirmed")
        }

        if case .success = FleetRestartConfirmationGate.verify(
            hostID: "prod-01",
            targetHostName: "prod-01",
            force: false,
            isLocked: false,
            step1WarningReviewed: false,
            step2DestructiveConfirmed: true
        ) {
            XCTFail("Expected restart gate to refuse when step 1 was skipped")
        }

        XCTAssertEqual(
            FleetRestartConfirmationGate.verify(
                hostID: "prod-01",
                targetHostName: "prod-01",
                force: true,
                isLocked: true,
                step1WarningReviewed: true,
                step2DestructiveConfirmed: true
            ),
            .failure(.appLocked)
        )

        let confirmed = try XCTUnwrap(try? FleetRestartConfirmationGate.verify(
            hostID: "prod-01",
            targetHostName: "prod-01",
            force: true,
            isLocked: false,
            step1WarningReviewed: true,
            step2DestructiveConfirmed: true
        ).get())
        XCTAssertEqual(confirmed.hostID, "prod-01")
        XCTAssertEqual(confirmed.targetHostName, "prod-01")
        XCTAssertTrue(confirmed.force)
    }

    func testSemverVersionDriftAndProtocolIncompatibilityPrecedence() throws {
        // Build metadata ignored per semver §11
        XCTAssertEqual(FleetSemver.compare("1.4.2+abc123", "1.4.2+def456"), 0)
        // Prerelease < release; numeric rc.10 > rc.9; 0.0.0-dev < 0.1.0
        XCTAssertEqual(FleetSemver.compare("0.0.0-dev", "0.1.0"), -1)
        XCTAssertEqual(FleetSemver.compare("1.2.0-rc.9", "1.2.0-rc.10"), -1)
        XCTAssertEqual(FleetSemver.compare("1.2.0-rc.10", "1.2.0"), -1)
        XCTAssertNil(FleetSemver.compare("garbage", "1.0.0"))

        XCTAssertEqual(FleetSemver.latestKnownVersion(["1.2.0", "1.4.0+sha", "1.3.9", nil]), "1.4.0+sha")

        // Incompatibility always wins over advisory drift
        let incompatible = FleetHostCompatibility.negotiate(clientVersion: 21, hostRange: ProtocolRange(min: 18, max: 20))
        XCTAssertFalse(incompatible.compatible)
        XCTAssertEqual(incompatible.reason, .aboveMax)
        let behind = FleetVersionDrift.detect(hostVersion: "1.2.0", latestVersion: "1.5.0")
        XCTAssertEqual(behind.state, .behind)
        XCTAssertEqual(FleetHostVersionStatus.resolve(compatibility: incompatible, drift: behind), .incompatible)

        let compatible = FleetHostCompatibility.negotiate(clientVersion: 21, hostRange: ProtocolRange(min: 20, max: 21))
        XCTAssertTrue(compatible.compatible)
        XCTAssertEqual(FleetHostVersionStatus.resolve(compatibility: compatible, drift: behind), .behind)
    }

    // MARK: - 4. Zero-Secret Redaction on Provider & MCP Models

    func testZeroSecretRedactorScrubsAllCredentialFormats() {
        let samples: [(input: String, secret: String)] = [
            ("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload", "eyJhbGciOiJIUzI1NiJ9.secretpayload"),
            ("Failed calling https://admin:supersecret@api.example.com/v1?api_key=sk-proj-1234567890abcdef", "supersecret"),
            ("Failed calling https://admin:supersecret@api.example.com/v1?api_key=sk-proj-1234567890abcdef", "sk-proj-1234567890abcdef"),
            ("Cookie: pocketagent_sid=rawsessionvalue999", "rawsessionvalue999"),
            ("Token leaked: pah_1234567890abcdef and pam_abcdef1234567890", "pah_1234567890abcdef"),
            ("Token leaked: pah_1234567890abcdef and pam_abcdef1234567890", "pam_abcdef1234567890"),
            ("Webhook failed: whsec_live_1234567890abcdef", "whsec_live_1234567890abcdef"),
            ("-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF\n-----END PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEF"),
        ]
        for sample in samples {
            let redacted = ZeroSecretRedactor.redact(sample.input)
            XCTAssertFalse(redacted.contains(sample.secret), "Secret '\(sample.secret)' leaked in: \(redacted)")
            XCTAssertTrue(redacted.contains("[REDACTED]"))
        }

        let sanitizedURL = ZeroSecretRedactor.sanitizeURLForDisplay("https://user:pass123@mcp.internal:8080/mcp?token=sk-1234567890abcdef&env=prod#frag")
        XCTAssertFalse(sanitizedURL.contains("user"))
        XCTAssertFalse(sanitizedURL.contains("pass123"))
        XCTAssertFalse(sanitizedURL.contains("sk-1234567890abcdef"))
        XCTAssertFalse(sanitizedURL.contains("frag"))
        XCTAssertTrue(sanitizedURL.contains("mcp.internal:8080/mcp"))
    }

    func testProviderCustomClaudeAndMCPDecodingStripsInjectedSecretsAndRedactsErrors() throws {
        // Even if a malicious or misbehaving server injects secret fields or leaks keys in errors/URLs,
        // our zero-secret models omit secret keys and redact all strings.
        let providersJSON = """
        {
          "providers": [
            {
              "id": "prov-1",
              "label": "OpenAI Prod",
              "kind": "openai",
              "baseUrl": "https://user:topsecret@api.openai.com/v1?api_key=sk-proj-9999888877776666",
              "apiKey": "sk-proj-MUST-NEVER-BE-DECODED",
              "hasApiKey": true,
              "keyUnreadable": false,
              "allowUnattended": false,
              "lastError": "401 unauthorized for Bearer sk-ant-api03-secretvalue123456"
            }
          ],
          "encryptionAvailable": true
        }
        """
        let (providers, enc) = try NativeFleetAdminDecoder.decodeLLMProviders(from: Data(providersJSON.utf8))
        XCTAssertEqual(enc, true)
        XCTAssertEqual(providers.count, 1)
        let p = providers[0]
        XCTAssertEqual(p.healthStatus, .degraded)
        XCTAssertFalse(p.baseUrl.contains("topsecret"))
        XCTAssertFalse(p.baseUrl.contains("sk-proj-9999888877776666"))
        XCTAssertFalse(p.lastError?.contains("sk-ant-api03-secretvalue123456") ?? false)
        XCTAssertTrue(p.lastError?.contains("[REDACTED]") ?? false)

        let customClaudeJSON = """
        {
          "providers": [
            {
              "id": "custom-claude:deepseek-1",
              "name": "DeepSeek Anthropic",
              "providerKind": "deepseek",
              "baseUrl": "https://keyuser:secretpwd@api.deepseek.com/anthropic",
              "apiKey": "sk-deepseek-should-be-dropped",
              "models": ["deepseek-v4-pro", "deepseek-v4-flash"],
              "defaultModel": "deepseek-v4-pro",
              "smallModel": "deepseek-v4-flash",
              "allowUnattended": true,
              "supportsEffort": true
            }
          ]
        }
        """
        let customProfiles = try NativeFleetAdminDecoder.decodeCustomClaudeProfiles(from: Data(customClaudeJSON.utf8))
        XCTAssertEqual(customProfiles.count, 1)
        XCTAssertFalse(customProfiles[0].baseUrl.contains("secretpwd"))
        XCTAssertEqual(customProfiles[0].defaultModel, "deepseek-v4-pro")

        let mcpJSON = """
        {
          "registries": [
            {
              "id": "mcp:jira-1",
              "name": "Jira MCP",
              "description": "Issue tracker (token=pam_1234567890abcdef)",
              "transport": "streamable_http",
              "url": "https://bot:pw123@jira-mcp.local/mcp?bearer=secret_token_99999",
              "authKind": "bearer",
              "bearerToken": "pam_MUST_NOT_APPEAR",
              "headerName": null,
              "enabled": true,
              "toolCount": 14,
              "lastConnectedAt": 1735200000000,
              "lastError": null,
              "cooldownUntil": null,
              "protocolEra": "modern",
              "protocolVersion": "2026-07-28"
            },
            {
              "id": "mcp:bamboo-2",
              "name": "Bamboo MCP",
              "description": null,
              "transport": "sse",
              "url": "https://bamboo-mcp.local/sse",
              "authKind": "header",
              "headerName": "X-API-Key",
              "headerValue": "secret-header-value",
              "enabled": true,
              "toolCount": 8,
              "lastConnectedAt": null,
              "lastError": "HTTP 401 with X-API-Key token=ghp_1234567890abcdef123456",
              "cooldownUntil": null
            }
          ]
        }
        """
        let mcpServers = try NativeFleetAdminDecoder.decodeMCPServers(
            from: Data(mcpJSON.utf8),
            nowMs: 1_735_200_100_000
        )
        XCTAssertEqual(mcpServers.count, 2)
        XCTAssertEqual(mcpServers[0].healthState, .connected)
        XCTAssertEqual(mcpServers[0].toolCount, 14)
        XCTAssertEqual(mcpServers[0].authBadgeLabel, "Bearer (hidden)")
        XCTAssertFalse(mcpServers[0].url.contains("pw123"))
        XCTAssertFalse(mcpServers[0].url.contains("secret_token_99999"))
        XCTAssertFalse(mcpServers[0].description?.contains("pam_1234567890abcdef") ?? false)

        XCTAssertEqual(mcpServers[1].healthState, .degraded)
        XCTAssertEqual(mcpServers[1].authBadgeLabel, "Header: X-API-Key (hidden)")
        XCTAssertFalse(mcpServers[1].lastError?.contains("ghp_1234567890abcdef123456") ?? false)
    }

    // MARK: - 5. App Lock Denial & Immediate Memory Wipe (Both Stores)

    func testPA403AppLockPolicyGatesAllAdminSurfaces() {
        XCTAssertTrue(AppLockPolicy.allowsDeviceApprovalPresentation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsDeviceApprovalPresentation(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsDeviceApprovalAction(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsDeviceApprovalAction(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsFleetAdminPresentation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsFleetAdminPresentation(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsFleetAdminNetworkActivity(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsFleetAdminNetworkActivity(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsFleetAdminMutation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsFleetAdminMutation(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsProvidersHealthPresentation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsProvidersHealthPresentation(isLocked: true))
    }

    @MainActor
    func testDeviceApprovalStoreConfirmationGatingAndImmediateWipe() async throws {
        let profile = try ServerProfile(name: "Home Server", urlString: "https://pa.example.com", kind: .standalone)
        let fake = FakeDeviceApprovalService()
        let store = NativeDeviceApprovalStore(service: fake)

        await store.lookup(profile: profile, rawCode: "ab12-cd34")
        await store.loadActiveSessions(profile: profile)
        XCTAssertEqual(store.pendingRequest?.userCode, "AB12-CD34")
        XCTAssertEqual(store.activeSessions.count, 1)

        // Attempt approve without biometric confirmation -> refused, zero approve calls
        let deniedNoBio = await store.approvePending(
            profile: profile,
            explicitHumanAction: true,
            biometricAuthenticated: false,
            nowMs: 1_735_200_100_000
        )
        XCTAssertFalse(deniedNoBio)
        XCTAssertEqual(fake.approveCallCount, 0)

        // App Lock immediately wipes codeInput, pendingRequest, activeSessions, and refuses lookup
        store.setLocked(true)
        XCTAssertEqual(store.codeInput, "")
        XCTAssertNil(store.pendingRequest)
        XCTAssertTrue(store.activeSessions.isEmpty)

        let lookupCallsBeforeLock = fake.lookupCallCount
        await store.lookup(profile: profile, rawCode: "AB12-CD34")
        XCTAssertEqual(fake.lookupCallCount, lookupCallsBeforeLock)

        // Unlock -> lookup -> approve with human + biometric -> succeeds
        store.setLocked(false)
        await store.lookup(profile: profile, rawCode: "AB12-CD34")
        let approved = await store.approvePending(
            profile: profile,
            explicitHumanAction: true,
            biometricAuthenticated: true,
            nowMs: 1_735_200_100_000
        )
        XCTAssertTrue(approved)
        XCTAssertEqual(fake.approveCallCount, 1)
        XCTAssertNil(store.pendingRequest)
        XCTAssertEqual(store.codeInput, "")

        // Logout & server switch wipe sessions & notices immediately
        await store.loadActiveSessions(profile: profile)
        XCTAssertFalse(store.activeSessions.isEmpty)
        store.setAuthenticated(false)
        XCTAssertTrue(store.activeSessions.isEmpty)
        XCTAssertNil(store.noticeMessage)

        store.setAuthenticated(true)
        await store.lookup(profile: profile, rawCode: "AB12-CD34")
        XCTAssertNotNil(store.pendingRequest)
        store.handleServerSwitched()
        XCTAssertNil(store.pendingRequest)
        XCTAssertEqual(store.codeInput, "")
    }

    @MainActor
    func testFleetAdminStoreRestartGateCLIUpdatesAndImmediateWipe() async throws {
        let profile = try ServerProfile(name: "Standalone", urlString: "https://pa.example.com", kind: .standalone)
        let fake = FakeFleetAdminService()
        let store = NativeFleetAdminStore(service: fake)

        await store.refreshHosts(profile: profile)
        await store.refreshAgentCLIs(profile: profile, hostID: nil)
        await store.refreshProvidersAndMCP(profile: profile, hostID: nil)

        XCTAssertEqual(store.hosts.count, 1)
        XCTAssertEqual(store.cliStatuses.count, 2)
        XCTAssertEqual(store.providersHealth?.providers.count, 1)
        XCTAssertEqual(store.providersHealth?.mcpServers.count, 1)

        // Single-step restart refused
        let rejected = await store.requestHostRestart(
            profile: profile,
            hostID: nil,
            targetHostName: "Standalone",
            force: false,
            step1WarningReviewed: true,
            step2DestructiveConfirmed: false
        )
        XCTAssertNil(rejected)
        XCTAssertEqual(fake.restartCallCount, 0)

        // App Lock immediately wipes hosts, drain states, CLIs, providers/MCP, and refuses mutations
        store.setLocked(true)
        XCTAssertTrue(store.hosts.isEmpty)
        XCTAssertTrue(store.drainStateByHostKey.isEmpty)
        XCTAssertTrue(store.cliStatuses.isEmpty)
        XCTAssertNil(store.providersHealth)
        XCTAssertNil(store.activeInstallJob)

        let lockedRestart = await store.requestHostRestart(
            profile: profile,
            hostID: nil,
            targetHostName: "Standalone",
            force: false,
            step1WarningReviewed: true,
            step2DestructiveConfirmed: true
        )
        XCTAssertNil(lockedRestart)
        XCTAssertEqual(fake.restartCallCount, 0)

        let fetchCallsBeforeLocked = fake.fetchHostsCallCount
        await store.refreshHosts(profile: profile)
        XCTAssertEqual(fake.fetchHostsCallCount, fetchCallsBeforeLocked)

        // Unlock -> 2-step restart succeeds with strict force flag
        store.setLocked(false)
        await store.refreshHosts(profile: profile)
        let accepted = await store.requestHostRestart(
            profile: profile,
            hostID: nil,
            targetHostName: "Standalone",
            force: false,
            step1WarningReviewed: true,
            step2DestructiveConfirmed: true
        )
        XCTAssertEqual(accepted?.accepted, true)
        XCTAssertEqual(fake.restartCallCount, 1)
        XCTAssertEqual(fake.lastRestartForce, false)

        // Logout & server switch wipe everything immediately
        await store.refreshProvidersAndMCP(profile: profile, hostID: nil)
        XCTAssertNotNil(store.providersHealth)
        store.setAuthenticated(false)
        XCTAssertTrue(store.hosts.isEmpty)
        XCTAssertNil(store.providersHealth)

        store.setAuthenticated(true)
        await store.refreshHosts(profile: profile)
        await store.refreshAgentCLIs(profile: profile, hostID: nil)
        store.handleServerSwitched()
        XCTAssertTrue(store.hosts.isEmpty)
        XCTAssertTrue(store.cliStatuses.isEmpty)
    }

    // MARK: - 6. Rework Regressions: Restart Liveness Proof, Host Scoping & Logout Wipe

    func testRestartLivenessTrackerRequiresUptimeResetOrObservedDownThenUp() {
        let range = ProtocolRange(min: 20, max: 21)

        // Case 1: Baseline captured before restart; still-draining old process keeps answering with climbing uptime.
        var tracker = FleetRestartLivenessTracker(baselineUptimeSeconds: 500)
        XCTAssertFalse(tracker.recordProbeSuccess(HealthPayload(status: "ok", version: "1.4.0", protocolRange: range, uptimeSeconds: 501)))
        XCTAssertFalse(tracker.recordProbeSuccess(HealthPayload(status: "ok", version: "1.4.0", protocolRange: range, uptimeSeconds: 504)))
        // Fast restart resets uptime below prior uptime -> proven new process.
        XCTAssertTrue(tracker.recordProbeSuccess(HealthPayload(status: "ok", version: "1.5.0", protocolRange: range, uptimeSeconds: 1.5)))

        // Case 2: No pre-restart baseline; first two probes are the draining old process, then down, then up.
        var noBaseline = FleetRestartLivenessTracker(baselineUptimeSeconds: nil)
        XCTAssertFalse(noBaseline.recordProbeSuccess(HealthPayload(status: "ok", version: "1.4.0", protocolRange: range, uptimeSeconds: 120)))
        XCTAssertFalse(noBaseline.recordProbeSuccess(HealthPayload(status: "ok", version: "1.4.0", protocolRange: range, uptimeSeconds: 122)))
        noBaseline.recordProbeFailure()
        XCTAssertTrue(noBaseline.observedDown)
        XCTAssertTrue(noBaseline.recordProbeSuccess(HealthPayload(status: "ok", version: "1.5.0", protocolRange: range, uptimeSeconds: 0.4)))

        // Case 3: Non-"ok" status marks host down and does not confirm back online.
        var degraded = FleetRestartLivenessTracker(baselineUptimeSeconds: 10)
        XCTAssertFalse(degraded.recordProbeSuccess(HealthPayload(status: "starting", version: "1.5.0", protocolRange: range, uptimeSeconds: 0.2)))
        XCTAssertTrue(degraded.observedDown)
        XCTAssertTrue(degraded.recordProbeSuccess(HealthPayload(status: "ok", version: "1.5.0", protocolRange: range, uptimeSeconds: 0.8)))
    }

    @MainActor
    func testRestartPollingOnHubProbesHostHealthAndNeverTrustsStaleHubOnlineFlag() async throws {
        let hubProfile = try ServerProfile(name: "Main Hub", urlString: "https://hub.example.com", kind: .hub)
        let range = ProtocolRange(min: 20, max: 21)

        // Probe sequence for `dev01`:
        // 1. Pre-restart baseline: uptime 600s (v1.4.0)
        // 2. Post-restart poll #1: old draining process still answers uptime 602s -> MUST stay `.restarting`
        // 3. Post-restart poll #2: host down (throws) -> MUST stay `.restarting`
        // 4. Post-restart poll #3: new process answers uptime 1.0s (v1.5.0) -> transitions to `.backOnline`
        let fake = ScriptedRestartFleetAdminService(
            hubHosts: [
                FleetAdminHostSummary(
                    id: "dev01",
                    hubHostID: "dev01",
                    label: "Dev 01",
                    baseUrl: "http://dev01:8787",
                    online: true, // Stale Hub 30s cached flag stays true throughout!
                    version: "1.4.0",
                    protocolRange: range,
                    runningSessions: 0,
                    compatibility: FleetHostCompatibility.negotiate(clientVersion: 21, hostRange: range),
                    drift: FleetVersionDrift.detect(hostVersion: "1.4.0", latestVersion: "1.5.0"),
                    versionStatus: .behind,
                    drainState: FleetDrainStateDTO(restartSupported: true, blockers: [])
                ),
            ],
            healthScript: [
                .success(HealthPayload(status: "ok", version: "1.4.0", protocolRange: range, uptimeSeconds: 600)),
                .success(HealthPayload(status: "ok", version: "1.4.0", protocolRange: range, uptimeSeconds: 602)),
                .failure(NativeFleetAdminError.networkError("Connection refused")),
                .success(HealthPayload(status: "ok", version: "1.5.0", protocolRange: range, uptimeSeconds: 1.0)),
            ]
        )

        let store = NativeFleetAdminStore(
            service: fake,
            restartPollInitialDelayNs: 2_000_000,
            restartPollIntervalNs: 2_000_000,
            restartPollMaxAttempts: 6
        )
        await store.refreshHosts(profile: hubProfile)

        let accepted = await store.requestHostRestart(
            profile: hubProfile,
            hostID: "dev01",
            targetHostName: "Dev 01",
            force: false,
            step1WarningReviewed: true,
            step2DestructiveConfirmed: true
        )
        XCTAssertEqual(accepted?.accepted, true)
        XCTAssertEqual(store.restartPhase, .restarting(hostLabel: "Dev 01"))

        // Wait for scripted polling loop to complete
        for _ in 0..<50 {
            if case .backOnline = store.restartPhase { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }

        XCTAssertEqual(store.restartPhase, .backOnline(hostLabel: "Dev 01", version: "1.5.0"))
        // Every probe targeted `/h/dev01/health`, and at least 4 probes ran (baseline + draining + down + new).
        XCTAssertGreaterThanOrEqual(fake.probedHostIDs.count, 4)
        XCTAssertTrue(fake.probedHostIDs.allSatisfy { $0 == "dev01" })
    }

    @MainActor
    func testRestartPollingDoesNotReportBackOnlineWhenOldStandaloneProcessNeverExits() async throws {
        let profile = try ServerProfile(name: "Standalone", urlString: "https://pa.example.com", kind: .standalone)
        let range = ProtocolRange(min: 20, max: 21)

        // Old draining process keeps answering with increasing uptime on every poll.
        let fake = ScriptedRestartFleetAdminService(
            hubHosts: [],
            healthScript: [
                .success(HealthPayload(status: "ok", version: "1.4.0", protocolRange: range, uptimeSeconds: 100)),
                .success(HealthPayload(status: "ok", version: "1.4.0", protocolRange: range, uptimeSeconds: 101)),
                .success(HealthPayload(status: "ok", version: "1.4.0", protocolRange: range, uptimeSeconds: 102)),
                .success(HealthPayload(status: "ok", version: "1.4.0", protocolRange: range, uptimeSeconds: 103)),
            ]
        )

        let store = NativeFleetAdminStore(
            service: fake,
            restartPollInitialDelayNs: 1_000_000,
            restartPollIntervalNs: 1_000_000,
            restartPollMaxAttempts: 3
        )

        let accepted = await store.requestHostRestart(
            profile: profile,
            hostID: nil,
            targetHostName: "Standalone",
            force: false,
            step1WarningReviewed: true,
            step2DestructiveConfirmed: true
        )
        XCTAssertEqual(accepted?.accepted, true)

        for _ in 0..<50 {
            if case .timedOut = store.restartPhase { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }

        XCTAssertEqual(store.restartPhase, .timedOut(hostLabel: "Standalone"))
    }

    @MainActor
    func testHostSwitchDiscardsStaleCLIsAndProvidersAndScopesInstallJobsByHost() async throws {
        let hubProfile = try ServerProfile(name: "Main Hub", urlString: "https://hub.example.com", kind: .hub)
        let gated = HostScopedRaceFleetAdminService()
        let store = NativeFleetAdminStore(service: gated)

        await store.refreshHosts(profile: hubProfile, preferredHostID: "host-a")
        XCTAssertEqual(store.selectedHostID, "host-a")

        // 1. Kick off suspended CLI and Provider loads for host-a.
        let cliTaskA = Task { @MainActor in
            await store.refreshAgentCLIs(profile: hubProfile, hostID: "host-a")
        }
        let provTaskA = Task { @MainActor in
            await store.refreshProvidersAndMCP(profile: hubProfile, hostID: "host-a")
        }
        await gated.waitUntilHostASuspended()

        // 2. Start a streaming CLI install on host-a (suspended mid-stream).
        store.startAgentCLIInstallOrUpdate(profile: hubProfile, hostID: "host-a", cliID: .claude, action: .update)
        await gated.waitUntilInstallHostAStarted()
        XCTAssertEqual(store.activeInstallJob?.hostID, "host-a")
        XCTAssertEqual(store.activeInstallJob?.cliID, .claude)
        XCTAssertEqual(store.activeInstallJob?.isRunning, true)

        // 3. Switch to host-b BEFORE host-a's loads or install finish!
        store.selectHost(id: "host-b")
        XCTAssertEqual(store.selectedHostID, "host-b")
        XCTAssertTrue(store.cliStatuses.isEmpty)
        XCTAssertNil(store.providersHealth)
        // Host A's running install must NOT appear under Host B.
        XCTAssertNil(store.activeInstallJob)
        XCTAssertEqual(store.installJob(forHostID: "host-a")?.isRunning, true)

        // 4. Load host-b CLIs & Providers cleanly.
        await store.refreshAgentCLIs(profile: hubProfile, hostID: "host-b")
        await store.refreshProvidersAndMCP(profile: hubProfile, hostID: "host-b")
        XCTAssertEqual(store.cliStatuses.map(\.id), [.codex])
        XCTAssertEqual(store.providersHealth?.providers.map(\.label), ["Provider B"])

        // 5. Now let host-a's stale in-flight CLI load, Provider load, and install complete!
        gated.resumeHostALoadsAndInstall()
        await cliTaskA.value
        await provTaskA.value
        try await Task.sleep(nanoseconds: 30_000_000)

        // Host B's visible data MUST remain strictly Host B's (host-a results discarded!).
        XCTAssertEqual(store.selectedHostID, "host-b")
        XCTAssertEqual(store.cliStatuses.map(\.id), [.codex])
        XCTAssertEqual(store.providersHealth?.providers.map(\.label), ["Provider B"])
        XCTAssertNil(store.activeInstallJob)
        // Meanwhile host-a's scoped job finished cleanly under its own host key.
        XCTAssertEqual(store.installJob(forHostID: "host-a")?.isRunning, false)
        XCTAssertEqual(store.installJob(forHostID: "host-a")?.finishedOK, true)

        // 6. Logout wipes BOTH stores completely including per-host install jobs.
        store.setAuthenticated(false)
        XCTAssertTrue(store.hosts.isEmpty)
        XCTAssertTrue(store.cliStatuses.isEmpty)
        XCTAssertNil(store.providersHealth)
        XCTAssertTrue(store.installJobsByHostKey.isEmpty)
        XCTAssertNil(store.selectedHostID)
    }
}

// MARK: - Test Fakes

private final class FakeDeviceApprovalService: NativeDeviceApprovalServicing, @unchecked Sendable {
    var lookupCallCount = 0
    var approveCallCount = 0
    var denyCallCount = 0

    func lookupDevice(profile: ServerProfile, userCode: String) async throws -> DeviceAuthPendingRequestDTO {
        lookupCallCount += 1
        return DeviceAuthPendingRequestDTO(
            userCode: DeviceApprovalCodeFormatter.format(userCode),
            userAgent: "PocketAgentMac/1.0 (Macintosh; macOS 15.0)",
            ip: "100.64.0.42",
            createdAt: 1_735_200_000_000,
            expiresAt: 1_735_200_300_000
        )
    }

    func approveDevice(
        profile: ServerProfile,
        confirmation: DeviceApprovalConfirmationToken
    ) async throws -> DeviceAuthApproveResponseDTO {
        approveCallCount += 1
        return DeviceAuthApproveResponseDTO(
            ok: true,
            userAgent: "PocketAgentMac/1.0 (Macintosh; macOS 15.0)",
            ip: "100.64.0.42",
            createdAt: 1_735_200_000_000,
            expiresAt: 1_735_200_300_000
        )
    }

    func denyDevice(
        profile: ServerProfile,
        confirmation: DeviceApprovalConfirmationToken
    ) async throws -> DeviceAuthDenyResponseDTO {
        denyCallCount += 1
        return DeviceAuthDenyResponseDTO(ok: true)
    }

    func fetchActiveSessions(profile: ServerProfile) async throws -> [AuthSessionSummaryDTO] {
        [
            AuthSessionSummaryDTO(
                id: "pub-sess-1",
                idPrefix: "1234567890ab",
                userAgent: "Safari/604.1 (iPhone)",
                createdAt: 1_735_100_000_000,
                lastSeenAt: 1_735_200_000_000,
                expiresAt: 1_737_792_000_000,
                current: true
            ),
        ]
    }

    func revokeSession(profile: ServerProfile, sessionPublicID: String) async throws -> RevokeAuthSessionResponseDTO {
        RevokeAuthSessionResponseDTO(ok: true, revokedCurrent: false)
    }
}

private final class FakeFleetAdminService: NativeFleetAdminServicing, @unchecked Sendable {
    var fetchHostsCallCount = 0
    var restartCallCount = 0
    var lastRestartForce: Bool?

    func fetchFleetHosts(profile: ServerProfile) async throws -> [FleetAdminHostSummary] {
        fetchHostsCallCount += 1
        let compat = FleetHostCompatibility.negotiate(clientVersion: 21, hostRange: ProtocolRange(min: 20, max: 21))
        let drift = FleetVersionDrift.detect(hostVersion: "1.5.0", latestVersion: "1.5.0")
        return [
            FleetAdminHostSummary(
                id: "local-host",
                hubHostID: nil,
                label: profile.name,
                baseUrl: profile.urlString,
                online: true,
                version: "1.5.0",
                protocolRange: ProtocolRange(min: 20, max: 21),
                runningSessions: 2,
                compatibility: compat,
                drift: drift,
                versionStatus: .ok,
                drainState: FleetDrainStateDTO(restartSupported: true, blockers: [])
            ),
        ]
    }

    func fetchDrainState(profile: ServerProfile, hostID: String?) async throws -> FleetDrainStateDTO {
        FleetDrainStateDTO(restartSupported: true, blockers: [])
    }

    func probeHealth(profile: ServerProfile, hostID: String?) async throws -> HealthPayload {
        HealthPayload(status: "ok", version: "1.5.0", protocolRange: ProtocolRange(min: 20, max: 21), uptimeSeconds: 42)
    }

    func restartHost(
        profile: ServerProfile,
        confirmation: FleetRestartConfirmationToken
    ) async throws -> FleetRestartAcceptedDTO {
        restartCallCount += 1
        lastRestartForce = confirmation.force
        return FleetRestartAcceptedDTO(accepted: true, forced: confirmation.force, overridden: [], exitCode: 75)
    }

    func fetchAgentCLIStatuses(profile: ServerProfile, hostID: String?) async throws -> [AgentCLIStatusItem] {
        [
            AgentCLIStatusItem(
                id: .claude,
                displayName: "Claude Code",
                method: "official-script",
                source: "https://claude.ai/install.sh",
                available: true,
                setupState: .ready,
                installedVersion: "2.1.10",
                latestVersion: "2.1.14",
                hasUpdate: true
            ),
            AgentCLIStatusItem(
                id: .codex,
                displayName: "Codex",
                method: "official-script",
                source: "https://chatgpt.com/codex/install.sh",
                available: false,
                setupState: .notInstalled
            ),
        ]
    }

    func refreshAgentCLIs(profile: ServerProfile, hostID: String?) async throws -> [AgentCLIStatusItem] {
        try await fetchAgentCLIStatuses(profile: profile, hostID: hostID)
    }

    func installOrUpdateAgentCLI(
        profile: ServerProfile,
        hostID: String?,
        cliID: InstallableAgentCLIID,
        action: AgentInstallAction,
        onEvent: @escaping @Sendable (AgentInstallProgressEvent) -> Void
    ) async throws {
        onEvent(.started(id: cliID, source: "https://claude.ai/install.sh", action: action, version: nil, attached: false))
        onEvent(.log(seq: 1, text: "Installing...", truncated: false))
        onEvent(.finished(ok: true, error: nil, setupState: .ready))
    }

    func fetchProvidersAndMCPHealth(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> ProvidersAndMCPHealthSnapshot {
        ProvidersAndMCPHealthSnapshot(
            providers: [
                InspectedLLMProviderItem(
                    id: "p-1",
                    label: "Anthropic",
                    kind: "anthropic",
                    baseUrl: "https://api.anthropic.com",
                    hasApiKey: true
                ),
            ],
            mcpServers: [
                InspectedMCPServerItem(
                    id: "mcp:jira-1",
                    name: "Jira",
                    transport: "streamable_http",
                    url: "https://jira.local/mcp",
                    authKind: "bearer",
                    enabled: true,
                    toolCount: 12,
                    lastConnectedAt: 1_735_200_000_000
                ),
            ],
            encryptionAvailable: true
        )
    }
}

private final class ScriptedRestartFleetAdminService: NativeFleetAdminServicing, @unchecked Sendable {
    private let lock = NSLock()
    private let hubHosts: [FleetAdminHostSummary]
    private var healthScript: [Result<HealthPayload, Error>]
    private(set) var probedHostIDs: [String?] = []

    init(hubHosts: [FleetAdminHostSummary], healthScript: [Result<HealthPayload, Error>]) {
        self.hubHosts = hubHosts
        self.healthScript = healthScript
    }

    func fetchFleetHosts(profile: ServerProfile) async throws -> [FleetAdminHostSummary] {
        hubHosts
    }

    func fetchDrainState(profile: ServerProfile, hostID: String?) async throws -> FleetDrainStateDTO {
        FleetDrainStateDTO(restartSupported: true, blockers: [])
    }

    func probeHealth(profile: ServerProfile, hostID: String?) async throws -> HealthPayload {
        let next: Result<HealthPayload, Error> = lock.withLock {
            probedHostIDs.append(hostID)
            if !healthScript.isEmpty {
                return healthScript.removeFirst()
            }
            return .failure(NativeFleetAdminError.networkError("Script exhausted"))
        }
        return try next.get()
    }

    func restartHost(
        profile: ServerProfile,
        confirmation: FleetRestartConfirmationToken
    ) async throws -> FleetRestartAcceptedDTO {
        FleetRestartAcceptedDTO(accepted: true, forced: confirmation.force, overridden: [], exitCode: 75)
    }

    func fetchAgentCLIStatuses(profile: ServerProfile, hostID: String?) async throws -> [AgentCLIStatusItem] { [] }
    func refreshAgentCLIs(profile: ServerProfile, hostID: String?) async throws -> [AgentCLIStatusItem] { [] }
    func installOrUpdateAgentCLI(
        profile: ServerProfile,
        hostID: String?,
        cliID: InstallableAgentCLIID,
        action: AgentInstallAction,
        onEvent: @escaping @Sendable (AgentInstallProgressEvent) -> Void
    ) async throws {}
    func fetchProvidersAndMCPHealth(profile: ServerProfile, hostID: String?) async throws -> ProvidersAndMCPHealthSnapshot {
        ProvidersAndMCPHealthSnapshot()
    }
}

private final class HostScopedRaceFleetAdminService: NativeFleetAdminServicing, @unchecked Sendable {
    private let lock = NSLock()
    private var cliContinuationA: CheckedContinuation<[AgentCLIStatusItem], Error>?
    private var provContinuationA: CheckedContinuation<ProvidersAndMCPHealthSnapshot, Error>?
    private var installContinuationA: CheckedContinuation<Void, Error>?
    private var installStartedA = false

    func waitUntilHostASuspended() async {
        for _ in 0..<100 {
            let ready = lock.withLock { cliContinuationA != nil && provContinuationA != nil }
            if ready { return }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
    }

    func waitUntilInstallHostAStarted() async {
        for _ in 0..<100 {
            let ready = lock.withLock { installStartedA && installContinuationA != nil }
            if ready { return }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
    }

    func resumeHostALoadsAndInstall() {
        let (cliCont, provCont, installCont) = lock.withLock { () -> (
            CheckedContinuation<[AgentCLIStatusItem], Error>?,
            CheckedContinuation<ProvidersAndMCPHealthSnapshot, Error>?,
            CheckedContinuation<Void, Error>?
        ) in
            let c = cliContinuationA; cliContinuationA = nil
            let p = provContinuationA; provContinuationA = nil
            let i = installContinuationA; installContinuationA = nil
            return (c, p, i)
        }
        cliCont?.resume(returning: [
            AgentCLIStatusItem(id: .claude, displayName: "Claude Code", method: "official-script", source: "https://claude.ai/install.sh", available: true, setupState: .ready),
        ])
        provCont?.resume(returning: ProvidersAndMCPHealthSnapshot(
            providers: [InspectedLLMProviderItem(id: "pa", label: "Provider A", kind: "anthropic", baseUrl: "https://api.anthropic.com", hasApiKey: true)]
        ))
        installCont?.resume()
    }

    func fetchFleetHosts(profile: ServerProfile) async throws -> [FleetAdminHostSummary] {
        let range = ProtocolRange(min: 20, max: 21)
        let compat = FleetHostCompatibility.negotiate(clientVersion: 21, hostRange: range)
        let drift = FleetVersionDrift.detect(hostVersion: "1.5.0", latestVersion: "1.5.0")
        return [
            FleetAdminHostSummary(id: "host-a", hubHostID: "host-a", label: "Host A", baseUrl: "http://host-a:8787", online: true, version: "1.5.0", protocolRange: range, compatibility: compat, drift: drift, versionStatus: .ok),
            FleetAdminHostSummary(id: "host-b", hubHostID: "host-b", label: "Host B", baseUrl: "http://host-b:8787", online: true, version: "1.5.0", protocolRange: range, compatibility: compat, drift: drift, versionStatus: .ok),
        ]
    }

    func fetchDrainState(profile: ServerProfile, hostID: String?) async throws -> FleetDrainStateDTO {
        FleetDrainStateDTO(restartSupported: true, blockers: [])
    }

    func probeHealth(profile: ServerProfile, hostID: String?) async throws -> HealthPayload {
        HealthPayload(status: "ok", version: "1.5.0", protocolRange: ProtocolRange(min: 20, max: 21), uptimeSeconds: 10)
    }

    func restartHost(profile: ServerProfile, confirmation: FleetRestartConfirmationToken) async throws -> FleetRestartAcceptedDTO {
        FleetRestartAcceptedDTO(accepted: true, forced: confirmation.force, overridden: [], exitCode: 75)
    }

    func fetchAgentCLIStatuses(profile: ServerProfile, hostID: String?) async throws -> [AgentCLIStatusItem] {
        if hostID == "host-a" {
            return try await withCheckedThrowingContinuation { cont in
                lock.withLock { cliContinuationA = cont }
            }
        }
        return [
            AgentCLIStatusItem(id: .codex, displayName: "Codex", method: "official-script", source: "https://chatgpt.com/codex/install.sh", available: true, setupState: .ready),
        ]
    }

    func refreshAgentCLIs(profile: ServerProfile, hostID: String?) async throws -> [AgentCLIStatusItem] {
        try await fetchAgentCLIStatuses(profile: profile, hostID: hostID)
    }

    func installOrUpdateAgentCLI(
        profile: ServerProfile,
        hostID: String?,
        cliID: InstallableAgentCLIID,
        action: AgentInstallAction,
        onEvent: @escaping @Sendable (AgentInstallProgressEvent) -> Void
    ) async throws {
        onEvent(.started(id: cliID, source: "https://claude.ai/install.sh", action: action, version: nil, attached: false))
        if hostID == "host-a" {
            try await withCheckedThrowingContinuation { cont in
                lock.withLock {
                    installStartedA = true
                    installContinuationA = cont
                }
            }
        }
        onEvent(.finished(ok: true, error: nil, setupState: .ready))
    }

    func fetchProvidersAndMCPHealth(profile: ServerProfile, hostID: String?) async throws -> ProvidersAndMCPHealthSnapshot {
        if hostID == "host-a" {
            return try await withCheckedThrowingContinuation { cont in
                lock.withLock { provContinuationA = cont }
            }
        }
        return ProvidersAndMCPHealthSnapshot(
            providers: [InspectedLLMProviderItem(id: "pb", label: "Provider B", kind: "openai", baseUrl: "https://api.openai.com/v1", hasApiKey: true)]
        )
    }
}
