using System;
using System.Collections.Generic;
using System.Windows;
using System.Windows.Automation;

namespace PocketAgent.DesktopHelper;

/// <summary>
/// Windows UI Automation controller (PA-278, check 18):
/// prefers structured UIA patterns (Invoke, Value, Toggle, ExpandCollapse,
/// SelectionItem, Focus) before pixel coordinates, redacts and refuses
/// IsPassword controls, and checks UIPI elevation before mutating invocations.
/// </summary>
public sealed class UiAutomationController
{
    private readonly DesktopStateChecker _state;
    private readonly Dictionary<string, AutomationElement> _refs = new(StringComparer.Ordinal);
    private int _nextRef = 1;

    public UiAutomationController(DesktopStateChecker state)
    {
        _state = state;
    }

    public object GetTree(string? windowId, int? requestedMaxDepth, int? requestedMaxNodes)
    {
        _state.EnsureDesktopReady();

        int maxDepth = Math.Clamp(requestedMaxDepth ?? DesktopContract.DefaultMaxTreeDepth, 1, DesktopContract.MaxTreeDepth);
        int maxNodes = Math.Clamp(requestedMaxNodes ?? DesktopContract.DefaultMaxTreeNodes, 1, DesktopContract.MaxTreeNodes);

        var (root, resolvedWindowId, windowTitle) = ResolveRootElement(windowId);
        _refs.Clear();
        _nextRef = 1;

        var nodes = new List<DesktopUiNodeDto>(Math.Min(maxNodes, 128));
        bool truncated = false;

        WalkTree(root, 0, maxDepth, maxNodes, nodes, ref truncated);

        return new
        {
            windowId = resolvedWindowId,
            windowTitle,
            nodeCount = nodes.Count,
            truncated,
            nodes,
        };
    }

    public object FindElements(string? windowId, string? name, string? controlType, string? automationId, int? requestedMaxResults)
    {
        _state.EnsureDesktopReady();

        int maxResults = Math.Clamp(requestedMaxResults ?? 50, 1, 200);
        var (root, resolvedWindowId, windowTitle) = ResolveRootElement(windowId);

        // Replace previous ref table so stale COM/UIA objects cannot grow unboundedly across calls.
        _refs.Clear();
        _nextRef = 1;

        var matches = new List<DesktopUiNodeDto>();
        bool truncated = false;
        int visited = 0;
        const int maxVisit = 2000;

        SearchTree(root, 0, DesktopContract.MaxTreeDepth, name, controlType, automationId, maxResults, maxVisit, ref visited, matches, ref truncated);

        return new
        {
            windowId = resolvedWindowId,
            windowTitle,
            matchCount = matches.Count,
            truncated,
            matches,
        };
    }

    public object InvokeElement(string elementRef, string action, string? value)
    {
        _state.EnsureDesktopReady();

        if (!_refs.TryGetValue(elementRef, out AutomationElement? element))
        {
            throw new DesktopHelperException(
                DesktopErrorCodes.ElementNotFound,
                $"Element ref '{elementRef}' was not found. Call desktop_ui_tree or desktop_ui_find first.");
        }

        string normalizedAction = string.IsNullOrWhiteSpace(action) ? "invoke" : action.Trim().ToLowerInvariant();
        string elementName;
        string controlTypeName;
        IntPtr targetHwnd;

        try
        {
            var cur = element.Current;
            elementName = cur.Name ?? string.Empty;
            controlTypeName = FormatControlType(cur.ControlType);
            targetHwnd = ResolveOwningHwnd(element);
        }
        catch (ElementNotAvailableException)
        {
            throw new DesktopHelperException(
                DesktopErrorCodes.ElementNotFound,
                $"Element '{elementRef}' is no longer available. Refresh with desktop_ui_tree or desktop_ui_find.");
        }

        if (targetHwnd != IntPtr.Zero)
        {
            _state.EnsureWindowNotElevated(targetHwnd, elementName);
        }

        if (normalizedAction == "set_value")
        {
            // Fail closed: refuse set_value if IsPassword is true OR cannot be verified.
            PasswordCheck.EnsureNotPasswordForWrite(() =>
            {
                try
                {
                    return element.Current.IsPassword;
                }
                catch (ElementNotAvailableException)
                {
                    throw new DesktopHelperException(
                        DesktopErrorCodes.ElementNotFound,
                        $"Element '{elementRef}' is no longer available. Refresh with desktop_ui_tree or desktop_ui_find.");
                }
            });
        }

        try
        {
            switch (normalizedAction)
            {
                case "invoke":
                    if (element.TryGetCurrentPattern(InvokePattern.Pattern, out object? invObj) && invObj is InvokePattern inv)
                    {
                        inv.Invoke();
                        return new { ok = true, @ref = elementRef, action = normalizedAction, controlType = controlTypeName, name = elementName };
                    }
                    throw UnsupportedPattern(elementRef, normalizedAction);

                case "set_value":
                    if (value is null)
                    {
                        throw new DesktopHelperException(DesktopErrorCodes.InvalidInput, "value is required for action 'set_value'.");
                    }
                    if (value.Length > DesktopContract.MaxTypeChars)
                    {
                        throw new DesktopHelperException(
                            DesktopErrorCodes.InvalidInput,
                            $"value exceeds maximum length of {DesktopContract.MaxTypeChars} characters.");
                    }
                    if (element.TryGetCurrentPattern(ValuePattern.Pattern, out object? valObj) && valObj is ValuePattern vp)
                    {
                        if (vp.Current.IsReadOnly)
                        {
                            throw new DesktopHelperException(
                                DesktopErrorCodes.PatternUnsupported,
                                $"Element '{elementRef}' is read-only and cannot accept set_value.");
                        }
                        vp.SetValue(value);
                        // Never echo typed/set text back.
                        return new { ok = true, @ref = elementRef, action = normalizedAction, controlType = controlTypeName, charsSet = value.Length };
                    }
                    throw UnsupportedPattern(elementRef, normalizedAction);

                case "toggle":
                    if (element.TryGetCurrentPattern(TogglePattern.Pattern, out object? togObj) && togObj is TogglePattern tp)
                    {
                        tp.Toggle();
                        return new { ok = true, @ref = elementRef, action = normalizedAction, state = tp.Current.ToggleState.ToString() };
                    }
                    throw UnsupportedPattern(elementRef, normalizedAction);

                case "expand":
                    if (element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out object? expObj) && expObj is ExpandCollapsePattern ecp)
                    {
                        ecp.Expand();
                        return new { ok = true, @ref = elementRef, action = normalizedAction, state = ecp.Current.ExpandCollapseState.ToString() };
                    }
                    throw UnsupportedPattern(elementRef, normalizedAction);

                case "collapse":
                    if (element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out object? colObj) && colObj is ExpandCollapsePattern ccp)
                    {
                        ccp.Collapse();
                        return new { ok = true, @ref = elementRef, action = normalizedAction, state = ccp.Current.ExpandCollapseState.ToString() };
                    }
                    throw UnsupportedPattern(elementRef, normalizedAction);

                case "select":
                    if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out object? selObj) && selObj is SelectionItemPattern sip)
                    {
                        sip.Select();
                        return new { ok = true, @ref = elementRef, action = normalizedAction, selected = sip.Current.IsSelected };
                    }
                    throw UnsupportedPattern(elementRef, normalizedAction);

                case "focus":
                    element.SetFocus();
                    return new { ok = true, @ref = elementRef, action = normalizedAction, controlType = controlTypeName, name = elementName };

                default:
                    throw new DesktopHelperException(DesktopErrorCodes.InvalidInput, $"Unknown desktop_ui_invoke action '{action}'.");
            }
        }
        catch (DesktopHelperException)
        {
            throw;
        }
        catch (ElementNotAvailableException)
        {
            throw new DesktopHelperException(
                DesktopErrorCodes.ElementNotFound,
                $"Element '{elementRef}' disappeared before '{normalizedAction}' completed.");
        }
        catch (UnauthorizedAccessException)
        {
            throw ErrorClassifier.CreateTargetElevatedError(elementName);
        }
        catch (Exception ex)
        {
            throw new DesktopHelperException(
                DesktopErrorCodes.ActionFailed,
                $"UI Automation '{normalizedAction}' on '{elementRef}' failed: {ex.Message}");
        }
    }

    private (AutomationElement Root, string WindowId, string WindowTitle) ResolveRootElement(string? windowId)
    {
        IntPtr hwnd;
        if (!string.IsNullOrWhiteSpace(windowId))
        {
            if (!WindowController.TryParseWindowId(windowId, out hwnd) || !Win32Native.IsWindow(hwnd))
            {
                throw new DesktopHelperException(
                    DesktopErrorCodes.WindowNotFound,
                    $"Window '{windowId}' no longer exists. Call desktop_list_windows to refresh.");
            }
        }
        else
        {
            hwnd = Win32Native.GetForegroundWindow();
            if (hwnd == IntPtr.Zero)
            {
                throw new DesktopHelperException(
                    DesktopErrorCodes.WindowNotFound,
                    "No foreground window is currently active.");
            }
        }

        try
        {
            AutomationElement root = AutomationElement.FromHandle(hwnd);
            string title = WindowController.ReadWindowTitle(hwnd);
            return (root, WindowController.FormatWindowId(hwnd), title);
        }
        catch (Exception ex)
        {
            throw new DesktopHelperException(
                DesktopErrorCodes.ActionFailed,
                $"Could not attach UI Automation to window: {ex.Message}");
        }
    }

    private void WalkTree(
        AutomationElement element,
        int depth,
        int maxDepth,
        int maxNodes,
        List<DesktopUiNodeDto> nodes,
        ref bool truncated)
    {
        if (nodes.Count >= maxNodes)
        {
            truncated = true;
            return;
        }

        DesktopUiNodeDto? dto = BuildNodeDto(element, depth);
        if (dto is not null)
        {
            nodes.Add(dto);
        }

        if (depth >= maxDepth) return;

        AutomationElement? child;
        try
        {
            child = TreeWalker.ControlViewWalker.GetFirstChild(element);
        }
        catch
        {
            return;
        }

        while (child is not null)
        {
            if (nodes.Count >= maxNodes)
            {
                truncated = true;
                return;
            }
            WalkTree(child, depth + 1, maxDepth, maxNodes, nodes, ref truncated);
            try
            {
                child = TreeWalker.ControlViewWalker.GetNextSibling(child);
            }
            catch
            {
                break;
            }
        }
    }

    private void SearchTree(
        AutomationElement element,
        int depth,
        int maxDepth,
        string? nameFilter,
        string? controlTypeFilter,
        string? automationIdFilter,
        int maxResults,
        int maxVisit,
        ref int visited,
        List<DesktopUiNodeDto> matches,
        ref bool truncated)
    {
        if (matches.Count >= maxResults || visited >= maxVisit)
        {
            truncated = true;
            return;
        }
        visited++;

        if (MatchesFilter(element, nameFilter, controlTypeFilter, automationIdFilter))
        {
            DesktopUiNodeDto? dto = BuildNodeDto(element, depth);
            if (dto is not null)
            {
                matches.Add(dto);
            }
        }

        if (depth >= maxDepth || matches.Count >= maxResults) return;

        AutomationElement? child;
        try
        {
            child = TreeWalker.ControlViewWalker.GetFirstChild(element);
        }
        catch
        {
            return;
        }

        while (child is not null)
        {
            if (matches.Count >= maxResults || visited >= maxVisit)
            {
                truncated = true;
                return;
            }
            SearchTree(child, depth + 1, maxDepth, nameFilter, controlTypeFilter, automationIdFilter, maxResults, maxVisit, ref visited, matches, ref truncated);
            try
            {
                child = TreeWalker.ControlViewWalker.GetNextSibling(child);
            }
            catch
            {
                break;
            }
        }
    }

    private static bool MatchesFilter(AutomationElement element, string? nameFilter, string? controlTypeFilter, string? automationIdFilter)
    {
        try
        {
            var cur = element.Current;
            if (!string.IsNullOrWhiteSpace(nameFilter))
            {
                string n = cur.Name ?? string.Empty;
                if (n.IndexOf(nameFilter, StringComparison.OrdinalIgnoreCase) < 0) return false;
            }
            if (!string.IsNullOrWhiteSpace(controlTypeFilter))
            {
                string ct = FormatControlType(cur.ControlType);
                if (!string.Equals(ct, controlTypeFilter.Trim(), StringComparison.OrdinalIgnoreCase)) return false;
            }
            if (!string.IsNullOrWhiteSpace(automationIdFilter))
            {
                string aid = cur.AutomationId ?? string.Empty;
                if (!string.Equals(aid, automationIdFilter.Trim(), StringComparison.OrdinalIgnoreCase)) return false;
            }
            return true;
        }
        catch
        {
            return false;
        }
    }

    private DesktopUiNodeDto? BuildNodeDto(AutomationElement element, int depth)
    {
        try
        {
            var cur = element.Current;
            string refId = $"u{_nextRef++}";
            _refs[refId] = element;

            // Fail closed on read redaction: if IsPassword throws, treat the control as a password field.
            bool isPassword = PasswordCheck.IsPasswordForReadRedaction(() => cur.IsPassword);
            var patterns = new List<string>();
            string? value = null;

            if (element.TryGetCurrentPattern(InvokePattern.Pattern, out _)) patterns.Add("invoke");
            if (element.TryGetCurrentPattern(ValuePattern.Pattern, out object? vpObj) && vpObj is ValuePattern vp)
            {
                bool isReadOnly = true;
                try
                {
                    isReadOnly = vp.Current.IsReadOnly;
                }
                catch
                {
                    isReadOnly = true;
                }
                if (!isReadOnly && !isPassword) patterns.Add("set_value");
                if (!isPassword)
                {
                    try
                    {
                        string rawVal = vp.Current.Value ?? string.Empty;
                        value = rawVal.Length > 200 ? rawVal.Substring(0, 200) : rawVal;
                    }
                    catch
                    {
                        value = null;
                    }
                }
            }
            if (element.TryGetCurrentPattern(TogglePattern.Pattern, out _)) patterns.Add("toggle");
            if (element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out _))
            {
                patterns.Add("expand");
                patterns.Add("collapse");
            }
            if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out _)) patterns.Add("select");
            if (cur.IsKeyboardFocusable) patterns.Add("focus");

            DesktopBounds? bounds = null;
            Rect rect = cur.BoundingRectangle;
            if (!rect.IsEmpty && !double.IsInfinity(rect.Width) && !double.IsInfinity(rect.Height) && rect.Width >= 0 && rect.Height >= 0)
            {
                bounds = new DesktopBounds(
                    (int)Math.Round(rect.X),
                    (int)Math.Round(rect.Y),
                    (int)Math.Round(rect.Width),
                    (int)Math.Round(rect.Height));
            }

            string name = cur.Name ?? string.Empty;
            if (name.Length > 200) name = name.Substring(0, 200);
            string? automationId = string.IsNullOrEmpty(cur.AutomationId) ? null : cur.AutomationId;

            return new DesktopUiNodeDto(
                Ref: refId,
                ControlType: FormatControlType(cur.ControlType),
                Name: name,
                AutomationId: automationId,
                Bounds: bounds,
                Enabled: cur.IsEnabled,
                IsPassword: isPassword ? true : null,
                Patterns: patterns,
                Value: isPassword ? null : value,
                Depth: depth);
        }
        catch
        {
            return null;
        }
    }

    private static IntPtr ResolveOwningHwnd(AutomationElement element)
    {
        AutomationElement? cur = element;
        int hops = 0;
        while (cur is not null && hops < 16)
        {
            int hwndInt = cur.Current.NativeWindowHandle;
            if (hwndInt != 0) return new IntPtr(hwndInt);
            cur = TreeWalker.RawViewWalker.GetParent(cur);
            hops++;
        }
        return Win32Native.GetForegroundWindow();
    }

    private static string FormatControlType(ControlType? ct)
    {
        if (ct is null) return "Custom";
        string prog = ct.ProgrammaticName ?? "ControlType.Custom";
        const string prefix = "ControlType.";
        return prog.StartsWith(prefix, StringComparison.Ordinal) ? prog.Substring(prefix.Length) : prog;
    }

    private static DesktopHelperException UnsupportedPattern(string elementRef, string action) =>
        new(
            DesktopErrorCodes.PatternUnsupported,
            $"Element '{elementRef}' does not support UI Automation action '{action}'.");
}
