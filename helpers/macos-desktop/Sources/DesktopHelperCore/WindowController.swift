import Foundation

#if os(macOS)
import AppKit
import ApplicationServices
import CoreGraphics
#endif

/// Protocol abstracting window enumeration and focusing for unit testing `McpToolDispatcher`.
public protocol WindowControlling: Sendable {
    func listWindows(includeMinimized: Bool) throws -> [DesktopWindowDto]
    func focusWindow(windowId: String) throws -> DesktopWindowDto
}

#if os(macOS)
/// Enumerates visible top-level macOS windows via `CGWindowListCopyWindowInfo`
/// and focuses windows via `NSRunningApplication` + `AXUIElement` (PA-279).
public final class WindowController: WindowControlling, @unchecked Sendable {
    private let sessionState: SessionStateProviding

    public init(sessionState: SessionStateProviding) {
        self.sessionState = sessionState
    }

    public func listWindows(includeMinimized: Bool) throws -> [DesktopWindowDto] {
        try sessionState.requireReady(for: .windowList)
        return enumerateWindows(includeMinimized: includeMinimized)
    }

    public func focusWindow(windowId: String) throws -> DesktopWindowDto {
        try sessionState.requireReady(for: .accessibility)

        guard let parsed = AccessibilityHelpers.parseWindowId(windowId) else {
            throw DesktopHelperError(
                code: DesktopErrorCodes.windowNotFound,
                message: "Window '\(windowId)' was not found.",
                hint: "Call desktop_list_windows to get current window identifiers."
            )
        }

        let all = enumerateWindows(includeMinimized: true)
        guard let target = all.first(where: { $0.id == windowId }) else {
            throw DesktopHelperError(
                code: DesktopErrorCodes.windowNotFound,
                message: "Window '\(windowId)' no longer exists.",
                hint: "Call desktop_list_windows to refresh the window list."
            )
        }

        let pid = parsed.pid
        guard let app = NSRunningApplication(processIdentifier: pid) else {
            throw DesktopHelperError(
                code: DesktopErrorCodes.windowNotFound,
                message: "Application for window '\(windowId)' is no longer running."
            )
        }

        if #available(macOS 14.0, *) {
            _ = app.activate(options: [])
        } else {
            _ = app.activate(options: [.activateIgnoringOtherApps])
        }

        // Unminimize and raise the specific matching AX window if accessible.
        if let axWindow = Self.findAXWindow(pid: pid, expectedTitle: target.title, expectedBounds: target.bounds) {
            var minimizedValue: CFTypeRef?
            if AXUIElementCopyAttributeValue(axWindow, kAXMinimizedAttribute as CFString, &minimizedValue) == .success,
               let isMinimized = minimizedValue as? Bool, isMinimized {
                _ = AXUIElementSetAttributeValue(axWindow, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            }
            _ = AXUIElementSetAttributeValue(axWindow, kAXMainAttribute as CFString, kCFBooleanTrue)
            _ = AXUIElementPerformAction(axWindow, kAXRaiseAction as CFString)
        }

        return DesktopWindowDto(
            id: target.id,
            title: target.title,
            processName: target.processName,
            pid: target.pid,
            bounds: target.bounds,
            focused: true,
            minimized: false,
            elevated: false
        )
    }

    /// Internal lookup shared with `AccessibilityController` to map a `windowId`
    /// returned by `desktop_list_windows` to its `CGWindow` metadata.
    internal func findWindow(windowId: String) -> DesktopWindowDto? {
        enumerateWindows(includeMinimized: true).first(where: { $0.id == windowId })
    }

    /// Best-effort matching of a `CGWindow` to its corresponding `AXUIElement`
    /// window without using private SPI (`_AXUIElementGetWindow`).
    internal static func findAXWindow(
        pid: Int32,
        expectedTitle: String,
        expectedBounds: DesktopBounds
    ) -> AXUIElement? {
        let appElement = AXUIElementCreateApplication(pid)
        var windowsRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windowsRef) == .success,
              let axWindows = windowsRef as? [AXUIElement],
              !axWindows.isEmpty else {
            return nil
        }
        if axWindows.count == 1 {
            return axWindows[0]
        }

        var bestWindow: AXUIElement?
        var bestScore = Int.min

        for win in axWindows {
            var score = 0
            var titleRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(win, kAXTitleAttribute as CFString, &titleRef) == .success,
               let title = titleRef as? String,
               !expectedTitle.isEmpty,
               title == expectedTitle {
                score += 100
            }

            if let bounds = AccessibilityController.readBounds(of: win) {
                let delta =
                    abs(bounds.x - expectedBounds.x) +
                    abs(bounds.y - expectedBounds.y) +
                    abs(bounds.width - expectedBounds.width) +
                    abs(bounds.height - expectedBounds.height)
                if delta <= 4 {
                    score += 80
                } else if delta <= 40 {
                    score += 20
                } else {
                    score -= min(delta, 50)
                }
            }

            if score > bestScore {
                bestScore = score
                bestWindow = win
            }
        }

        return bestWindow ?? axWindows[0]
    }

    private func enumerateWindows(includeMinimized: Bool) -> [DesktopWindowDto] {
        let options: CGWindowListOption = includeMinimized
            ? [.optionAll, .excludeDesktopElements]
            : [.optionOnScreenOnly, .excludeDesktopElements]

        guard let rawList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
            return []
        }

        let selfPid = ProcessInfo.processInfo.processIdentifier
        // Query WindowServer synchronously via Accessibility kAXFocusedApplicationAttribute
        // so focused-window detection never goes stale while main RunLoop is idle in readLine.
        // Falls back to NSWorkspace.shared.frontmostApplication only when AX is unavailable.
        let frontmostPid = AccessibilityController.focusedApplicationPid() ?? -1
        var markedFrontmostFocused = false
        var results: [DesktopWindowDto] = []

        for info in rawList {
            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            // Restrict to normal application windows (layer 0), skipping menu bar, dock, overlays.
            guard layer == 0 else { continue }

            let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
            guard ownerPid > 0, ownerPid != selfPid else { continue }

            guard let windowNumber = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value else {
                continue
            }

            guard let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
                  rect.size.width >= 1,
                  rect.size.height >= 1 else {
                continue
            }

            let isOnscreen = (info[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
            let minimized = !isOnscreen
            if minimized && !includeMinimized {
                continue
            }

            let ownerName = (info[kCGWindowOwnerName as String] as? String) ?? ""
            let title = (info[kCGWindowName as String] as? String) ?? ""
            // Skip unnamed tiny helper windows owned by system daemons when offscreen.
            if ownerName.isEmpty && title.isEmpty {
                continue
            }

            let focused: Bool
            if !markedFrontmostFocused && isOnscreen && ownerPid == frontmostPid {
                focused = true
                markedFrontmostFocused = true
            } else {
                focused = false
            }

            results.append(
                DesktopWindowDto(
                    id: AccessibilityHelpers.formatWindowId(windowNumber: windowNumber, pid: ownerPid),
                    title: title,
                    processName: ownerName,
                    pid: Int(ownerPid),
                    bounds: DesktopBounds(
                        x: Int(rect.origin.x.rounded()),
                        y: Int(rect.origin.y.rounded()),
                        width: Int(rect.size.width.rounded()),
                        height: Int(rect.size.height.rounded())
                    ),
                    focused: focused,
                    minimized: minimized,
                    elevated: false
                )
            )
        }

        return results
    }
}
#endif
